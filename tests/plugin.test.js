"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const mainSource = fs.readFileSync(
  path.join(__dirname, "..", "plugin", "main.js"),
  "utf8"
);

const LOAD_MENU = "按播放顺序文档生成播放列表…";
const RELOAD_MENU = "重新加载上次的播放顺序";

function normalizeEntries(entries) {
  return (entries || []).map(function (entry) {
    if (typeof entry === "string") {
      return { filename: entry, relativePath: "/" + entry, isDir: false };
    }
    let relativePath = entry.relativePath || ("/" + entry.filename);
    if (!relativePath.startsWith("/")) {
      relativePath = "/" + relativePath;
    }
    return {
      filename: entry.filename,
      relativePath: relativePath,
      isDir: !!entry.isDir
    };
  });
}

function createHarness(options) {
  const opts = options || {};
  const topEntries = normalizeEntries(opts.audioEntries);
  const subdirectories = {};
  for (const [directory, entries] of Object.entries(opts.subdirectories || {})) {
    subdirectories[directory] = normalizeEntries(entries);
  }
  const state = {
    folder: opts.folder || "/audio",
    folderExists: opts.folderExists !== false,
    audioEntries: topEntries,
    subdirectories: subdirectories,
    listCalls: [],
    orders: opts.orders || {},
    config: opts.config || null,
    chooseAnswers: (opts.chooseAnswers || []).slice(),
    askAnswers: (opts.askAnswers || []).slice(),
    dialogs: [],
    logs: [],
    opened: [],
    tempFiles: {},
    execCalls: [],
    menuRoots: [],
    configExists: opts.configExists,
    textutil: opts.textutil || { status: 0, stdout: "", stderr: "" },
    readFailures: new Set(opts.readFailures || []),
    mpvValues: Object.assign({
      "resume-playback": true,
      "save-position-on-quit": true,
      "keep-open": "yes",
      "loop-playlist": "no",
      "loop-file": "no",
      "eof-reached": false,
      "playlist-count": 0,
      "playlist-playing-pos": -1,
      "pause": false
    }, opts.mpvOptions || {}),
    mpvCalls: [],
    mpvCommands: [],
    eventListeners: new Map(),
    eventSeq: 0,
    timers: new Map(),
    timerSeq: 0,
    coreStatus: { idle: opts.idle === true },
    debug: opts.debug || false
  };

  const file = {
    exists: function (p) {
      if (p === "@data/last-order.json") {
        if (state.configExists === false) {
          return false;
        }
        return state.config !== null;
      }
      if (p === state.folder) {
        return state.folderExists;
      }
      if (state.orders[p] !== undefined) {
        return true;
      }
      return false;
    },
    read: function (p) {
      if (state.readFailures.has(p)) {
        throw new Error("mock invalid UTF-8");
      }
      if (p === "@data/last-order.json") {
        return state.config ? JSON.stringify(state.config) : null;
      }
      if (state.orders[p] !== undefined) {
        return state.orders[p];
      }
      return null;
    },
    write: function (p, content) {
      if (p === "@data/last-order.json") {
        state.config = JSON.parse(content);
        state.configExists = true;
        return;
      }
      if (p.startsWith("@tmp/")) {
        state.tempFiles[p] = content;
        return;
      }
      throw new Error("mock file.write called with unexpected path: " + p);
    },
    list: function (p, options) {
      state.listCalls.push({
        path: p,
        includeSubDir: !!(options && options.includeSubDir)
      });
      if (!state.folderExists) {
        return null;
      }

      // 模拟 IINA 1.4.4：即使传 includeSubDir: true，也只返回当前这一层。
      let entries = null;
      if (p === state.folder) {
        entries = state.audioEntries;
      } else if (state.subdirectories[p]) {
        entries = state.subdirectories[p];
      }
      if (!entries) {
        return null;
      }

      return entries.map(function (entry) {
        return {
          filename: entry.filename,
          path: entry.relativePath,
          isDir: entry.isDir
        };
      });
    }
  };

  const core = {
    open: function (p) {
      state.opened.push(p);
    },
    resume: function () {
      state.mpvValues.pause = false;
      state.mpvCalls.push({ property: "pause", value: false });
    },
    status: state.coreStatus
  };

  const mpv = {
    getFlag: function (property) {
      return !!state.mpvValues[property];
    },
    getString: function (property) {
      return Object.prototype.hasOwnProperty.call(state.mpvValues, property)
        ? state.mpvValues[property]
        : null;
    },
    getNumber: function (property) {
      const value = state.mpvValues[property];
      return typeof value === "number" ? value : 0;
    },
    set: function (property, value) {
      state.mpvCalls.push({ property: property, value: value });
      state.mpvValues[property] = value;
    },
    command: function (name, args) {
      state.mpvCommands.push({ name: name, args: Array.from(args || []) });
    }
  };

  const event = {
    on: function (name, callback) {
      state.eventSeq += 1;
      const id = "listener-" + state.eventSeq;
      state.eventListeners.set(id, { name: name, callback: callback });
      return id;
    },
    off: function (name, id) {
      const listener = state.eventListeners.get(id);
      if (listener && listener.name === name) {
        state.eventListeners.delete(id);
      }
    }
  };

  function emitEvent(name, data) {
    for (const listener of Array.from(state.eventListeners.values())) {
      if (listener.name === name) {
        listener.callback(data);
      }
    }
  }

  const timers = {
    setInterval: function (callback) {
      state.timerSeq += 1;
      const id = state.timerSeq;
      state.timers.set(id, callback);
      return id;
    },
    clearInterval: function (id) {
      state.timers.delete(id);
    },
    tick: function () {
      for (const callback of Array.from(state.timers.values())) {
        callback();
      }
    }
  };

  const utils = {
    chooseFile: function () {
      return Promise.resolve(state.chooseAnswers.shift() || "");
    },
    ask: function (message) {
      state.dialogs.push(message);
      if (state.askAnswers.length === 0) {
        return true;
      }
      return state.askAnswers.shift();
    },
    exec: function (executable, args) {
      state.execCalls.push({ executable, args });
      return Promise.resolve(state.textutil);
    },
    resolvePath: function (p) {
      if (p.startsWith("@tmp/")) {
        return "/mock/plugin/tmp/" + p.slice(5);
      }
      if (p.startsWith("@data/")) {
        return "/mock/plugin/data/" + p.slice(6);
      }
      return p;
    }
  };

  const menu = {
    item: function (title, action) {
      return {
        title: title,
        action: action,
        enabled: true,
        items: [],
        addSubMenuItem: function (subitem) {
          this.items.push(subitem);
          return subitem;
        }
      };
    },
    addItem: function (item) {
      state.menuRoots.push(item);
    },
    forceUpdate: function () {}
  };

  const pluginConsole = {
    log: function (message) {
      state.logs.push(String(message));
    },
    error: function (message) {
      state.logs.push("ERROR: " + String(message));
    }
  };

  const iina = {
    core: core,
    event: event,
    file: file,
    menu: menu,
    mpv: mpv,
    utils: utils,
    console: pluginConsole
  };

  vm.runInNewContext(mainSource, {
    iina: iina,
    console: console,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval
  }, {
    filename: path.join(__dirname, "..", "plugin", "main.js")
  });

  const loadItem = state.menuRoots.find(function (item) { return item.title === LOAD_MENU; });
  const reloadItem = state.menuRoots.find(function (item) { return item.title === RELOAD_MENU; });
  assert.ok(loadItem, "load menu item should exist");
  assert.ok(reloadItem, "reload menu item should exist");

  function lastM3U() {
    const keys = Object.keys(state.tempFiles);
    if (keys.length === 0) {
      return null;
    }
    return state.tempFiles[keys[keys.length - 1]];
  }

  function parseM3U(text) {
    const lines = text.split("\n");
    const entries = [];
    let title = null;
    for (const line of lines) {
      if (line.startsWith("#EXTINF:")) {
        title = line.slice(line.indexOf(",") + 1);
      } else if (line && !line.startsWith("#")) {
        entries.push({ title: title, filename: line });
        title = null;
      }
    }
    return entries;
  }

  return {
    state: state,
    loadItem: loadItem,
    reloadItem: reloadItem,
    lastM3U: lastM3U,
    parseM3U: parseM3U,
    emitEvent: emitEvent,
    timers: timers
  };
}

async function testBasicOrder() {
  const h = createHarness({
    audioEntries: ["A.mp3", "B.mp3", "C.mp3", "D.mp3", "notes.txt"],
    orders: {
      "/orders/order.txt": "A\nB\nB\nB\nC\nC\nC\nA\n"
    },
    chooseAnswers: ["/audio", "/orders/order.txt"]
  });

  await h.loadItem.action();

  assert.equal(h.state.opened.length, 1);
  assert.equal(h.state.opened[0], "/mock/plugin/tmp/" + h.state.opened[0].split("/").pop());

  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    [
      "/audio/A.mp3",
      "/audio/B.mp3",
      "/audio/B.mp3",
      "/audio/B.mp3",
      "/audio/C.mp3",
      "/audio/C.mp3",
      "/audio/C.mp3",
      "/audio/A.mp3"
    ]
  );
  assert.deepEqual(
    entries.map(function (e) { return e.title; }),
    [
      "1. A", "2. B", "3. B", "4. B",
      "5. C", "6. C", "7. C", "8. A"
    ]
  );
  assert.equal(h.state.dialogs.length, 0);
  assert.equal(h.reloadItem.enabled, true);
  assert.ok(h.state.logs.some(function (message) {
    return message.includes("Scanned 4 audio files") &&
      message.includes("retained 3 orderlist candidates");
  }));
  assert.deepEqual(h.state.config, {
    folder: "/audio",
    order: "/orders/order.txt"
  });
}

async function testCountSyntaxCommentsAndListMarkers() {
  const h = createHarness({
    audioEntries: ["A.mp3", "B.mp3", "C.mp3"],
    orders: {
      "/orders/order.txt":
        "\uFEFF# 这一行是注释\n- A x3\nB × 2\n1. C\n\n// 另一条注释\n"
    },
    chooseAnswers: ["/audio", "/orders/order.txt"]
  });

  await h.loadItem.action();

  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    [
      "/audio/A.mp3", "/audio/A.mp3", "/audio/A.mp3",
      "/audio/B.mp3", "/audio/B.mp3", "/audio/C.mp3"
    ]
  );
  assert.equal(h.state.dialogs.length, 0);
}

async function testFilenameTakesPrecedenceOverCountSyntax() {
  const h = createHarness({
    audioEntries: ["A.mp3", "A x3.mp3"],
    orders: { "/orders/order.txt": "A x3\n" },
    chooseAnswers: ["/audio", "/orders/order.txt"]
  });

  await h.loadItem.action();

  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    ["/audio/A x3.mp3"]
  );
}

async function testDuplicateRequestIsFatal() {
  const h = createHarness({
    audioEntries: ["A.mp3", "A.flac", "B.mp3"],
    orders: { "/orders/order.txt": "A\nB\n" },
    chooseAnswers: ["/audio", "/orders/order.txt"],
    askAnswers: [true]
  });

  await h.loadItem.action();

  assert.equal(h.state.opened.length, 0);
  assert.equal(h.state.config, null);
  assert.ok(h.state.dialogs.some(function (message) {
    return message.includes("发现重复音频") &&
      message.includes("A.mp3") &&
      message.includes("A.flac");
  }));
}

async function testFullFilenameDisambiguatesFormats() {
  const h = createHarness({
    audioEntries: ["A.mp3", "A.flac", "B.mp3"],
    orders: { "/orders/order.txt": "A.mp3\nB\n" },
    chooseAnswers: ["/audio", "/orders/order.txt"]
  });

  await h.loadItem.action();

  assert.equal(h.state.dialogs.length, 0);
  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    ["/audio/A.mp3", "/audio/B.mp3"]
  );
}

async function testMissingEntriesCanBeSkipped() {
  const h = createHarness({
    audioEntries: ["A.mp3", "C.mp3"],
    orders: { "/orders/order.txt": "A\nX\nC\n" },
    chooseAnswers: ["/audio", "/orders/order.txt"],
    askAnswers: [true]
  });

  await h.loadItem.action();

  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    ["/audio/A.mp3", "/audio/C.mp3"]
  );
  assert.ok(h.state.dialogs[0].includes("第 2 行"));
  assert.ok(h.state.dialogs[0].includes("找不到音频“X”"));
}

async function testAllMissingShowsError() {
  const h = createHarness({
    audioEntries: ["A.mp3"],
    orders: { "/orders/order.txt": "X\nY\n" },
    chooseAnswers: ["/audio", "/orders/order.txt"]
  });

  await h.loadItem.action();

  assert.equal(h.state.opened.length, 0);
  assert.equal(h.state.tempFiles && Object.keys(h.state.tempFiles).length, 0);
  assert.ok(h.state.dialogs.some(function (message) {
    return message.includes("没有匹配到任何音频");
  }));
}

async function testExplicitWrongExtensionDoesNotGuess() {
  const h = createHarness({
    audioEntries: ["A.mp3"],
    orders: { "/orders/order.txt": "A.wav\n" },
    chooseAnswers: ["/audio", "/orders/order.txt"]
  });

  await h.loadItem.action();

  assert.equal(h.state.opened.length, 0);
  assert.ok(h.state.dialogs.some(function (message) {
    return message.includes("找不到音频“A.wav”");
  }));
}

async function testReloadUsesSavedPaths() {
  const h = createHarness({
    audioEntries: ["A.mp3", "B.mp3"],
    orders: { "/orders/order.txt": "A\nB\n" },
    config: { folder: "/audio", order: "/orders/order.txt" }
  });

  assert.equal(h.reloadItem.enabled, true);
  await h.reloadItem.action();

  assert.equal(h.state.opened.length, 1);
  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    ["/audio/A.mp3", "/audio/B.mp3"]
  );
}

async function testReloadWithoutConfigShowsNotice() {
  const h = createHarness({ audioEntries: ["A.mp3"] });
  assert.equal(h.reloadItem.enabled, true);
  await h.reloadItem.action();
  assert.equal(h.state.opened.length, 0);
  assert.ok(h.state.dialogs.some(function (message) {
    return message.includes("还没有可以重新加载");
  }));
}

async function testReloadMissingFolderShowsNotice() {
  const h = createHarness({
    audioEntries: [],
    folderExists: false,
    config: { folder: "/gone", order: "/orders/order.txt" },
    orders: { "/orders/order.txt": "A" }
  });

  await h.reloadItem.action();

  assert.equal(h.state.opened.length, 0);
  assert.ok(h.state.dialogs.some(function (message) {
    return message.includes("已经不在原位置");
  }));
}

async function testWordDocumentUsesTextutil() {
  const h = createHarness({
    audioEntries: ["A.mp3", "B.mp3"],
    orders: {},
    chooseAnswers: ["/audio", "/orders/order.docx"],
    textutil: { status: 0, stdout: "A\nB\nA\n", stderr: "" }
  });

  await h.loadItem.action();

  assert.equal(h.state.execCalls.length, 1);
  assert.equal(h.state.execCalls[0].executable, "/usr/bin/textutil");
  assert.deepEqual(Array.from(h.state.execCalls[0].args), [
    "-convert", "txt", "-stdout", "/orders/order.docx"
  ]);
  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    ["/audio/A.mp3", "/audio/B.mp3", "/audio/A.mp3"]
  );
}

async function testWordDocumentConversionFailure() {
  const h = createHarness({
    audioEntries: ["A.mp3"],
    orders: {},
    chooseAnswers: ["/audio", "/orders/order.docx"],
    textutil: { status: 1, stdout: "", stderr: "bad file" }
  });

  await h.loadItem.action();

  assert.equal(h.state.opened.length, 0);
  assert.ok(h.state.dialogs.some(function (message) {
    return message.includes("无法读取该文档");
  }));
}

async function testTrailingSlashAndUppercaseExtension() {
  const h = createHarness({
    folder: "/audio/",
    audioEntries: ["A.MP3", "B.flac"],
    orders: { "/orders/order.txt": "a\nb\n" },
    chooseAnswers: ["/audio/", "/orders/order.txt"]
  });

  await h.loadItem.action();

  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    ["/audio/A.MP3", "/audio/B.flac"]
  );
}

async function testCommentAndBlankOnlyDocument() {
  const h = createHarness({
    audioEntries: ["A.mp3"],
    orders: { "/orders/order.txt": "# A\n\n// B\n" },
    chooseAnswers: ["/audio", "/orders/order.txt"]
  });

  await h.loadItem.action();

  assert.equal(h.state.opened.length, 0);
  assert.equal(h.state.listCalls.length, 0);
  assert.ok(h.state.dialogs.some(function (message) {
    return message.includes("没有有效的音频名称");
  }));
}

async function testTopLevelEmptyFallsBackToSubfolders() {
  const h = createHarness({
    folder: "/examples",
    audioEntries: [
      "order.txt",
      { filename: "audition", relativePath: "/audition", isDir: true }
    ],
    subdirectories: {
      "/examples/audition": ["A.wav", "B.wav"]
    },
    orders: { "/examples/order.txt": "A\nB\nB\n" },
    chooseAnswers: ["/examples", "/examples/order.txt"]
  });

  await h.loadItem.action();

  assert.equal(h.state.opened.length, 1);
  assert.equal(h.state.listCalls.length, 2);
  assert.equal(h.state.listCalls[0].path, "/examples");
  assert.equal(h.state.listCalls[0].includeSubDir, false);
  assert.equal(h.state.listCalls[1].path, "/examples/audition");
  assert.equal(h.state.listCalls[1].includeSubDir, false);
  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    [
      "/examples/audition/A.wav",
      "/examples/audition/B.wav",
      "/examples/audition/B.wav"
    ]
  );
}

async function testAlwaysSearchesNestedFoldersWhenTopLevelHasAudio() {
  const h = createHarness({
    folder: "/music",
    audioEntries: [
      "A.mp3",
      { filename: "album", relativePath: "/album", isDir: true }
    ],
    subdirectories: {
      "/music/album": ["B.mp3"]
    },
    orders: { "/orders/order.txt": "A\nB\n" },
    chooseAnswers: ["/music", "/orders/order.txt"]
  });

  await h.loadItem.action();

  assert.equal(h.state.dialogs.length, 0);
  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    ["/music/A.mp3", "/music/album/B.mp3"]
  );
}

async function testDuplicateAcrossTopAndNestedIsFatal() {
  const h = createHarness({
    folder: "/music",
    audioEntries: [
      "A.mp3",
      { filename: "album", relativePath: "/album", isDir: true }
    ],
    subdirectories: {
      "/music/album": ["A.mp3"]
    },
    orders: { "/orders/order.txt": "A\n" },
    chooseAnswers: ["/music", "/orders/order.txt"]
  });

  await h.loadItem.action();

  assert.equal(h.state.opened.length, 0);
  assert.equal(h.state.config, null);
  assert.ok(h.state.dialogs.some(function (message) {
    return message.includes("发现重复音频") &&
      message.includes("A.mp3") &&
      message.includes("album/A.mp3");
  }));
}

async function testUnreferencedDuplicateDoesNotError() {
  const h = createHarness({
    folder: "/music",
    audioEntries: [
      "X.mp3",
      { filename: "cd1", relativePath: "/cd1", isDir: true },
      { filename: "cd2", relativePath: "/cd2", isDir: true }
    ],
    subdirectories: {
      "/music/cd1": ["C.mp3"],
      "/music/cd2": ["C.mp3"]
    },
    orders: { "/orders/order.txt": "X\n" },
    chooseAnswers: ["/music", "/orders/order.txt"]
  });

  await h.loadItem.action();

  assert.equal(h.state.dialogs.length, 0);
  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    ["/music/X.mp3"]
  );
}

async function testUnreadableSubfolderIsFatal() {
  const h = createHarness({
    folder: "/music",
    audioEntries: [
      "A.mp3",
      { filename: "secret", relativePath: "/secret", isDir: true }
    ],
    subdirectories: {},
    orders: { "/orders/order.txt": "A\n" },
    chooseAnswers: ["/music", "/orders/order.txt"]
  });

  await h.loadItem.action();

  assert.equal(h.state.opened.length, 0);
  assert.equal(h.state.config, null);
  assert.ok(h.state.dialogs.some(function (message) {
    return message.includes("子文件夹无法读取") &&
      message.includes("重复");
  }));
}

async function testNestedSameNameCanBeDisambiguatedByRelativePath() {
  const h = createHarness({
    folder: "/music",
    audioEntries: [
      "notes.txt",
      { filename: "cd1", relativePath: "/cd1", isDir: true },
      { filename: "cd2", relativePath: "/cd2", isDir: true }
    ],
    subdirectories: {
      "/music/cd1": ["A.mp3"],
      "/music/cd2": ["A.mp3", "B.mp3"]
    },
    orders: { "/orders/order.txt": "cd1/A\ncd2/A\ncd2/B\n" },
    chooseAnswers: ["/music", "/orders/order.txt"]
  });

  await h.loadItem.action();

  assert.equal(h.state.dialogs.length, 0);
  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    [
      "/music/cd1/A.mp3",
      "/music/cd2/A.mp3",
      "/music/cd2/B.mp3"
    ]
  );
}

async function testNestedAmbiguityShowsRelativePaths() {
  const h = createHarness({
    folder: "/music",
    audioEntries: [
      "notes.txt",
      { filename: "cd1", relativePath: "/cd1", isDir: true },
      { filename: "cd2", relativePath: "/cd2", isDir: true }
    ],
    subdirectories: {
      "/music/cd1": ["A.mp3"],
      "/music/cd2": ["A.mp3", "B.mp3"]
    },
    orders: { "/orders/order.txt": "A\nB\n" },
    chooseAnswers: ["/music", "/orders/order.txt"],
    askAnswers: [false]
  });

  await h.loadItem.action();

  assert.equal(h.state.opened.length, 0);
  assert.ok(h.state.dialogs.some(function (message) {
    return message.includes("cd1/A.mp3") && message.includes("cd2/A.mp3");
  }));
}

async function testPlaybackGuardTemporarilyDisablesAndRestoresSettings() {
  const h = createHarness({
    audioEntries: ["A.mp3"],
    orders: { "/orders/order.txt": "A\n" },
    chooseAnswers: ["/audio", "/orders/order.txt"],
    mpvOptions: {
      "resume-playback": true,
      "save-position-on-quit": true,
      "keep-open": "always",
      "loop-playlist": "inf",
      "loop-file": "no"
    }
  });

  await h.loadItem.action();

  assert.equal(h.state.mpvValues["resume-playback"], false);
  assert.equal(h.state.mpvValues["save-position-on-quit"], true);
  assert.equal(h.state.mpvValues["keep-open"], "yes");
  assert.equal(h.state.mpvValues["loop-playlist"], "no");
  assert.equal(h.state.mpvValues["loop-file"], "no");

  h.state.mpvValues.pause = true;
  h.emitEvent("iina.file-loaded");
  assert.equal(h.state.mpvValues.pause, false);
  assert.equal(h.state.mpvValues["save-position-on-quit"], false);
  h.state.coreStatus.idle = false;
  h.timers.tick();
  assert.equal(h.state.mpvValues["resume-playback"], false);

  h.state.coreStatus.idle = true;
  h.timers.tick();
  assert.equal(h.state.mpvValues["resume-playback"], false);
  assert.equal(h.state.timers.size, 1);

  h.timers.tick();
  assert.equal(h.state.mpvValues["resume-playback"], true);
  assert.equal(h.state.mpvValues["save-position-on-quit"], true);
  assert.equal(h.state.mpvValues["keep-open"], "always");
  assert.equal(h.state.mpvValues["loop-playlist"], "no");
  assert.equal(h.state.mpvValues["loop-file"], "no");
  assert.equal(h.state.timers.size, 0);
  assert.equal(h.state.eventListeners.size, 0);
}

async function testPlaybackGuardDetectsEofWithoutIdle() {
  const h = createHarness({
    audioEntries: ["A.mp3"],
    orders: { "/orders/order.txt": "A\n" },
    chooseAnswers: ["/audio", "/orders/order.txt"],
    mpvOptions: {
      "resume-playback": true,
      "playlist-count": 1,
      "playlist-playing-pos": 0,
      "eof-reached": false
    }
  });

  await h.loadItem.action();
  h.emitEvent("iina.file-loaded");
  h.state.coreStatus.idle = false;
  h.state.mpvValues["eof-reached"] = true;

  h.timers.tick();
  assert.equal(h.state.mpvValues["resume-playback"], false);
  h.timers.tick();

  assert.equal(h.state.mpvValues["resume-playback"], true);
  assert.equal(h.state.timers.size, 0);
}

async function testGuardDoesNotRestoreDuringReloadTransition() {
  const h = createHarness({
    audioEntries: ["A.mp3", "B.mp3"],
    orders: {
      "/orders/order1.txt": "A\n",
      "/orders/order2.txt": "B\n"
    },
    chooseAnswers: [
      "/audio", "/orders/order1.txt",
      "/audio", "/orders/order2.txt"
    ]
  });

  await h.loadItem.action();
  h.emitEvent("iina.file-loaded");
  h.state.coreStatus.idle = false;

  await h.loadItem.action();
  h.state.coreStatus.idle = true;
  h.timers.tick();
  h.timers.tick();
  assert.equal(h.state.mpvValues["resume-playback"], false);

  h.emitEvent("iina.file-loaded");
  h.state.coreStatus.idle = false;
  h.timers.tick();
  h.state.coreStatus.idle = true;
  h.timers.tick();
  h.timers.tick();
  assert.equal(h.state.mpvValues["resume-playback"], true);
  assert.equal(h.state.timers.size, 0);
}

async function testReadOrderFallsBackToTextutilForInvalidUtf8() {
  const h = createHarness({
    audioEntries: ["A.mp3"],
    orders: { "/orders/order.txt": "A\n" },
    readFailures: ["/orders/order.txt"],
    chooseAnswers: ["/audio", "/orders/order.txt"],
    textutil: { status: 0, stdout: "A\n", stderr: "" }
  });

  await h.loadItem.action();

  assert.equal(h.state.opened.length, 1);
  assert.equal(h.state.execCalls.length, 1);
  assert.equal(h.state.execCalls[0].executable, "/usr/bin/textutil");
}

async function testSkipsSystemDirectories() {
  const h = createHarness({
    folder: "/music",
    audioEntries: [
      "A.mp3",
      { filename: ".git", relativePath: "/.git", isDir: true }
    ],
    subdirectories: {
      "/music/.git": ["A.mp3"]
    },
    orders: { "/orders/order.txt": "A\n" },
    chooseAnswers: ["/music", "/orders/order.txt"]
  });

  await h.loadItem.action();

  assert.equal(h.state.dialogs.length, 0);
  assert.deepEqual(
    h.state.listCalls.map(function (call) { return call.path; }),
    ["/music"]
  );
  const entries = h.parseM3U(h.lastM3U());
  assert.deepEqual(
    entries.map(function (e) { return e.filename; }),
    ["/music/A.mp3"]
  );
}

async function testPickCancelDoesNothing() {
  const h = createHarness({
    audioEntries: ["A.mp3"],
    chooseAnswers: [""]
  });

  await h.loadItem.action();

  assert.equal(h.state.opened.length, 0);
  assert.equal(h.state.dialogs.length, 0);
}

async function run() {
  const tests = [
    testBasicOrder,
    testCountSyntaxCommentsAndListMarkers,
    testFilenameTakesPrecedenceOverCountSyntax,
    testDuplicateRequestIsFatal,
    testFullFilenameDisambiguatesFormats,
    testMissingEntriesCanBeSkipped,
    testAllMissingShowsError,
    testExplicitWrongExtensionDoesNotGuess,
    testReloadUsesSavedPaths,
    testReloadWithoutConfigShowsNotice,
    testReloadMissingFolderShowsNotice,
    testWordDocumentUsesTextutil,
    testWordDocumentConversionFailure,
    testTrailingSlashAndUppercaseExtension,
    testCommentAndBlankOnlyDocument,
    testTopLevelEmptyFallsBackToSubfolders,
    testAlwaysSearchesNestedFoldersWhenTopLevelHasAudio,
    testDuplicateAcrossTopAndNestedIsFatal,
    testUnreferencedDuplicateDoesNotError,
    testUnreadableSubfolderIsFatal,
    testNestedSameNameCanBeDisambiguatedByRelativePath,
    testNestedAmbiguityShowsRelativePaths,
    testPlaybackGuardTemporarilyDisablesAndRestoresSettings,
    testPlaybackGuardDetectsEofWithoutIdle,
    testGuardDoesNotRestoreDuringReloadTransition,
    testReadOrderFallsBackToTextutilForInvalidUtf8,
    testSkipsSystemDirectories,
    testPickCancelDoesNothing
  ];

  let passed = 0;
  for (const test of tests) {
    try {
      await test();
      passed += 1;
      console.log("ok - " + test.name);
    } catch (error) {
      console.error("not ok - " + test.name);
      console.error(error);
      process.exitCode = 1;
    }
  }
  console.log("\n" + passed + "/" + tests.length + " tests passed");
}

run();
