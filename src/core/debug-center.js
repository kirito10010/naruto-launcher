// 调试中心：运行日志 / 网址调试 / 视频请求 / 环境信息
const { BrowserWindow, ipcMain, app, shell, clipboard } = require('electron');
const fs = require('fs');
const path = require('path');
const urlTool = require('./url-tool');

const MAX_VIEW_LINES = 2000;
const MAX_PRE_LINES = 500;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const FLUSH_MS = 200;
const FLUSH_LINES = 30;
const MAX_VIDEO_ROWS = 300;

const DEBUG_DIR = process.env.NARUTO_DEBUG_DIR || app.getPath('desktop');

let win = null;
let recording = false;
let paused = false;
let logPath = '';
let baseName = '';
let fileSeq = 1;
let fileBytes = 0;
let lines = [];
let preBuffer = [];
let pending = [];
let flushTimer = null;
let lastError = '';
let videoRequests = [];
let pendingTab = '';
let getEnvFn = null;
let getThemeFn = null;
let userDataDir = app.getPath('userData');
let logFn = null;

function pad2(n) { return String(n).padStart(2, '0'); }
function stamp() {
  const d = new Date();
  return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' +
    pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
}
function nowIso() { return new Date().toISOString(); }
function lineText(l) { return '[' + l.ts + '] [' + l.level + '] [' + l.source + '] ' + l.message + '\n'; }

function sendState() {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('debug-state', {
      recording: recording,
      paused: paused,
      path: logPath,
      error: lastError
    });
  } catch (e) { /* ignore */ }
}

function sendLine(line) {
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send('debug-line', line); } catch (e) { /* ignore */ }
}

function send(channel, payload) {
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send(channel, payload); } catch (e) { /* ignore */ }
}

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
}

function pruneOldLogs() {
  try {
    ensureDir(DEBUG_DIR);
    const files = fs.readdirSync(DEBUG_DIR).filter(function (n) { return /^naruto-debug-.*\.log$/i.test(n); });
    const rows = files.map(function (n) {
      const p = path.join(DEBUG_DIR, n);
      let m = 0;
      try { m = fs.statSync(p).mtimeMs; } catch (e) { /* ignore */ }
      return { p: p, m: m, n: n };
    }).sort(function (a, b) { return b.m - a.m; });
    rows.slice(10).forEach(function (r) {
      try { fs.unlinkSync(r.p); } catch (e) { /* ignore */ }
    });
  } catch (e) { /* ignore */ }
}

function openFile() {
  if (!logPath) return;
  ensureDir(DEBUG_DIR);
  const buffered = preBuffer.map(lineText).join('');
  try {
    fs.writeFileSync(logPath,
      '# 火影OL 调试中心日志\n# 开始时间: ' + nowIso() + '\n# 关闭调试中心后停止记录\n\n' + buffered,
      'utf8');
    fileBytes = fs.statSync(logPath).size;
    lines = preBuffer.slice(-MAX_VIEW_LINES);
    preBuffer = [];
  } catch (e) {
    lastError = '无法写入桌面日志: ' + e.message;
    logPath = '';
    fileBytes = 0;
  }
}

function rotateIfNeeded() {
  if (!logPath || fileBytes <= MAX_FILE_BYTES) return;
  fileSeq++;
  logPath = path.join(DEBUG_DIR, baseName + '-' + fileSeq + '.log');
  try {
    fs.writeFileSync(logPath, '# 调试日志（续 ' + fileSeq + '） ' + nowIso() + '\n\n', 'utf8');
    fileBytes = fs.statSync(logPath).size;
  } catch (e) {
    lastError = '日志滚动失败: ' + e.message;
  }
}

function flush() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!pending.length) return;
  if (!recording || paused || !logPath) {
    pending = [];
    return;
  }
  const text = pending.join('');
  pending = [];
  try {
    rotateIfNeeded();
    fs.appendFileSync(logPath, text, 'utf8');
    fileBytes += Buffer.byteLength(text);
  } catch (e) {
    lastError = '写日志失败: ' + e.message;
    sendState();
  }
}

function scheduleFlush() {
  if (pending.length >= FLUSH_LINES) {
    flush();
    return;
  }
  if (flushTimer) return;
  flushTimer = setTimeout(flush, FLUSH_MS);
}

function write(source, level, message) {
  const lv = String(level || 'INFO').toUpperCase();
  const src = String(source || 'app');
  let msg = String(message == null ? '' : message);
  if (msg.length > 4000) msg = msg.slice(0, 4000) + ' …';
  const line = { ts: nowIso(), level: lv, source: src, message: msg };

  if (recording && !paused) {
    lines.push(line);
    if (lines.length > MAX_VIEW_LINES) lines = lines.slice(-MAX_VIEW_LINES);
    sendLine(line);
    pending.push(lineText(line));
    scheduleFlush();
  } else {
    preBuffer.push(line);
    if (preBuffer.length > MAX_PRE_LINES) preBuffer = preBuffer.slice(-MAX_PRE_LINES);
    if (win && !win.isDestroyed()) sendLine(line);
  }
}

function video(entry) {
  const item = {
    ts: nowIso(),
    name: String(entry && entry.name || ''),
    hit: !!(entry && entry.hit),
    local: String(entry && entry.local || ''),
    url: String(entry && entry.url || '')
  };
  videoRequests.unshift(item);
  if (videoRequests.length > MAX_VIDEO_ROWS) videoRequests = videoRequests.slice(0, MAX_VIDEO_ROWS);
  send('video-request', item);
  write('video', item.hit ? 'INFO' : 'WARN', (item.hit ? '命中' : '未命中') + '视频: ' + item.name);
}

function start() {
  if (recording && !paused) return logPath;
  paused = false;
  if (recording && logPath) {
    sendState();
    return logPath;
  }
  baseName = 'naruto-debug-' + stamp();
  logPath = path.join(DEBUG_DIR, baseName + '.log');
  fileSeq = 1;
  fileBytes = 0;
  lastError = '';
  pending = [];
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('debug-cleared'); } catch (e) { /* ignore */ }
  }
  openFile();
  recording = true;
  pruneOldLogs();
  sendState();
  return logPath;
}

function pause() {
  flush();
  paused = true;
  sendState();
}

function resume() {
  paused = false;
  sendState();
}

function stop() {
  flush();
  recording = false;
  paused = false;
  sendState();
}

function clearView() {
  lines = [];
  pending = [];
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('debug-cleared'); } catch (e) { /* ignore */ }
  }
}

function recentEvents(limit) {
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < (limit || 20); i--) {
    const l = lines[i];
    if (l.level === 'ERROR' || l.level === 'WARN' || /crash|hang|blank|error|fail/i.test(l.source + ' ' + l.message)) {
      out.push(l);
    }
  }
  return out.reverse();
}

function exportDiag() {
  const dir = path.join(DEBUG_DIR, 'naruto-diag-' + stamp());
  try {
    ensureDir(dir);
    const debugText = (logPath && fs.existsSync(logPath))
      ? fs.readFileSync(logPath, 'utf8')
      : lines.map(lineText).join('');
    fs.writeFileSync(path.join(dir, 'debug.log'), debugText, 'utf8');

    const env = getEnvFn ? getEnvFn() : {};
    env.recent = recentEvents(20);
    fs.writeFileSync(path.join(dir, 'env.txt'), JSON.stringify(env, null, 2), 'utf8');

    const csv = ['time,hit,name,local,url'];
    videoRequests.forEach(function (v) {
      const esc = function (s) { return '"' + String(s || '').replace(/"/g, '""') + '"'; };
      csv.push([esc(v.ts), v.hit ? 1 : 0, esc(v.name), esc(v.local), esc(v.url)].join(','));
    });
    fs.writeFileSync(path.join(dir, 'video-requests.csv'), csv.join('\n'), 'utf8');

    const crash = lines.filter(function (l) {
      return l.level === 'ERROR' || /crash|hang|blank|error|fail/i.test(l.source + ' ' + l.message);
    }).slice(-200).map(lineText).join('');
    fs.writeFileSync(path.join(dir, 'recent-crashes.txt'), crash, 'utf8');

    return { ok: true, path: dir };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function cleanupDebug() {
  const removed = [];
  const errors = [];
  function rm(p) {
    try {
      if (!fs.existsSync(p)) return;
      const st = fs.statSync(p);
      if (st.isDirectory()) fs.rmdirSync(p, { recursive: true });
      else fs.unlinkSync(p);
      removed.push(p);
    } catch (e) {
      errors.push(p + ': ' + e.message);
    }
  }
  rm(path.join(userDataDir, 'launcher.log'));
  rm(path.join(userDataDir, 'captures'));
  try {
    const files = fs.readdirSync(DEBUG_DIR).filter(function (n) { return /^naruto-debug-.*\.log$/i.test(n); });
    files.forEach(function (n) {
      const p = path.join(DEBUG_DIR, n);
      if (logPath && path.basename(logPath) === n) return;
      try { fs.unlinkSync(p); removed.push(p); } catch (e) { errors.push(p + ': ' + e.message); }
    });
  } catch (e) {
    errors.push(e.message);
  }
  return { ok: true, removed: removed, errors: errors };
}

function ensureWindow() {
  if (win && !win.isDestroyed()) return win;
  const th = getThemeFn ? getThemeFn() : null;
  win = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 820,
    minHeight: 520,
    frame: false,
    title: '调试中心',
    backgroundColor: th && th.winBg ? th.winBg : '#ddf3ea',
    webPreferences: {
      nodeIntegration: true,
      nodeIntegrationInSubFrames: false,
      contextIsolation: false,
      webSecurity: true
    }
  });
  const w = win;
  const active = () => win === w && !w.isDestroyed() && !w.webContents.isDestroyed();
  // The sender owns one specific center, not whichever window is open later.
  urlTool.setSender(function (channel, payload) {
    if (!active()) return false;
    w.webContents.send(channel, payload);
    return true;
  }, active);
  w.setMenu(null);
  w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(renderHtml()));
  w.webContents.on('did-finish-load', () => {
    if (!active()) return;
    try {
      w.webContents.send('debug-lines', lines);
      w.webContents.send('debug-videos', videoRequests);
      if (getThemeFn) w.webContents.send('debug-theme', getThemeFn());
      if (pendingTab) w.webContents.send('debug-tab', pendingTab);
      sendState();
    } catch (e) { /* ignore */ }
    urlTool.refreshContext();
  });
  w.on('focus', () => {
    if (active()) urlTool.refreshContext();
  });
  w.webContents.on('destroyed', () => {
    if (win === w) urlTool.setSender(null);
  });
  w.on('closed', () => {
    if (win !== w) return;
    urlTool.setSender(null);
    win = null;
    stop();
    lines = [];
  });
  urlTool.refreshContext();
  return w;
}

function open(tab) {
  pendingTab = tab || 'log';
  ensureWindow();
  if (!recording) start();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  try { win.webContents.send('debug-tab', pendingTab); } catch (e) { /* ignore */ }
  if (getThemeFn) { try { win.webContents.send('debug-theme', getThemeFn()); } catch (e) { /* ignore */ } }
  sendState();
}

function refreshTheme(theme) {
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send('debug-theme', theme || (getThemeFn ? getThemeFn() : null)); } catch (e) { /* ignore */ }
}

function isOpen() { return !!(win && !win.isDestroyed()); }
function isTrustedSender(event) {
  if (!event || !win || win.isDestroyed() || event.sender !== win.webContents) return false;
  // senderFrame/mainFrame are checked where provided; Electron 11 also relies
  // on subframe Node being disabled and the script-only opaque sandbox.
  if (event.senderFrame && event.senderFrame !== win.webContents.mainFrame) return false;
  return !win.webContents.isDestroyed();
}
function isRecording() { return recording && !paused; }
function getPath() { return logPath; }
function getVideoRequests() { return videoRequests.slice(); }

function init(opts) {
  opts = opts || {};
  getEnvFn = typeof opts.getEnv === 'function' ? opts.getEnv : null;
  getThemeFn = typeof opts.getTheme === 'function' ? opts.getTheme : null;
  userDataDir = opts.userDataDir || userDataDir;
  logFn = typeof opts.log === 'function' ? opts.log : null;
}

// This function is embedded verbatim as static parent code, never with guest
// data. A fresh iframe element gives every generation a distinct WindowProxy.
function setupUrlBridge() {
  var generation = 0, frameReady = false, closed = false, lastId = 0;
  var actions = Object.create(null);
  actions.context = function () { return ipcRenderer.invoke('url-tool:context'); };
  actions.request = function (p) { return ipcRenderer.invoke('url-tool:request', p); };
  actions.copy = function (p) { return ipcRenderer.invoke('url-tool:copy', p); };
  actions.save = function (p) { return ipcRenderer.invoke('url-tool:save', p); };
  actions.navigate = function (p) { ipcRenderer.send('url-tool:navigate', p); return { ok: true }; };
  function current(f, g) {
    return !closed && urlReady && g === generation && f && f.parentNode && $('urlFrame') === f;
  }
  function post(f, g, message) {
    if (!frameReady || !current(f, g)) return;
    message.generation = g;
    try { f.contentWindow.postMessage(message, '*'); } catch (e) { /* disposed */ }
  }
  function ensure() {
    if (closed || urlReady) return;
    urlReady = true;
    frameReady = false;
    lastId = 0;
    var g = ++generation;
    ipcRenderer.invoke('debug-center-url-html').then(function (html) {
      if (closed || !urlReady || g !== generation) return;
      var old = $('urlFrame'), pane = $('tab-url');
      var f = document.createElement('iframe');
      f.id = 'urlFrame';
      f.setAttribute('sandbox', 'allow-scripts');
      f.srcdoc = html;
      // Set srcdoc before insertion: do not handshake with initial about:blank.
      f.onload = function () {
        if (!current(f, g)) return;
        // A second load invalidates pending responses rather than reusing IDs.
        if (frameReady) { reset(); return; }
        frameReady = true;
        post(f, g, { type: 'url-tool:init' });
      };
      if (old && old.parentNode) old.parentNode.replaceChild(f, old);
      else { pane.textContent = ''; pane.appendChild(f); }
    }).catch(function (e) {
      if (closed || g !== generation) return;
      urlReady = false;
      frameReady = false;
      $('tab-url').textContent = '网址调试面板加载失败：' + String(e.message || e);
    });
  }
  function reset() {
    if (closed) return;
    urlReady = false;
    frameReady = false;
    ensure();
  }
  window.addEventListener('message', function (event) {
    var f = $('urlFrame'), m = event.data;
    if (!frameReady || !current(f, generation) || event.source !== f.contentWindow) return;
    if (!m || m.type !== 'url-tool:action' || m.generation !== generation) return;
    if (typeof m.action !== 'string' || !Object.prototype.hasOwnProperty.call(actions, m.action)) return;
    if (!Number.isSafeInteger(m.id) || m.id <= lastId) return;
    lastId = m.id;
    var g = generation, id = m.id, action = m.action;
    // Capture frame/ID/generation before the async result; never target whatever
    // frame happens to be current when an old invocation finishes.
    Promise.resolve().then(function () {
      if (!frameReady || !current(f, g)) return;
      return actions[action](m.payload);
    }).then(function (data) {
      post(f, g, { type: 'url-tool:response', id: id, action: action, data: data });
    }).catch(function (e) {
      post(f, g, { type: 'url-tool:response', id: id, action: action, error: String(e.message || e) });
    });
  });
  window.addEventListener('beforeunload', function () {
    closed = true;
    frameReady = false;
    generation++;
  });
  return {
    ensure: ensure,
    reset: reset,
    forward: function (type, data) { post($('urlFrame'), generation, { type: type, data: data }); }
  };
}

function renderHtml() {
  return '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>调试中心</title><style>' +
    '*{margin:0;padding:0;box-sizing:border-box}' +
    ':root{--bg:#f4f5f7;--panel:#fff;--border:#d7dce3;--text:#202833;--sub:#586474;--accent:#08766e;--hover:rgba(116,128,147,.12);--shadow:rgba(25,34,48,.08);--danger:#b42332;--warn:#995109;--success:#167144}' +
    '@media (prefers-color-scheme:dark){:root{--bg:#181b20;--panel:#22262d;--border:#414954;--text:#edf0f4;--sub:#b2bdcb;--accent:#65d6c6;--hover:rgba(166,180,201,.14);--shadow:rgba(0,0,0,.2);--danger:#ff9da6;--warn:#f7c376;--success:#78dba7}}' +
    '::-webkit-scrollbar{width:8px;height:8px}' +
    '::-webkit-scrollbar-thumb{background:rgba(128,140,158,.5);border:2px solid transparent;background-clip:padding-box;border-radius:8px}' +
    '::-webkit-scrollbar-thumb:hover{background-color:var(--sub)}::-webkit-scrollbar-corner{background:transparent}' +
    'html,body{height:100%;background:var(--bg);color:var(--text);font-family:"Microsoft YaHei",Consolas,sans-serif;font-size:12px}' +
    'body{display:flex;flex-direction:column;overflow:hidden}' +
    '.top{display:flex;align-items:center;gap:10px;padding:7px 8px 7px 12px;border-bottom:1px solid var(--border);background:var(--panel);flex-wrap:wrap;-webkit-app-region:drag;user-select:none}' +
    '.dc-title{font-size:13.5px;font-weight:600;letter-spacing:.3px;margin-right:2px}' +
    '.tabs{display:flex;min-width:0;gap:4px;-webkit-app-region:no-drag}' +
    '.tab{height:28px;padding:0 12px;border-color:transparent;background:transparent;color:var(--sub);font-size:12px}' +
    '.tab:hover{color:var(--text);background:var(--hover)}' +
    '.tab.active,.tab.active:hover{color:var(--accent);background:var(--hover);border-color:currentColor;font-weight:600}' +
    '.top-right{display:flex;align-items:center;min-width:0;max-width:100%;gap:8px;margin-left:auto;flex-wrap:wrap;-webkit-app-region:no-drag}' +
    '.dot{width:8px;height:8px;border-radius:50%;background:#94a3b8;flex:0 0 8px}' +
    '.dot.on{background:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.15)}' +
    '.dot.pause{background:#eab308}.dot.err{background:#ef4444}' +
    '#state,#file,button{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '#state{max-width:100%;color:var(--sub)}' +
    '#file{max-width:260px;font-size:11px;color:var(--sub);cursor:pointer}' +
    '#file:hover{color:var(--accent);text-decoration:underline}' +
    'button{height:26px;padding:0 10px;border:1px solid var(--border);border-radius:8px;background:var(--panel);color:var(--text);font-size:11px;cursor:pointer;font-family:inherit}' +
    'button:enabled:hover{background:var(--hover);border-color:var(--sub)}' +
    'button:disabled{opacity:.55;cursor:not-allowed}' +
    'button:focus,input:focus{outline:2px solid var(--accent);outline-offset:2px}' +
    '.winbtn{width:32px;height:24px;padding:0;border:none;background:transparent;color:var(--sub);border-radius:6px;font-size:14px;cursor:pointer;-webkit-app-region:no-drag}' +
    '.winbtn:hover{background:var(--hover);color:var(--text)}' +
    '.winbtn.close:hover{background:#c83240;color:#fff}' +
    '.pane{flex:1;min-width:0;min-height:0;display:none;flex-direction:column}' +
    '.pane.active{display:flex}' +
    '.bar2{display:flex;align-items:center;gap:8px;padding:7px 10px;border-bottom:1px solid var(--border);background:var(--panel);flex-wrap:wrap}' +
    '#filter{height:26px;width:220px;max-width:100%;min-width:0;padding:0 8px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--text);caret-color:var(--accent);font-size:11px;font-family:inherit}' +
    '#filter::placeholder{color:var(--sub);opacity:1}#filter:hover{border-color:var(--sub)}' +
    '#filter:focus{border-color:var(--accent);background:var(--panel)}' +
    '#log,.tablewrap,#envBox{flex:1;min-height:0;min-width:0;overflow:auto;background:var(--panel)}' +
    '#log{padding:8px 10px;line-height:1.55}' +
    '.ln,#envBox{white-space:pre-wrap;overflow-wrap:anywhere}' +
    '.ln{padding:1px 0}' +
    '.ln .t,.ln .src{color:var(--sub)}.ln.INFO .lv{color:var(--accent)}.ln.WARN .lv{color:var(--warn)}.ln.ERROR .lv{color:var(--danger)}' +
    '#tab-url{padding:0}' +
    '#urlFrame{flex:1;width:100%;height:100%;border:0;background:var(--bg);display:block}' +
    'table{width:100%;border-collapse:collapse;font-size:11px}' +
    'th,td{padding:5px 7px;border-bottom:1px solid var(--border);text-align:left;vertical-align:top}' +
    'th{position:sticky;top:0;background:var(--bg);box-shadow:inset 0 -1px var(--border);color:var(--sub);font-weight:600;z-index:1}' +
    'th,td:first-child,td:nth-child(3),td:last-child{white-space:nowrap}' +
    'td,.hint,#toast{overflow-wrap:anywhere}' +
    'tbody tr:hover{background:var(--hover)}' +
    '.hit{color:var(--success);font-weight:600}.miss{color:var(--danger);font-weight:600}' +
    '.hint{color:var(--sub);font-size:11px}' +
    '#envBox{margin:0;padding:10px 12px;font-size:11px;line-height:1.55}' +
    '#toast{position:fixed;right:14px;bottom:12px;padding:7px 12px;border-radius:8px;background:#222b38;border:1px solid var(--border);color:#edf0f4;box-shadow:0 6px 18px var(--shadow);font-size:11px;display:none;max-width:60%;z-index:9}' +
    '</style></head><body>' +
    '<div class="top">' +
      '<span class="dc-title">调试中心</span>' +
      '<div class="tabs">' +
        '<button class="tab active" data-tab="log">运行日志</button>' +
        '<button class="tab" data-tab="url">网址调试</button>' +
        '<button class="tab" data-tab="video">视频请求</button>' +
        '<button class="tab" data-tab="env">环境信息</button>' +
      '</div>' +
      '<div class="top-right">' +
        '<i class="dot" id="dot"></i><span id="state">准备中…</span>' +
        '<span id="file" title="点击复制路径"></span>' +
        '<button id="btnExport">导出诊断包</button>' +
        '<button id="btnCleanup">清理调试残留</button>' +
        '<button class="winbtn" id="btnMin" title="最小化">—</button>' +
        '<button class="winbtn close" id="btnClose" title="关闭">×</button>' +
      '</div>' +
    '</div>' +
    '<div class="pane active" id="tab-log">' +
      '<div class="bar2">' +
        '<input id="filter" placeholder="过滤日志…" />' +
        '<button id="btnToggle">暂停</button>' +
        '<button id="btnClear">清空视图</button>' +
        '<button id="btnFolder">打开文件夹</button>' +
      '</div>' +
      '<div id="log"></div>' +
    '</div>' +
    '<div class="pane" id="tab-url"><iframe id="urlFrame" sandbox="allow-scripts" src="about:blank"></iframe></div>' +
    '<div class="pane" id="tab-video">' +
      '<div class="bar2"><span id="videoCount" class="hint">0 条</span><button id="btnVideoClear">清空列表</button><span class="hint">只记录 res.huoying.qq.com/.../assets/battle/video/*.flv</span></div>' +
      '<div class="tablewrap"><table><thead><tr><th>时间</th><th>文件名</th><th>命中</th><th>本地文件</th><th>URL</th><th></th></tr></thead><tbody id="videoBody"></tbody></table></div>' +
    '</div>' +
    '<div class="pane" id="tab-env">' +
      '<div class="bar2"><button id="btnEnvRefresh">刷新</button><button id="btnEnvCopy">复制环境信息</button><label class="hint" style="display:flex;align-items:center;gap:4px"><input type="checkbox" id="blankWatch"> 黑屏/白屏检测</label><span class="hint">不包含 cookie/token</span></div>' +
      '<pre id="envBox"></pre>' +
    '</div>' +
    '<div id="toast"></div>' +
    '<script>' +
    'const { ipcRenderer, clipboard } = require("electron");' +
    'var $ = function(id){ return document.getElementById(id); };' +
    'var logEl=$("log"), autoScroll=true, filterText="";' +
    'var videos=[]; var urlReady=false; var envCache="";' +
    'var urlBridge=(' + setupUrlBridge.toString() + ')();' +
    'function applyTheme(t){if(!t)return;var r=document.documentElement.style;if(t.bg)r.setProperty("--bg",t.bg);if(t.panel)r.setProperty("--panel",t.panel);if(t.border)r.setProperty("--border",t.border);if(t.text)r.setProperty("--text",t.text);if(t.sub)r.setProperty("--sub",t.sub);if(t.accent)r.setProperty("--accent",t.accent);if(t.accent2)r.setProperty("--accent2",t.accent2);if(t.accentText)r.setProperty("--accentText",t.accentText);if(t.hover)r.setProperty("--hover",t.hover);if(t.shadow)r.setProperty("--shadow",t.shadow);}' +
    'function esc(s){return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");}' +
    'function pad(n){return n<10?"0"+n:""+n;}' +
    'function shortTs(iso){var d=new Date(iso);if(isNaN(d.getTime()))return iso;return pad(d.getHours())+":"+pad(d.getMinutes())+":"+pad(d.getSeconds());}' +
    'function toast(t,err){var e=$("toast");e.textContent=t;e.style.color=err?"#ff9b9b":"#93c5fd";e.style.display="block";clearTimeout(window.__toastT);window.__toastT=setTimeout(function(){e.style.display="none";},3500);}' +
    'function switchTab(t){Array.prototype.forEach.call(document.querySelectorAll(".tab"),function(b){b.classList.toggle("active",b.dataset.tab===t);});Array.prototype.forEach.call(document.querySelectorAll(".pane"),function(p){p.classList.toggle("active",p.id==="tab-"+t);});if(t==="url")ensureUrl();if(t==="env")loadEnv();if(t==="video")loadVideos();}' +
    'Array.prototype.forEach.call(document.querySelectorAll(".tab"),function(b){b.onclick=function(){switchTab(b.dataset.tab);};});' +
    'function addLine(l,prepend){if(!l)return;if(filterText&&(String(l.message)+" "+l.source).toLowerCase().indexOf(filterText)<0)return;var d=document.createElement("div");d.className="ln "+l.level;d.innerHTML=\'<span class="t">\'+esc(shortTs(l.ts))+\'</span> <span class="lv">[\'+esc(l.level)+\']</span> <span class="src">[\'+esc(l.source)+\']</span> <span class="msg">\'+esc(l.message)+\'</span>\';if(prepend)logEl.insertBefore(d,logEl.firstChild);else logEl.appendChild(d);while(logEl.childNodes.length>2500)logEl.removeChild(logEl.firstChild);if(autoScroll&&!prepend)logEl.scrollTop=logEl.scrollHeight;}' +
    'function rerender(list){logEl.innerHTML="";(list||[]).forEach(function(l){addLine(l,false);});}' +
    'logEl.addEventListener("scroll",function(){autoScroll=(logEl.scrollHeight-logEl.scrollTop-logEl.clientHeight)<24;});' +
    '$("filter").addEventListener("input",function(e){filterText=String(e.target.value||"").trim().toLowerCase();ipcRenderer.send("debug-console-refilter");});' +
    '$("btnToggle").onclick=function(){ipcRenderer.send("debug-console-toggle");};' +
    '$("btnClear").onclick=function(){ipcRenderer.send("debug-console-clear");};' +
    '$("btnFolder").onclick=function(){ipcRenderer.send("debug-console-folder");};' +
    '$("file").onclick=function(){if(window.__debugPath){clipboard.writeText(window.__debugPath);this.title="已复制";toast("日志路径已复制");}};' +
    'ipcRenderer.on("debug-state",function(e,s){var dot=$("dot");dot.className="dot"+(s.recording?(s.paused?" pause":" on"):" err");var txt=s.recording?(s.paused?"已暂停":"记录中"):"已停止";if(s.error)txt+=" · "+s.error;$("state").textContent=txt;$("file").textContent=s.path||"（未写入文件）";$("file").title=s.path||"";window.__debugPath=s.path||"";$("btnToggle").textContent=s.recording&&!s.paused?"暂停":"继续";});' +
    'ipcRenderer.on("debug-lines",function(e,list){rerender(list||[]);});' +
    'ipcRenderer.on("debug-line",function(e,l){addLine(l,false);});' +
    'ipcRenderer.on("debug-cleared",function(){logEl.innerHTML="";});' +
    'ipcRenderer.on("debug-tab",function(e,t){switchTab(t);});' +
    'ipcRenderer.on("debug-theme",function(e,t){applyTheme(t);if(urlReady)urlBridge.reset();});' +
    'ipcRenderer.on("video-request",function(e,v){videos.unshift(v);if(videos.length>300)videos.length=300;renderVideos();});' +
    'ipcRenderer.on("debug-videos",function(e,list){videos=list||[];renderVideos();});' +
    'function renderVideos(){var body=$("videoBody");body.innerHTML="";$("videoCount").textContent=videos.length+" 条";videos.forEach(function(v){var tr=document.createElement("tr");var t=document.createElement("td");t.textContent=shortTs(v.ts);tr.appendChild(t);var n=document.createElement("td");n.textContent=v.name;tr.appendChild(n);var h=document.createElement("td");h.className=v.hit?"hit":"miss";h.textContent=v.hit?"命中":"未命中";tr.appendChild(h);var l=document.createElement("td");l.textContent=v.local||"-";tr.appendChild(l);var u=document.createElement("td");u.textContent=v.url;u.title=v.url;tr.appendChild(u);var a=document.createElement("td");var b=document.createElement("button");b.textContent="复制文件名";b.onclick=function(){clipboard.writeText(v.name);toast("已复制 "+v.name);};a.appendChild(b);tr.appendChild(a);body.appendChild(tr);});}' +
    'function loadVideos(){ipcRenderer.invoke("debug-center-videos").then(function(list){videos=list||[];renderVideos();});}' +
    '$("btnVideoClear").onclick=function(){videos=[];renderVideos();};' +
    'function ensureUrl(){urlBridge.ensure();}' +
    'ipcRenderer.on("url-tool:net",function(e,d){urlBridge.forward("url-tool:net",d);});' +
    'ipcRenderer.on("url-tool:net-reset",function(){urlBridge.forward("url-tool:net-reset",null);});' +
    'ipcRenderer.on("url-tool:ctx",function(e,c){urlBridge.forward("url-tool:ctx",c);});' +
    'function loadEnv(){ipcRenderer.invoke("debug-center-env").then(function(env){envCache=JSON.stringify(env,null,2);$("envBox").textContent=envCache;$("blankWatch").checked=!!(env&&env.blankWatch);}).catch(function(e){$("envBox").textContent="读取失败: "+e.message;});}' +
    '$("btnEnvRefresh").onclick=loadEnv;' +
    '$("blankWatch").onchange=function(){ipcRenderer.send("debug-center-blank-watch",this.checked);};' +
    '$("btnEnvCopy").onclick=function(){clipboard.writeText(envCache||"");toast("环境信息已复制");};' +
    '$("btnExport").onclick=function(){toast("正在导出诊断包…");ipcRenderer.invoke("debug-center-export").then(function(r){if(r&&r.ok){toast("已导出到："+r.path);}else{toast("导出失败："+(r&&r.error||""),true);}});};' +
    '$("btnCleanup").onclick=function(){if(!confirm("只删除调试文件（launcher.log、captures、旧调试日志），不会删除账号/配置/奥义视频/资源缓存。确定继续？"))return;ipcRenderer.invoke("debug-center-cleanup").then(function(r){if(r&&r.ok){toast("已清理 "+r.removed.length+" 项"+(r.errors&&r.errors.length?"，失败 "+r.errors.length+" 项":""));}else{toast("清理失败",true);}});};' +
    '$("btnMin").onclick=function(){ipcRenderer.send("debug-center-minimize");};' +
    '$("btnClose").onclick=function(){ipcRenderer.send("debug-center-close");};' +
    'ipcRenderer.send("debug-console-ready");' +
    'loadVideos();' +
    '</scr' + 'ipt></body></html>';
}

ipcMain.on('debug-console-ready', (event) => {
  if (!win || event.sender !== win.webContents) return;
  try {
    event.sender.send('debug-lines', lines);
    event.sender.send('debug-videos', videoRequests);
    if (pendingTab) event.sender.send('debug-tab', pendingTab);
  } catch (e) { /* ignore */ }
  sendState();
});

ipcMain.on('debug-console-toggle', (event) => {
  if (!win || event.sender !== win.webContents) return;
  if (!recording) start();
  else if (paused) resume();
  else pause();
});

ipcMain.on('debug-console-clear', (event) => {
  if (!win || event.sender !== win.webContents) return;
  clearView();
});

ipcMain.on('debug-console-folder', (event) => {
  if (!win || event.sender !== win.webContents) return;
  try {
    if (logPath && fs.existsSync(logPath)) shell.showItemInFolder(logPath);
    else shell.openPath(DEBUG_DIR);
  } catch (e) { /* ignore */ }
});

ipcMain.on('debug-console-refilter', (event) => {
  if (!win || event.sender !== win.webContents) return;
  try { event.sender.send('debug-lines', lines); } catch (e) { /* ignore */ }
});

ipcMain.handle('debug-center-env', () => {
  const env = getEnvFn ? getEnvFn() : {};
  env.recent = recentEvents(20);
  return env;
});

ipcMain.handle('debug-center-videos', () => videoRequests.slice());

ipcMain.handle('debug-center-url-html', (event) => {
  if (!isTrustedSender(event)) throw new Error('网址工具权限不足');
  // Reject to the parent's textContent error view, never interpolate an error
  // into HTML. Context is requested only after the iframe load handshake.
  return urlTool.renderHtml({}, getThemeFn ? getThemeFn() : null);
});

ipcMain.handle('debug-center-export', () => exportDiag());

ipcMain.handle('debug-center-cleanup', () => cleanupDebug());

ipcMain.on('debug-center-minimize', function () {
  if (win && !win.isDestroyed()) win.minimize();
});

ipcMain.on('debug-center-close', function () {
  if (win && !win.isDestroyed()) win.close();
});

module.exports = {
  init,
  open,
  write,
  video,
  start,
  stop,
  isOpen,
  isTrustedSender,
  isRecording,
  getPath,
  getVideoRequests,
  refreshTheme
};
