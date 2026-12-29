/*
 * 自定义播放顺序 / Custom Order Playlist for IINA
 *
 * 读取一个自定义顺序文档，把其中列出的音频按顺序（可重复）写入临时 M3U，
 * 再交给 IINA 播放。播放、暂停、音量、快进等均由 IINA 原生提供。
 */

(function () {
  "use strict";

  const { core, event, file, menu, mpv, utils, console: pluginConsole } = iina;

  const CONFIG_PATH = "@data/last-order.json";
  const ORDER_FILE_TYPES = [
    "txt", "text", "md", "markdown", "csv", "list",
    "doc", "docx", "rtf"
  ];
  const AUDIO_EXTENSIONS = new Set([
    "mp3", "mp2", "m4a", "m4b", "m4p", "m4r", "aac", "wav", "wave",
    "aif", "aiff", "aifc", "flac", "ogg", "oga", "mogg", "opus",
    "wma", "alac", "ape", "wv", "mka", "ac3", "dts", "caf", "au",
    "snd", "amr", "tta", "tak", "mpc", "dsf", "dff", "aa3",
    "mp4", "m4v", "mov", "webm", "3gp", "ts"
  ]);
  const MAX_REPEAT = 10000;
  const MAX_SCAN_DEPTH = 12;
  const MAX_SCAN_FOLDERS = 5000;
  const MAX_DETAIL_CANDIDATES = 20;
  const SKIP_DIR_NAMES = new Set([
    ".git", ".svn", ".hg", ".trash", ".trashes", ".cache",
    ".spotlight-v100", ".fseventsd", ".documentrevisions-v100",
    ".temporaryitems", "node_modules", "__macosx",
    "system volume information", "$recycle.bin"
  ]);
  const SKIP_DIR_EXTENSIONS = new Set([
    "app", "bundle", "framework", "kext", "plugin", "prefpane",
    "qlgenerator", "saver", "service", "workflow", "appex", "xpc",
    "rtfd"
  ]);
  const GUARD_INTERVAL_MS = 500;
  const GUARD_IDLE_CHECKS = 2;

  let savedConfig = readSavedConfig();
  let playbackGuard = null;

  // ---------------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------------

  function normalizeName(value) {
    let s = String(value == null ? "" : value);
    if (s.normalize) {
      s = s.normalize("NFC");
    }
    return s.trim().toLowerCase();
  }

  function normalizePathKey(value) {
    return normalizeName(value)
      .replace(/^(?:\.\/|\/)+/, "")
      .replace(/\/+$/, "");
  }

  function addToIndex(map, key, item) {
    if (!map.has(key)) {
      map.set(key, []);
    }
    map.get(key).push(item);
  }

  function getExtension(filename) {
    const i = filename.lastIndexOf(".");
    return i > 0 ? filename.slice(i + 1).toLowerCase() : "";
  }

  function removeExtension(filename) {
    const i = filename.lastIndexOf(".");
    return i > 0 ? filename.slice(0, i) : filename;
  }

  function joinPath(directory, filename) {
    return directory.replace(/\/+$/, "") + "/" + filename;
  }

  function shouldSkipDirectory(name) {
    const key = normalizeName(name);
    if (!key) {
      return false;
    }
    if (SKIP_DIR_NAMES.has(key)) {
      return true;
    }
    return SKIP_DIR_EXTENSIONS.has(getExtension(name));
  }

  function uniqueStrings(values) {
    const seen = new Set();
    const result = [];
    for (const value of values) {
      const v = String(value).trim();
      if (v && !seen.has(v)) {
        seen.add(v);
        result.push(v);
      }
    }
    return result;
  }

  function stripListMarker(line) {
    return line.replace(
      /^\s*(?:[-*+•·–—]\s+|\d+\s*[.)、]\s*|\d+\s+)/,
      ""
    ).trim();
  }

  function unquote(line) {
    const pairs = [
      ['"', '"'],
      ["'", "'"],
      ["“", "”"],
      ["‘", "’"],
      ["「", "」"]
    ];
    for (const pair of pairs) {
      if (line.length >= 2 && line.startsWith(pair[0]) && line.endsWith(pair[1])) {
        return line.slice(pair[0].length, line.length - pair[1].length).trim();
      }
    }
    return line;
  }

  function lineVariants(line) {
    return uniqueStrings([
      line,
      unquote(line),
      stripListMarker(line),
      unquote(stripListMarker(line))
    ]);
  }

  function parseRepeatSuffix(token) {
    const match = /^(.*?)\s*[xX×*]\s*(\d+)$/.exec(token);
    if (!match) {
      return null;
    }
    const base = match[1].trim();
    const count = Number(match[2]);
    if (!base || !Number.isInteger(count) || count < 1) {
      return null;
    }
    return { base, count };
  }

  /*
   * 先只收集 orderlist 可能需要的名字，之后扫描时只保留命中的音频，
   * 避免为了几首音频把整个曲库都建索引。
   */
  function addSelectorKeys(token, needed) {
    const pathKey = normalizePathKey(token);
    if (!pathKey) {
      return;
    }

    if (pathKey.includes("/")) {
      needed.byPath.add(pathKey);
      if (!AUDIO_EXTENSIONS.has(getExtension(token))) {
        needed.byPathStem.add(pathKey);
      }
    } else {
      const nameKey = normalizeName(token);
      needed.byName.add(nameKey);
      if (!AUDIO_EXTENSIONS.has(getExtension(token))) {
        needed.byStem.add(nameKey);
      }
    }
  }

  function buildNeededSelectors(orderText) {
    const needed = {
      byName: new Set(),
      byStem: new Set(),
      byPath: new Set(),
      byPathStem: new Set(),
      requestCount: 0
    };

    for (const raw of splitLines(orderText)) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || line.startsWith("//")) {
        continue;
      }
      needed.requestCount += 1;

      const variants = lineVariants(line);
      for (const variant of variants) {
        addSelectorKeys(variant, needed);
        const repeat = parseRepeatSuffix(variant);
        if (repeat) {
          for (const baseVariant of lineVariants(repeat.base)) {
            addSelectorKeys(baseVariant, needed);
          }
        }
      }
    }

    return needed;
  }

  function isNeededAudio(filename, relativePath, needed) {
    const baseName = removeExtension(filename);
    const relativeBaseName = removeExtension(relativePath);
    return (
      needed.byName.has(normalizeName(filename)) ||
      needed.byStem.has(normalizeName(baseName)) ||
      needed.byPath.has(normalizePathKey(relativePath)) ||
      needed.byPathStem.has(normalizePathKey(relativeBaseName))
    );
  }

  function log(message) {
    try {
      pluginConsole.log(message);
    } catch (e) {
      // 日志失败不应影响播放。
    }
  }

  function notice(message) {
    return utils.ask(message);
  }

  function reportError(error) {
    const message = error && error.message ? error.message : String(error);
    log("Error: " + message);
    notice("自定义播放顺序出错：\n\n" + message);
  }

  // ---------------------------------------------------------------------------
  // 上次配置
  // ---------------------------------------------------------------------------

  function readSavedConfig() {
    try {
      if (!file.exists(CONFIG_PATH)) {
        return null;
      }
      const raw = file.read(CONFIG_PATH);
      if (!raw) {
        return null;
      }
      const data = JSON.parse(raw);
      if (
        data &&
        typeof data.folder === "string" &&
        data.folder.length > 0 &&
        typeof data.order === "string" &&
        data.order.length > 0
      ) {
        return { folder: data.folder, order: data.order };
      }
    } catch (e) {
      log("无法读取上次的配置：" + (e && e.message ? e.message : e));
    }
    return null;
  }

  function saveConfig(folder, order) {
    const data = { folder, order };
    try {
      file.write(CONFIG_PATH, JSON.stringify(data, null, 2));
      savedConfig = data;
      return true;
    } catch (e) {
      log("无法保存上次的配置：" + (e && e.message ? e.message : e));
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // 文档读取与解析
  // ---------------------------------------------------------------------------

  function readWithTextutil(path) {
    return utils.exec(
      "/usr/bin/textutil",
      ["-convert", "txt", "-stdout", path]
    ).then(function (result) {
      if (result.status !== 0) {
        const detail = (result.stderr || "").trim();
        throw new Error(
          "无法读取该文档" +
          (detail ? "：" + detail : "。请把它另存为纯文本 .txt 再试。")
        );
      }
      return result.stdout || "";
    });
  }

  function readOrderDocument(path) {
    const ext = getExtension(path);

    // Word / RTF 文档一律通过 macOS 自带的 textutil 转成纯文本。
    if (["doc", "docx", "rtf"].includes(ext)) {
      return readWithTextutil(path);
    }

    // 纯文本先按 UTF-8 读；如果失败或明显编码不对，再交给 textutil 自动识别。
    // textutil 可以处理 UTF-16、GBK 等常见编码。
    try {
      const text = file.read(path);
      if (
        typeof text === "string" &&
        text.indexOf("\u0000") === -1 &&
        text.indexOf("\uFFFD") === -1
      ) {
        return Promise.resolve(text);
      }
    } catch (e) {
      // 继续用 textutil 兜底。
    }

    return readWithTextutil(path);
  }

  function splitLines(text) {
    return String(text).replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  }

  function buildAudioIndex(entries, folder) {
    const byName = new Map();
    const byStem = new Map();
    const byPath = new Map();
    const byPathStem = new Map();
    const audioEntries = [];

    for (const entry of entries) {
      if (!entry || entry.isDir) {
        continue;
      }
      const ext = getExtension(entry.filename);
      if (!AUDIO_EXTENSIONS.has(ext)) {
        continue;
      }

      // IINA 的 file.list 返回的 path 是相对于所选文件夹的，且以 / 开头。
      let relativePath = typeof entry.path === "string" ? entry.path : entry.filename;
      relativePath = relativePath.replace(/^\/+/, "");

      const item = {
        filename: entry.filename,
        relativePath: relativePath,
        path: joinPath(folder, relativePath),
        baseName: removeExtension(entry.filename),
        relativeBaseName: removeExtension(relativePath)
      };
      audioEntries.push(item);

      addToIndex(byName, normalizeName(entry.filename), item);
      addToIndex(byStem, normalizeName(item.baseName), item);
      addToIndex(byPath, normalizePathKey(relativePath), item);
      addToIndex(byPathStem, normalizePathKey(item.relativeBaseName), item);
    }

    return { byName, byStem, byPath, byPathStem, audioEntries };
  }

  function ambiguousFrom(hits) {
    return {
      status: "ambiguous",
      candidates: hits.map(function (item) { return item.relativePath; })
    };
  }

  function resolveToken(token, index) {
    const key = normalizeName(token);
    if (!key) {
      return { status: "empty" };
    }

    // 带 / 时按“子文件夹/文件名”匹配，方便用相对路径区分同名音频。
    const pathKey = normalizePathKey(token);
    if (pathKey.includes("/")) {
      const exactPathHits = index.byPath.get(pathKey);
      if (exactPathHits && exactPathHits.length > 0) {
        if (exactPathHits.length === 1) {
          return { status: "ok", entry: exactPathHits[0] };
        }
        return ambiguousFrom(exactPathHits);
      }

      if (AUDIO_EXTENSIONS.has(getExtension(token))) {
        return { status: "not-found" };
      }

      const pathStemHits = index.byPathStem.get(pathKey);
      if (pathStemHits && pathStemHits.length > 0) {
        if (pathStemHits.length === 1) {
          return { status: "ok", entry: pathStemHits[0] };
        }
        return ambiguousFrom(pathStemHits);
      }
      return { status: "not-found" };
    }

    const exactHits = index.byName.get(key);
    if (exactHits && exactHits.length > 0) {
      if (exactHits.length === 1) {
        return { status: "ok", entry: exactHits[0] };
      }
      return ambiguousFrom(exactHits);
    }

    // 文档明确写了音频扩展名时，不猜别的扩展名，避免放错文件。
    if (AUDIO_EXTENSIONS.has(getExtension(token))) {
      return { status: "not-found" };
    }

    const stemHits = index.byStem.get(key);
    if (stemHits && stemHits.length > 0) {
      if (stemHits.length === 1) {
        return { status: "ok", entry: stemHits[0] };
      }
      return ambiguousFrom(stemHits);
    }

    return { status: "not-found" };
  }

  /*
   * 返回：
   *   { status: "ok", entries: [{ filename, path, baseName }, ...] }
   *   { status: "not-found" }
   *   { status: "ambiguous", candidates: [...] }
   *   { status: "too-many", count: N }
   *
   * 优先整行精确匹配（所以名为 "A x3.mp3" 的文件仍可被直接播放）；
   * 匹配不到时才把 "A x3" 解释为 A 重复 3 次。
   */
  function expandLine(line, index) {
    let firstAmbiguity = null;

    for (const variant of lineVariants(line)) {
      const direct = resolveToken(variant, index);
      if (direct.status === "ok") {
        return { status: "ok", entries: [direct.entry] };
      }
      if (direct.status === "ambiguous" && !firstAmbiguity) {
        firstAmbiguity = direct;
      }
    }

    // 整行有歧义时，优先报告歧义，不再尝试 "xN" 语法。
    if (firstAmbiguity) {
      return firstAmbiguity;
    }

    for (const variant of lineVariants(line)) {
      const repeat = parseRepeatSuffix(variant);
      if (!repeat) {
        continue;
      }
      if (repeat.count > MAX_REPEAT) {
        return { status: "too-many", count: repeat.count };
      }

      let baseAmbiguity = null;
      for (const baseVariant of lineVariants(repeat.base)) {
        const resolved = resolveToken(baseVariant, index);
        if (resolved.status === "ok") {
          const entries = [];
          for (let i = 0; i < repeat.count; i++) {
            entries.push(resolved.entry);
          }
          return { status: "ok", entries };
        }
        if (resolved.status === "ambiguous" && !baseAmbiguity) {
          baseAmbiguity = resolved;
        }
      }
      if (baseAmbiguity) {
        return baseAmbiguity;
      }
      return { status: "not-found" };
    }

    return { status: "not-found" };
  }

  function describeFailure(rawLine, result) {
    if (result.status === "ambiguous") {
      const candidates = result.candidates.slice().sort(function (a, b) {
        return a.localeCompare(b);
      });
      const shown = candidates.slice(0, MAX_DETAIL_CANDIDATES);
      let listText = shown.join("、");
      if (candidates.length > shown.length) {
        listText += "、……（共 " + candidates.length + " 个）";
      }
      return (
        "“" + rawLine + "”匹配到多个音频：" + listText +
        "（请写完整文件名，或带子文件夹的相对路径，如 audition/A）"
      );
    }
    if (result.status === "too-many") {
      return (
        "“" + rawLine + "”的重复次数 " + result.count +
        " 超过上限 " + MAX_REPEAT
      );
    }
    return "找不到音频“" + rawLine + "”";
  }

  function buildSequence(orderText, index) {
    const lines = splitLines(orderText);
    const items = [];
    const issues = [];

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i].trim();
      if (!rawLine || rawLine.startsWith("#") || rawLine.startsWith("//")) {
        continue;
      }

      const result = expandLine(rawLine, index);
      if (result.status !== "ok") {
        issues.push({
          line: i + 1,
          rawLine: rawLine,
          result: result
        });
        continue;
      }

      for (const entry of result.entries) {
        items.push(entry);
      }
    }

    return { items, issues };
  }

  // ---------------------------------------------------------------------------
  // 生成 M3U 并交给 IINA
  // ---------------------------------------------------------------------------

  function buildM3U(items) {
    const lines = ["#EXTM3U"];
    for (let i = 0; i < items.length; i++) {
      const entry = items[i];
      const title = (i + 1) + ". " + entry.baseName.replace(/[\r\n]+/g, " ");
      lines.push("#EXTINF:-1," + title);
      lines.push(entry.path);
    }
    return lines.join("\n") + "\n";
  }

  function capturePlaybackOptions() {
    return {
      resumePlayback: mpv.getFlag("resume-playback"),
      savePositionOnQuit: mpv.getFlag("save-position-on-quit"),
      keepOpen: mpv.getString("keep-open"),
      loopPlaylist: mpv.getString("loop-playlist"),
      loopFile: mpv.getString("loop-file")
    };
  }

  function enforceSequencePlaybackOptions(suppressProgressSave) {
    // 播放列表必须从第一条开始、按顺序走完，不能被 IINA 的恢复播放/循环打断。
    mpv.set("resume-playback", false);
    mpv.set("keep-open", "yes");
    mpv.set("loop-playlist", "no");
    mpv.set("loop-file", "no");
    if (suppressProgressSave) {
      mpv.set("save-position-on-quit", false);
    }
  }

  function finishPlaybackGuard(guard) {
    if (!guard || !guard.active) {
      return;
    }
    guard.active = false;
    if (guard.timer != null) {
      clearInterval(guard.timer);
      guard.timer = null;
    }
    if (guard.loadedEventId) {
      event.off("iina.file-loaded", guard.loadedEventId);
      guard.loadedEventId = null;
    }

    try {
      const previous = guard.previous;
      mpv.set("resume-playback", previous.resumePlayback);
      mpv.set("save-position-on-quit", previous.savePositionOnQuit);
      if (previous.keepOpen != null) {
        mpv.set("keep-open", previous.keepOpen);
      }
      // 如果原本开着循环，不能在 EOF 处直接恢复，否则会立刻从头重播。
      // 这个窗口的循环保持关闭，用户需要时可以在 IINA 里重新开启。
      if (previous.loopPlaylist === "no") {
        mpv.set("loop-playlist", "no");
      }
      if (previous.loopFile === "no") {
        mpv.set("loop-file", "no");
      }
    } catch (e) {
      log("Restoring IINA playback options failed: " + (e && e.message ? e.message : e));
    }

    if (playbackGuard === guard) {
      playbackGuard = null;
    }
  }

  function isSequenceEnded(guard) {
    if (core.status && core.status.idle) {
      return true;
    }

    // IINA 默认会在列表结束后保持窗口打开（keep-open），不一定进入 idle。
    // 此时 eof-reached 为 true，且当前播放位置是列表最后一项。
    try {
      if (!mpv.getFlag("eof-reached")) {
        return false;
      }
      const count = mpv.getNumber("playlist-count");
      const pos = mpv.getNumber("playlist-playing-pos");
      return (
        count >= guard.sequenceLength &&
        pos >= guard.sequenceLength - 1
      );
    } catch (e) {
      return false;
    }
  }

  function installPlaybackGuard(sequenceLength) {
    if (playbackGuard) {
      playbackGuard.loading = true;
      playbackGuard.idleChecks = 0;
      playbackGuard.startedAt = Date.now();
      if (typeof sequenceLength === "number") {
        playbackGuard.sequenceLength = sequenceLength;
      }
      enforceSequencePlaybackOptions(false);
      return;
    }

    const guard = {
      active: true,
      loading: true,
      idleChecks: 0,
      startedAt: Date.now(),
      sequenceLength: sequenceLength,
      timer: null,
      loadedEventId: null,
      previous: capturePlaybackOptions()
    };
    playbackGuard = guard;
    // 先不关闭进度保存：让 IINA 在替换窗口时正常保存旧文件的进度。
    // 等到序列的第一个文件真正加载后，再关闭进度保存。
    enforceSequencePlaybackOptions(false);

    // IINA 可能在打开文件后重新套用循环设置，所以每次文件加载后都再压一次。
    guard.loadedEventId = event.on("iina.file-loaded", function () {
      if (!guard.active) {
        return;
      }
      guard.loading = false;
      guard.idleChecks = 0;
      enforceSequencePlaybackOptions(true);

      // 如果 IINA 设置成每次打开媒体都暂停，这里仍然让顺序列表连续播放。
      // 用户手动暂停不会触发这个事件，因此不会被反复恢复。
      if (mpv.getFlag("pause")) {
        core.resume();
      }
    });

    guard.timer = setInterval(function () {
      if (!guard.active) {
        return;
      }

      // core.open 关闭旧窗口时会有短暂 idle，必须等本次文件真正加载后再判断结束。
      if (guard.loading) {
        if (Date.now() - guard.startedAt > 15000 && isSequenceEnded(guard)) {
          finishPlaybackGuard(guard);
        }
        return;
      }

      if (isSequenceEnded(guard)) {
        guard.idleChecks += 1;
        if (guard.idleChecks >= GUARD_IDLE_CHECKS) {
          finishPlaybackGuard(guard);
        }
      } else {
        guard.idleChecks = 0;
      }
    }, GUARD_INTERVAL_MS);
  }

  function openInIina(items) {
    const filename =
      "custom-order-" + Date.now() + "-" +
      Math.floor(Math.random() * 1000000) + ".m3u";
    const tempPath = "@tmp/" + filename;
    file.write(tempPath, buildM3U(items));
    installPlaybackGuard(items.length);
    core.open(utils.resolvePath(tempPath));
  }

  /*
   * IINA 1.4.4 的 file.list({ includeSubDir: true }) 实际仍只返回一层，
   * 所以这里逐层调用 file.list 自己递归。
   */
  function collectAudioEntriesRecursive(
    folder, prefix, depth, needed, result, scanState
  ) {
    if (scanState.folders >= MAX_SCAN_FOLDERS) {
      scanState.truncated = true;
      return;
    }
    scanState.folders += 1;

    let entries = null;
    try {
      entries = file.list(folder, { includeSubDir: false });
    } catch (e) {
      scanState.unreadable += 1;
      return;
    }
    if (!entries) {
      scanState.unreadable += 1;
      return;
    }

    for (const entry of entries) {
      if (!entry || !entry.filename) {
        continue;
      }
      const relativePath = prefix ? prefix + "/" + entry.filename : entry.filename;

      if (entry.isDir) {
        if (shouldSkipDirectory(entry.filename)) {
          scanState.skippedDirs += 1;
          continue;
        }
        if (depth >= MAX_SCAN_DEPTH) {
          scanState.truncated = true;
          continue;
        }
        collectAudioEntriesRecursive(
          joinPath(folder, entry.filename),
          relativePath,
          depth + 1,
          needed,
          result,
          scanState
        );
      } else if (AUDIO_EXTENSIONS.has(getExtension(entry.filename))) {
        scanState.audioFiles += 1;
        if (isNeededAudio(entry.filename, relativePath, needed)) {
          result.push({
            filename: entry.filename,
            path: relativePath,
            isDir: false
          });
        }
      }
    }
  }

  function collectAudioEntries(topEntries, folder, needed) {
    const result = [];
    const scanState = {
      folders: 0,
      audioFiles: 0,
      unreadable: 0,
      truncated: false,
      skippedDirs: 0
    };

    for (const entry of topEntries) {
      if (!entry || !entry.filename) {
        continue;
      }
      if (entry.isDir) {
        if (shouldSkipDirectory(entry.filename)) {
          scanState.skippedDirs += 1;
          continue;
        }
        collectAudioEntriesRecursive(
          joinPath(folder, entry.filename),
          entry.filename,
          1,
          needed,
          result,
          scanState
        );
      } else if (AUDIO_EXTENSIONS.has(getExtension(entry.filename))) {
        scanState.audioFiles += 1;
        if (isNeededAudio(entry.filename, entry.filename, needed)) {
          result.push({
            filename: entry.filename,
            path: entry.filename,
            isDir: false
          });
        }
      }
    }

    return {
      entries: result,
      folders: scanState.folders,
      audioFiles: scanState.audioFiles,
      unreadable: scanState.unreadable,
      truncated: scanState.truncated,
      skippedDirs: scanState.skippedDirs
    };
  }

  async function loadFromPaths(folder, orderPath, save) {
    // 先读 orderlist，只索引它可能需要的音频，避免大曲库占用大量内存。
    const orderText = await readOrderDocument(orderPath);
    if (!orderText || !orderText.trim()) {
      throw new Error("播放顺序文档是空的。");
    }

    const needed = buildNeededSelectors(orderText);
    if (needed.requestCount === 0) {
      throw new Error("播放顺序文档里没有有效的音频名称。");
    }

    let entries;
    try {
      entries = file.list(folder, { includeSubDir: false });
    } catch (e) {
      throw new Error("无法读取音频文件夹：" + (e && e.message ? e.message : e));
    }
    if (!entries) {
      throw new Error("无法读取音频文件夹，请检查该文件夹是否仍然存在。");
    }

    // v1.4：始终递归扫描，但只保留 orderlist 可能命中的音频。
    const scanResult = collectAudioEntries(entries, folder, needed);
    log(
      "Scanned " + scanResult.audioFiles + " audio files; retained " +
      scanResult.entries.length + " orderlist candidates."
    );

    if (scanResult.truncated) {
      throw new Error(
        "音频文件夹太大，扫描在达到安全上限后停止" +
        "（最多 " + MAX_SCAN_DEPTH + " 层 / " + MAX_SCAN_FOLDERS + " 个子文件夹）。\n" +
        "为了保证不遗漏所需文件、并能检查重复，本次没有生成播放列表。\n" +
        "请选择更小的文件夹，或把音频整理到更浅的目录。"
      );
    }
    if (scanResult.unreadable > 0) {
      throw new Error(
        "有 " + scanResult.unreadable + " 个子文件夹无法读取。\n" +
        "为了保证不遗漏所需文件、并能检查重复，本次没有生成播放列表。\n" +
        "请检查这些子文件夹的权限，或选择更小的文件夹。"
      );
    }

    if (scanResult.audioFiles === 0) {
      let details = scanResult.folders > 0
        ? "已扫描 " + scanResult.folders + " 个子文件夹。"
        : "已经检查过它的顶层和子文件夹。";
      if (scanResult.skippedDirs > 0) {
        details +=
          "\n已跳过 " + scanResult.skippedDirs +
          " 个隐藏/系统/包目录（如 .git、node_modules、.app）。";
      }

      throw new Error(
        "所选文件夹（" + folder + "）里没有找到支持的音频文件。\n" +
        details + "\n\n" +
        "支持的扩展名包括 mp3、m4a、wav、flac、aac、ogg、opus 等。\n" +
        "请确认选择的是存放音频的那个文件夹。"
      );
    }

    const index = buildAudioIndex(scanResult.entries, folder);

    const sequence = buildSequence(orderText, index);

    // orderlist 请求的名字只要命中多个音频，直接报错，不再允许忽略。
    const duplicateIssues = sequence.issues.filter(function (issue) {
      return issue.result.status === "ambiguous";
    });
    if (duplicateIssues.length > 0) {
      throw new Error(
        "发现重复音频，无法确定要播放哪一个：\n\n" +
        formatIssues(duplicateIssues) +
        "\n\n请删除多余副本；如果这些文件确实都要保留，" +
        "可以在顺序文档中写完整文件名，或写带子文件夹的相对路径" +
        "（例如 audition/A）来指定唯一文件。"
      );
    }

    if (sequence.items.length === 0) {
      let message = "播放顺序文档里没有匹配到任何音频。";
      if (sequence.issues.length > 0) {
        message += "\n\n" + formatIssues(sequence.issues);
      }
      if (scanResult.skippedDirs > 0) {
        message +=
          "\n\n注意：扫描时跳过了 " + scanResult.skippedDirs +
          " 个隐藏/系统/包目录（如 .git、node_modules、.app）。";
      }
      throw new Error(message);
    }

    if (sequence.issues.length > 0) {
      const proceed = notice(
        "以下条目无法使用：\n\n" +
        formatIssues(sequence.issues) +
        "\n\n已匹配到 " + sequence.items.length + " 个播放条目。" +
        "忽略这些条目并继续吗？"
      );
      if (!proceed) {
        return;
      }
    }

    if (save) {
      saveConfig(folder, orderPath);
    }

    openInIina(sequence.items);
  }

  function formatIssues(issues) {
    const shown = issues.slice(0, 12);
    let text = shown.map(function (issue) {
      return (
        "第 " + issue.line + " 行：" +
        describeFailure(issue.rawLine, issue.result)
      );
    }).join("\n");
    if (issues.length > shown.length) {
      text += "\n……还有 " + (issues.length - shown.length) + " 条未显示";
    }
    return text;
  }

  // ---------------------------------------------------------------------------
  // 菜单
  // ---------------------------------------------------------------------------

  function chooseAndLoad() {
    return Promise.resolve().then(async function () {
      // IINA 1.4 的 chooseFile 返回 Promise<string>（旧文档中写成同步返回）。
      const folder = await utils.chooseFile("选择存放音频的文件夹", { chooseDir: true });
      if (!folder) {
        return;
      }

      const orderPath = await utils.chooseFile(
        "选择播放顺序文档（txt / md / docx / rtf）",
        { allowedFileTypes: ORDER_FILE_TYPES }
      );
      if (!orderPath) {
        return;
      }

      await loadFromPaths(folder, orderPath, true);
    });
  }

  function reloadLast() {
    return Promise.resolve().then(async function () {
      // 每次都重新读取，避免多个 IINA 窗口时使用窗口内的旧路径。
      savedConfig = readSavedConfig();
      if (!savedConfig) {
        notice("还没有可以重新加载的播放顺序。请先使用“按播放顺序文档生成播放列表…”。");
        return;
      }
      if (!file.exists(savedConfig.folder) || !file.exists(savedConfig.order)) {
        notice(
          "上次使用的文件夹或播放顺序文档已经不在原位置了。\n" +
          "请重新使用“按播放顺序文档生成播放列表…”。"
        );
        return;
      }
      await loadFromPaths(savedConfig.folder, savedConfig.order, false);
    });
  }

  const loadItem = menu.item("按播放顺序文档生成播放列表…", function () {
    return chooseAndLoad().catch(reportError);
  });
  const reloadItem = menu.item("重新加载上次的播放顺序", function () {
    return reloadLast().catch(reportError);
  });

  menu.addItem(loadItem);
  menu.addItem(reloadItem);

  log("Custom Order Playlist loaded. Last config: " + (savedConfig ? "yes" : "no"));
})();
