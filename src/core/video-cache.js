// 奥义视频 H.264 本地缓存
//
// 视频库放在 userData/aoyi/videos，由 manifest.json 建立
// 「游戏资源名 -> 本地文件」映射；导入/删除后可 reload，不用重启服务。
//
// 命中时由 src/core/asset-cache.js 的唯一 webRequest 监听器把
// res.huoying.qq.com 的 assets/battle/video/*.flv 重定向到本服务；
// 未命中一律原样放行，回 CDN 拉原片。
const fs = require('fs');
const http = require('http');
const path = require('path');

const VIDEO_HOST = 'res.huoying.qq.com';
const VIDEO_PATH_RE = /^\/([^/]+)\/assets\/battle\/video\/([^/]+\.flv)$/i;

let logFn = null;
let onLogFn = null;
let videoDir = '';
let manifestFile = '';
let server = null;
let serverUrl = '';
let started = false;
let entries = new Map();
let onVideoRequest = null;

const hitLogged = new Set();
const reported = new Set();

function log(level, message) {
  const lv = level === 'warn' ? 'WARN' : (level === 'error' ? 'ERROR' : 'INFO');
  if (typeof onLogFn === 'function') {
    try { onLogFn(lv, message); } catch (e) { /* ignore */ }
    return;
  }
  try {
    if (typeof logFn === 'function') logFn('[video] ' + message, lv);
  } catch (e) { /* ignore */ }
}

function init(opts) {
  logFn = opts && opts.log ? opts.log : null;
  onLogFn = opts && opts.onLog ? opts.onLog : null;
  videoDir = opts && opts.videoDir ? opts.videoDir : '';
  manifestFile = opts && opts.manifestFile ? opts.manifestFile : '';
  onVideoRequest = opts && typeof opts.onVideoRequest === 'function' ? opts.onVideoRequest : null;
}

function formatSize(bytes) {
  if (!bytes) return '未知大小';
  return (bytes / 1048576).toFixed(1) + 'MB';
}

function addEntry(map, servedName, file) {
  if (!file) return;
  let st;
  try { st = fs.statSync(file); } catch (e) { return; }
  if (!st.isFile()) return;
  const key = servedName.toLowerCase();
  if (map.has(key)) log('warn', '资源名重复，后者覆盖: ' + servedName);
  map.set(key, { name: servedName, file: file, bytes: st.size });
}

// 读取 manifest；失败/缺失时回退为「文件名 = 资源名」
function loadEntries(dir, mf) {
  const map = new Map();
  if (!dir) return map;

  if (mf) {
    try {
      const raw = String(fs.readFileSync(mf, 'utf8')).replace(/^\uFEFF/, '');
      const data = JSON.parse(raw);
      const videos = data && data.videos && typeof data.videos === 'object' ? data.videos : null;
      if (videos) {
        Object.keys(videos).forEach(function (served) {
          const local = String(videos[served] || '');
          if (!served || !local) return;
          addEntry(map, served, path.join(dir, path.basename(local)));
        });
      }
    } catch (e) {
      if (e && e.code !== 'ENOENT') log('warn', 'manifest 读取失败，按文件名回退: ' + e.message);
    }
  }

  if (map.size === 0) {
    let files = [];
    try { files = fs.readdirSync(dir); } catch (e) { return map; }
    files.forEach(function (name) {
      if (!/\.flv$/i.test(name)) return;
      addEntry(map, name, path.join(dir, name));
    });
  }

  return map;
}

function matchVideoUrl(urlString, map) {
  const table = map || entries;
  let u;
  try { u = new URL(urlString); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== VIDEO_HOST) return null;
  const m = VIDEO_PATH_RE.exec(u.pathname);
  if (!m) return null;
  return table.get(m[2].toLowerCase()) || null;
}

// null = 无 Range；'invalid' = 416；其余返回闭区间
function parseRange(header, size) {
  if (!header) return null;

  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return null;
  if (m[1] === '' && m[2] === '') return null;

  let start;
  let end;
  if (m[1] === '') {
    const suffix = parseInt(m[2], 10);
    if (!suffix) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
  }

  if (!isFinite(start) || !isFinite(end) || start > end || start >= size) return 'invalid';
  return { start: start, end: end };
}

function send(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
}

function countHit(entry) {
  const key = entry.name.toLowerCase();
  if (hitLogged.has(key)) return;
  hitLogged.add(key);
  log('info', 'H.264 命中 ' + entry.name + '（' + formatSize(entry.bytes) + '）');
}

function serveVideo(req, res, entry) {
  let size;
  try {
    size = fs.statSync(entry.file).size;
  } catch (e) {
    send(res, 404, { 'Cache-Control': 'no-store' }, 'not found');
    return;
  }

  const range = parseRange(req.headers.range, size);
  const headers = {
    'Content-Type': 'video/x-flv',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  };

  if (range === 'invalid') {
    headers['Content-Range'] = 'bytes */' + size;
    send(res, 416, headers);
    return;
  }

  if (range) {
    headers['Content-Length'] = range.end - range.start + 1;
    headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + size;
  } else {
    headers['Content-Length'] = size;
  }

  if (req.method === 'HEAD') {
    res.writeHead(range ? 206 : 200, headers);
    res.end();
    return;
  }

  res.writeHead(range ? 206 : 200, headers);
  countHit(entry);

  const stream = range
    ? fs.createReadStream(entry.file, { start: range.start, end: range.end })
    : fs.createReadStream(entry.file);
  stream.on('error', function () {
    try { res.destroy(); } catch (e) { /* ignore */ }
  });
  res.on('close', function () {
    stream.destroy();
  });
  stream.pipe(res);
}

function handleRequest(req, res) {
  try {
    const u = new URL(req.url, 'http://127.0.0.1');

    if (u.pathname === '/crossdomain.xml') {
      const body =
        '<?xml version="1.0"?>\n' +
        '<!DOCTYPE cross-domain-policy SYSTEM "http://www.adobe.com/xml/dtds/cross-domain-policy.dtd">\n' +
        '<cross-domain-policy><allow-access-from domain="*" /></cross-domain-policy>\n';
      send(res, 200, {
        'Content-Type': 'text/x-cross-domain-policy',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store'
      }, body);
      return;
    }

    if (u.pathname.indexOf('/v/') === 0) {
      const name = decodeURIComponent(u.pathname.slice(3));
      const entry = entries.get(name.toLowerCase());
      if (!entry) {
        send(res, 404, { 'Cache-Control': 'no-store' }, 'not found');
        return;
      }
      serveVideo(req, res, entry);
      return;
    }

    send(res, 404, { 'Cache-Control': 'no-store' }, 'not found');
  } catch (e) {
    try { send(res, 500, { 'Cache-Control': 'no-store' }, 'error'); } catch (e2) { /* ignore */ }
  }
}

function reload() {
  entries = loadEntries(videoDir, manifestFile);
  hitLogged.clear();
  reported.clear();
  log('info', '奥义视频库已刷新，共 ' + entries.size + ' 个资源名');
  return entries.size;
}

function start() {
  if (started) return Promise.resolve(serverUrl);

  reload();

  return new Promise(function (resolve) {
    server = http.createServer(handleRequest);
    server.on('error', function (e) {
      log('error', '本地视频服务启动失败: ' + e.message);
      server = null;
      resolve('');
    });
    server.listen(0, '127.0.0.1', function () {
      serverUrl = 'http://127.0.0.1:' + server.address().port;
      started = true;
      log('info', '奥义 H.264 本地服务已启动 ' + serverUrl + '（' + entries.size + ' 个资源名）');
      resolve(serverUrl);
    });
  });
}

// 唯一 onBeforeRequest 监听器由 asset-cache 统一注册，这里只做判定。
function reportVideo(name, url, entry) {
  if (!onVideoRequest) return;
  const key = String(name).toLowerCase() + '|' + (entry ? '1' : '0');
  if (reported.has(key)) return;
  reported.add(key);
  try {
    onVideoRequest({
      name: name,
      hit: !!entry,
      local: entry ? entry.file : '',
      url: url
    });
  } catch (e) { /* ignore */ }
}

function resolve(urlString) {
  let u;
  try { u = new URL(urlString); } catch (e) { return ''; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== VIDEO_HOST) return '';
  const m = VIDEO_PATH_RE.exec(u.pathname);
  if (!m) return '';

  const name = m[2];
  const entry = entries.get(name.toLowerCase()) || null;
  reportVideo(name, urlString, entry);
  if (!started || !serverUrl || !entry) return '';
  return serverUrl + '/v/' + encodeURIComponent(entry.name);
}

function stop() {
  if (!server) return;
  try { server.close(); } catch (e) { /* ignore */ }
  server = null;
  serverUrl = '';
  started = false;
}

module.exports = {
  init,
  start,
  resolve,
  reload,
  stop,
  // 测试用
  _loadEntries: loadEntries,
  _matchVideoUrl: matchVideoUrl,
  _parseRange: parseRange
};
