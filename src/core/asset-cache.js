// 游戏静态资源本地缓存（跨账号共享）
//
// 背景：商城/游戏窗口按账号使用独立 partition（persist:qq-<QQ>），Chromium 的 HTTP 缓存
// 也按 partition 存放 —— 换一个账号就要把 ~70MB 的 assets/flash/config 重新下一遍。
//
// 做法：起一个只监听 127.0.0.1 的静态服务，把 res.huoying.qq.com 的静态资源请求重定向过来。
// 命中直接读本地文件，未命中拉一次原站并落盘。缓存目录跨账号共用。
//
// 边界：
//   1. 只缓存 NarutoBeta*/{assets,flash,config}，且不带查询串、只处理 GET。
//   2. 不缓存 entry.swf / resource.cfg / empty.swf —— 它们用于客户端自更新与版本判定，
//      缓存旧版本会让客户端检测不到更新。
//   3. 奥义视频仍由 video-cache 负责；一个 session 只能挂一个 onBeforeRequest，
//      所以统一由本模块注册，先问 video-cache.resolve()。
//   4. 任何异常都放行回原站，不影响进游戏。
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const videoCache = require('./video-cache');
const swfPatch = require('./swf-patch');

const HOST = 'res.huoying.qq.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.141 Safari/537.36';
const REFERER = 'https://game.huoying.qq.com/';

const MAX_ENTRY = 64 * 1024 * 1024;        // 单文件上限
const MAX_TOTAL = 2 * 1024 * 1024 * 1024;  // 总量上限 2GB
const KEEP_MS = 90 * 24 * 3600 * 1000;     // 90 天没访问就清掉
const FETCH_TIMEOUT = 15000;
const EVICT_TARGET = 0.9;
const MEM_MAX_TOTAL = 64 * 1024 * 1024;    // 内存热缓存总量
const MEM_MAX_ENTRY = 8 * 1024 * 1024;     // 单文件进内存的上限

let cacheDir = '';
let server = null;
let serverUrl = '';
let enabled = true;
let logFn = null;
let onLogFn = null;
let onAssetFn = null;
let onPatchLogFn = null;
let totalBytes = 0;
let requestsSeen = 0;
let started = false;

const attachedSessions = new WeakSet();
const inflight = new Map();          // sha -> Promise<{ buf, type, lm } | null>
const mem = new Map();               // sha -> { buf, size, at }（只存原站原件）
let memBytes = 0;
let patchEnabled = { entry: false, core: true, battle: false };
const stats = { hit: 0, memHit: 0, miss: 0, hitBytes: 0, missBytes: 0, fail: 0, patched: 0 };
const agent = new https.Agent({ keepAlive: true, maxSockets: 32 });

function log(level, message) {
  const lv = level === 'warn' ? 'WARN' : (level === 'error' ? 'ERROR' : 'INFO');
  if (typeof onLogFn === 'function') {
    try { onLogFn(lv, message); } catch (e) { /* ignore */ }
    return;
  }
  try {
    if (typeof logFn === 'function') logFn('[cache] ' + message, lv);
  } catch (e) { /* 日志失败不影响请求 */ }
}

function formatSize(bytes) {
  if (!bytes) return '0MB';
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + 'GB';
  return (bytes / 1048576).toFixed(1) + 'MB';
}

// 只认这三类静态资源
function matchAsset(urlString) {
  let u;
  try { u = new URL(urlString); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== HOST) return null;
  if (u.search) return null;

  const parts = u.pathname.replace(/^\//, '').split('/');
  if (!/^NarutoBeta/.test(parts[0] || '')) return null;

  const second = parts[1] || '';
  if (second !== 'assets' && second !== 'flash' && second !== 'config') return null;
  // 奥义视频归 video-cache
  if (second === 'assets' && parts[2] === 'battle' && parts[3] === 'video') return null;

  // 活动 SWF 读取图片像素依赖原加载来源，不能改到 localhost。
  let decodedPath = u.pathname;
  try { decodedPath = decodeURIComponent(decodedPath); } catch (e) { /* 保持原路径 */ }
  const policyParts = path.posix.normalize(decodedPath).replace(/^\//, '').split('/');
  const category = policyParts[1];
  if ((category === 'assets' || category === 'flash') && policyParts[2] === 'miniGame') return null;
  if (category === 'flash' && policyParts[2] === 'operatingActivity' &&
      policyParts.length === 4 && policyParts[3] === 'NinjaJigsaw.swf') return null;

  // 解码一次后按完整 basename 判断，不误拦 my-entry.swf / entry.swf.png。
  let basename = path.posix.basename(u.pathname);
  try { basename = path.posix.basename(decodeURIComponent(basename)); } catch (e) { /* 非 UTF-8 文件名保持原样 */ }
  basename = basename.toLowerCase();
  if (basename === 'entry.swf' || basename === 'resource.cfg' || basename === 'empty.swf') return null;

  return { pathname: u.pathname, build: parts[0] };
}

function shaOf(pathname) {
  return crypto.createHash('sha1').update(pathname).digest('hex').slice(0, 20);
}

function binPathOf(sha) { return path.join(cacheDir, sha + '.bin'); }
function metaPathOf(sha) { return path.join(cacheDir, sha + '.json'); }

function guessType(pathname) {
  const ext = path.extname(pathname).toLowerCase();
  if (ext === '.swf') return 'application/x-shockwave-flash';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.xml') return 'text/xml';
  if (ext === '.json') return 'application/json';
  if (ext === '.flv') return 'video/x-flv';
  return 'application/octet-stream';
}

function readMeta(sha, pathname) {
  try {
    const m = JSON.parse(fs.readFileSync(metaPathOf(sha), 'utf8'));
    if (m && m.len >= 0) return m;
  } catch (e) { /* 元数据丢了就用推断值 */ }
  return { len: 0, type: guessType(pathname), build: '', lm: '', at: 0 };
}

function touch(sha) {
  try {
    const now = new Date();
    fs.utimesSync(binPathOf(sha), now, now);
  } catch (e) { /* ignore */ }
}

function memGet(sha) {
  const item = mem.get(sha);
  if (!item) return null;
  // LRU：重新插入到末尾
  mem.delete(sha);
  item.at = Date.now();
  mem.set(sha, item);
  return item.buf;
}

function memPut(sha, buf) {
  if (!Buffer.isBuffer(buf) || !buf.length || buf.length > MEM_MAX_ENTRY) return;
  const old = mem.get(sha);
  if (old) {
    memBytes -= old.size;
    mem.delete(sha);
  }
  mem.set(sha, { buf, size: buf.length, at: Date.now() });
  memBytes += buf.length;
  while (memBytes > MEM_MAX_TOTAL) {
    const key = mem.keys().next().value;
    const item = mem.get(key);
    if (!item) break;
    mem.delete(key);
    memBytes -= item.size;
  }
}

function memClear() {
  mem.clear();
  memBytes = 0;
}

// 未命中：向原站拉一次；失败返回 null
function fetchOrigin(pathname) {
  return new Promise(function (resolve) {
    const url = 'https://' + HOST + pathname;
    let req;
    try {
      req = https.get(url, {
        agent: agent,
        timeout: FETCH_TIMEOUT,
        headers: { 'User-Agent': UA, Referer: REFERER }
      }, function (res) {
        if (res.statusCode !== 200) {
          res.resume();
          // 4xx 不重试；5xx/网络错误交给 fetchOriginRetry 再试一次
          return resolve(res.statusCode >= 400 && res.statusCode < 500 ? { notFound: true } : null);
        }
        const declared = Number(res.headers['content-length'] || 0);
        if (declared > MAX_ENTRY) {
          res.resume();
          log('warn', '跳过超大文件 ' + pathname + '（' + formatSize(declared) + '）');
          return resolve(null);
        }
        const chunks = [];
        let size = 0;
        let aborted = false;
        res.on('data', function (c) {
          if (aborted) return;
          size += c.length;
          if (size > MAX_ENTRY) {
            aborted = true;
            try { req.destroy(); } catch (e) { /* ignore */ }
            resolve(null);
            return;
          }
          chunks.push(c);
        });
        res.on('end', function () {
          if (aborted) return;
          resolve({
            buf: Buffer.concat(chunks),
            type: res.headers['content-type'] || guessType(pathname),
            lm: res.headers['last-modified'] || ''
          });
        });
        res.on('error', function () { resolve(null); });
      });
    } catch (e) {
      return resolve(null);
    }
    req.on('error', function () { resolve(null); });
    req.on('timeout', function () {
      try { req.destroy(); } catch (e) { /* ignore */ }
      resolve(null);
    });
  });
}

function fetchOriginRetry(pathname) {
  return fetchOrigin(pathname).then(function (first) {
    if (first && first.buf) return first;
    if (first && first.notFound) return null;
    return new Promise(function (resolve) {
      setTimeout(function () { resolve(fetchOrigin(pathname)); }, 400);
    }).then(function (second) {
      return second && second.buf ? second : null;
    });
  });
}

function store(sha, pathname, got) {
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const bin = binPathOf(sha);
    const tmp = bin + '.tmp';
    fs.writeFileSync(tmp, got.buf);
    fs.renameSync(tmp, bin);
    const meta = {
      url: 'https://' + HOST + pathname,
      pathname: pathname,
      type: got.type || guessType(pathname),
      len: got.buf.length,
      build: pathname.replace(/^\//, '').split('/')[0] || '',
      lm: got.lm || '',
      at: Date.now()
    };
    fs.writeFileSync(metaPathOf(sha), JSON.stringify(meta), 'utf8');
    totalBytes += got.buf.length;
    maybeEvict();
  } catch (e) {
    try { fs.unlinkSync(binPathOf(sha) + '.tmp'); } catch (e2) { /* ignore */ }
    log('warn', '写缓存失败 ' + pathname + ': ' + e.message);
  }
}

// 超量按访问时间淘汰；同时清掉太久没访问的
function maybeEvict() {
  if (totalBytes <= MAX_TOTAL) return;
  let files;
  try {
    files = fs.readdirSync(cacheDir).filter(function (f) { return f.endsWith('.bin'); });
  } catch (e) {
    return;
  }
  const list = [];
  for (const f of files) {
    try {
      const st = fs.statSync(path.join(cacheDir, f));
      list.push({ file: f, size: st.size, mtime: st.mtimeMs });
    } catch (e) { /* ignore */ }
  }
  list.sort(function (a, b) { return a.mtime - b.mtime; });

  const target = MAX_TOTAL * EVICT_TARGET;
  let removed = 0;
  for (const it of list) {
    if (totalBytes <= target) break;
    try {
      fs.unlinkSync(path.join(cacheDir, it.file));
      const meta = it.file.replace(/\.bin$/, '.json');
      try { fs.unlinkSync(path.join(cacheDir, meta)); } catch (e) { /* ignore */ }
      totalBytes -= it.size;
      removed += it.size;
    } catch (e) { /* ignore */ }
  }
  if (removed) log('info', '缓存超限，已清理 ' + formatSize(removed));
}

// 启动时算总量 + 清过期（90 天未被访问）
function scanCache() {
  totalBytes = 0;
  let files = [];
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    files = fs.readdirSync(cacheDir).filter(function (f) { return f.endsWith('.bin'); });
  } catch (e) {
    log('warn', '缓存目录不可用 ' + cacheDir + ': ' + e.message);
    return 0;
  }

  const now = Date.now();
  let expired = 0;
  for (const f of files) {
    const p = path.join(cacheDir, f);
    let st;
    try { st = fs.statSync(p); } catch (e) { continue; }
    if (now - st.mtimeMs > KEEP_MS) {
      try {
        fs.unlinkSync(p);
        try { fs.unlinkSync(path.join(cacheDir, f.replace(/\.bin$/, '.json'))); } catch (e) { /* ignore */ }
        expired += st.size;
        continue;
      } catch (e) { /* 删不掉就继续算进总量 */ }
    }
    totalBytes += st.size;
  }
  log('info', '缓存目录 ' + cacheDir + '：' + files.length + ' 个文件 / ' + formatSize(totalBytes) +
    (expired ? '，清理过期 ' + formatSize(expired) : ''));
  return totalBytes;
}

// 支持 Range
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
  if (responseClosed(res)) return;
  res.writeHead(status, headers);
  res.end(body);
}

function serveBuffer(req, res, buf, type) {
  if (responseClosed(res)) return;
  const size = buf.length;
  const range = parseRange(req.headers.range, size);
  const headers = {
    'Content-Type': type || 'application/octet-stream',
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
    res.writeHead(206, headers);
    res.end(req.method === 'HEAD' ? undefined : buf.subarray(range.start, range.end + 1));
    return;
  }
  headers['Content-Length'] = size;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : buf);
}

function patchedBuffer(pathname, original) {
  try {
    const patched = swfPatch.resolve(pathname, original);
    if (!patched || !patched.buf) return null;
    stats.patched++;
    return patched.buf;
  } catch (e) {
    return null;
  }
}

function responseClosed(res) {
  return res.destroyed || res.writableEnded || res.finished;
}

// false = 尚未响应，可以兜底；true = 已响应或客户端断开，不得再写。
function serveBin(req, res, bin, meta) {
  return new Promise(function (resolve) {
    fs.open(bin, 'r', function (error, fd) {
      if (error) return resolve(false);
      const close = function (handled, reply) {
        fs.close(fd, function () {
          if (reply && !responseClosed(res)) {
            try { reply(); } catch (e) { res.destroy(); }
          }
          resolve(handled);
        });
      };
      if (responseClosed(res)) return close(true);
      // 与后续流共用已打开的 fd，避免 stat 与实际 open 之间文件消失。
      fs.fstat(fd, function (error, st) {
        if (error || !st.isFile()) return close(false);
        if (responseClosed(res)) return close(true);
        const size = st.size;
        const range = parseRange(req.headers.range, size);
        const headers = {
          'Content-Type': meta.type || 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          // 不写进各账号分区，否则同一资源会被复制 N 份
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*'
        };
        if (range === 'invalid') {
          headers['Content-Range'] = 'bytes */' + size;
          return close(true, function () { send(res, 416, headers); });
        }
        headers['Content-Length'] = range ? range.end - range.start + 1 : size;
        if (range) headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + size;
        if (req.method === 'HEAD') {
          return close(true, function () { send(res, range ? 206 : 200, headers); });
        }

        let stream;
        try {
          const options = { fd: fd, autoClose: true, emitClose: true };
          if (range) { options.start = range.start; options.end = range.end; }
          stream = fs.createReadStream(bin, options);
        } catch (e) { return close(false); }
        const disconnect = function () { stream.destroy(); };
        const fail = function () {
          stream.destroy();
          if (!res.destroyed) res.destroy();
        };
        stream.on('error', fail);
        res.on('close', disconnect);
        res.on('error', fail);
        stream.once('close', function () {
          res.removeListener('close', disconnect);
          res.removeListener('error', fail);
          resolve(true);
        });
        try {
          if (responseClosed(res)) return disconnect();
          res.writeHead(range ? 206 : 200, headers);
          stream.pipe(res);
        } catch (e) { fail(); }
      });
    });
  });
}

// 所有实时请求与预取共用同一种结果，Map 内不保存调用方的 boolean。
function downloadAsset(sha, pathname) {
  let pending = inflight.get(sha);
  if (!pending) {
    pending = fetchOriginRetry(pathname).then(function (got) {
      if (!got || !got.buf) return null;
      store(sha, pathname, got);
      stats.missBytes += got.buf.length;
      memPut(sha, got.buf);
      return got;
    }).catch(function () { return null; }).finally(function () {
      inflight.delete(sha);
    });
    inflight.set(sha, pending);
  }
  return pending;
}

async function serveAsset(req, res, pathname) {
  if (responseClosed(res)) return;
  if (onAssetFn) {
    try { onAssetFn(pathname); } catch (e) { /* ignore */ }
  }
  const sha = shaOf(pathname);
  const bin = binPathOf(sha);

  // 1) 内存热缓存（只存原站原件，补丁每次按开关重新应用）
  const cached = memGet(sha);
  if (cached) {
    stats.hit++;
    stats.memHit++;
    stats.hitBytes += cached.length;
    touch(sha);
    const patched = patchedBuffer(pathname, cached);
    if (patched) {
      serveBuffer(req, res, patched, 'application/x-shockwave-flash');
      noteHit();
      return;
    }
    const meta = readMeta(sha, pathname);
    serveBuffer(req, res, cached, meta.type || guessType(pathname));
    noteHit();
    return;
  }

  // 2) 磁盘命中
  if (fs.existsSync(bin)) {
    const meta = readMeta(sha, pathname);
    let size = meta.len;
    try { size = fs.statSync(bin).size; } catch (e) { /* ignore */ }
    stats.hit++;
    stats.hitBytes += size;
    touch(sha);

    let original = null;
    if (size > 0 && size <= MEM_MAX_ENTRY) {
      try {
        original = fs.readFileSync(bin);
        memPut(sha, original);
      } catch (e) { original = null; }
    }
    if (original) {
      const patched = patchedBuffer(pathname, original);
      if (patched) {
        serveBuffer(req, res, patched, 'application/x-shockwave-flash');
        noteHit();
        return;
      }
    }
    if (await serveBin(req, res, bin, meta)) {
      noteHit();
      return;
    }
    if (responseClosed(res)) return;
    if (original) {
      serveBuffer(req, res, original, meta.type || guessType(pathname));
      noteHit();
      return;
    }
  }

  // 3) 未命中：拉原站（失败重试一次）
  stats.miss++;
  try {
    const got = await downloadAsset(sha, pathname);
    if (responseClosed(res)) return;
    if (got && got.buf) {
      const type = got.type || guessType(pathname);
      const patched = patchedBuffer(pathname, got.buf);
      if (patched) {
        serveBuffer(req, res, patched, 'application/x-shockwave-flash');
        return;
      }
      if (await serveBin(req, res, bin, { type: type, len: got.buf.length })) return;
      serveBuffer(req, res, got.buf, type);
      return;
    }
    // 拉不到就回原站
    stats.fail++;
    send(res, 302, {
      Location: 'https://' + HOST + pathname,
      'Cache-Control': 'no-store'
    });
  } catch (e) {
    if (responseClosed(res) || res.headersSent) return;
    stats.fail++;
    try {
      send(res, 302, { Location: 'https://' + HOST + pathname, 'Cache-Control': 'no-store' });
    } catch (e) { /* ignore */ }
  }
}

let lastNote = 0;
function noteHit() {
  const n = stats.hit + stats.miss;
  if (n - lastNote < 50) return;
  lastNote = n;
  log('info', '命中 ' + stats.hit + ' / 请求 ' + n + '，本地已提供 ' + formatSize(stats.hitBytes));
}

const CROSSDOMAIN =
  '<?xml version="1.0"?>\n' +
  '<!DOCTYPE cross-domain-policy SYSTEM "http://www.adobe.com/xml/dtds/cross-domain-policy.dtd">\n' +
  '<cross-domain-policy><allow-access-from domain="*" /></cross-domain-policy>\n';

function handleRequest(req, res) {
  try {
    const u = new URL(req.url, 'http://127.0.0.1');

    if (u.pathname === '/crossdomain.xml') {
      send(res, 200, {
        'Content-Type': 'text/x-cross-domain-policy',
        'Content-Length': Buffer.byteLength(CROSSDOMAIN),
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      }, CROSSDOMAIN);
      return;
    }

    if (u.pathname.indexOf('/r/') === 0) {
      let pathname;
      try {
        pathname = decodeURIComponent(u.pathname.slice(3));
      } catch (e) {
        send(res, 400, { 'Cache-Control': 'no-store' }, 'bad path');
        return;
      }
      // 二次校验：只允许 matchAsset 认可的路径，避免被当成任意代理
      if (!matchAsset('https://' + HOST + pathname)) {
        send(res, 404, { 'Cache-Control': 'no-store' }, 'not allowed');
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        send(res, 405, { 'Cache-Control': 'no-store' }, 'method not allowed');
        return;
      }
      serveAsset(req, res, pathname).catch(function () {
        if (!responseClosed(res) && !res.headersSent) {
          send(res, 302, { Location: 'https://' + HOST + pathname, 'Cache-Control': 'no-store' });
        }
      });
      return;
    }

    send(res, 404, { 'Cache-Control': 'no-store' }, 'not found');
  } catch (e) {
    try { send(res, 500, { 'Cache-Control': 'no-store' }, 'error'); } catch (e2) { /* ignore */ }
  }
}

function init(opts) {
  logFn = opts && opts.log ? opts.log : null;
  onLogFn = opts && opts.onLog ? opts.onLog : null;
  onAssetFn = opts && typeof opts.onAsset === 'function' ? opts.onAsset : null;
  onPatchLogFn = opts && typeof opts.onPatchLog === 'function' ? opts.onPatchLog : null;
  cacheDir = opts && opts.cacheDir ? opts.cacheDir : '';
  enabled = !(opts && opts.enabled === false);
  const patch = opts && opts.patch;
  if (patch) {
    patchEnabled = {
      entry: patch.entry !== false,
      core: patch.core !== false,
      battle: patch.battle !== false
    };
    const patchLog = function (message, level) {
      log(level === 'warn' ? 'warn' : 'info', message);
      if (typeof onPatchLogFn === 'function') {
        try { onPatchLogFn(message, level); } catch (e) { /* ignore */ }
      }
    };
    try {
      swfPatch.init({ dir: patch.dir, enabled: patchEnabled, log: patchLog });
    } catch (e) {
      log('warn', 'SWF 补丁初始化失败：' + e.message);
    }
  }
}

function setPatchEnabled(next) {
  if (!next || typeof next !== 'object') return;
  for (const kind of ['entry', 'core', 'battle']) {
    if (typeof next[kind] === 'boolean') patchEnabled[kind] = next[kind];
  }
  try { swfPatch.setEnabled(patchEnabled); } catch (e) { /* ignore */ }
  memClear();
  log('info', 'SWF 补丁状态：entry=' + (patchEnabled.entry ? 'on' : 'off') +
    ' core=' + (patchEnabled.core ? 'on' : 'off') +
    ' battle=' + (patchEnabled.battle ? 'on' : 'off'));
}

// 按补丁 id 停用（用户级开关）；传 undefined 时恢复清单默认值。
function setPatchDisabled(ids) {
  try { swfPatch.setDisabled(ids); } catch (e) { /* ignore */ }
  memClear();
}

function listPatches() {
  try { return swfPatch.getPatches(); } catch (e) { return []; }
}

function prefetch(pathname) {
  if (!enabled || !started) return Promise.resolve(false);
  if (!matchAsset('https://' + HOST + pathname)) return Promise.resolve(false);
  if (isCached(pathname)) return Promise.resolve(true);
  const sha = shaOf(pathname);
  return downloadAsset(sha, pathname).then(function (got) { return !!(got && got.buf); });
}

function isCached(pathname) {
  try { return fs.existsSync(binPathOf(shaOf(pathname))); } catch (e) { return false; }
}

function start() {
  if (started) return Promise.resolve(serverUrl);
  if (!cacheDir) return Promise.resolve('');

  scanCache();

  return new Promise(function (resolve) {
    server = http.createServer(handleRequest);
    server.on('error', function (e) {
      log('error', '本地资源服务启动失败: ' + e.message);
      server = null;
      resolve('');
    });
    server.listen(0, '127.0.0.1', function () {
      serverUrl = 'http://127.0.0.1:' + server.address().port;
      started = true;
      log('info', '本地资源服务已启动 ' + serverUrl);
      resolve(serverUrl);
    });
  });
}

function attach(session) {
  if (!started || !server || !session || !session.webRequest) return;
  if (attachedSessions.has(session)) return;
  attachedSessions.add(session);

  try {
    session.webRequest.onBeforeRequest(
      { urls: ['https://' + HOST + '/*'] },
      function (details, callback) {
        if (!enabled || details.method !== 'GET') return callback({});
        requestsSeen++;
        let redirect = '';
        try {
          redirect = videoCache.resolve(details.url);
          if (!redirect) {
            const hit = matchAsset(details.url);
            if (hit) redirect = serverUrl + '/r/' + encodeURIComponent(hit.pathname);
          }
        } catch (e) {
          log('warn', '重定向判定失败: ' + e.message);
        }
        callback(redirect ? { redirectURL: redirect } : {});
      }
    );
    log('info', '已挂载资源缓存重定向');
  } catch (e) {
    log('error', '挂载资源缓存失败: ' + e.message);
  }
}

function setEnabled(on) {
  enabled = !!on;
  try {
    swfPatch.setEnabled(enabled ? patchEnabled : { entry: false, core: false, battle: false });
  } catch (e) { /* ignore */ }
  log('info', '资源本地缓存已' + (enabled ? '开启' : '关闭'));
}

function stop() {
  if (!server) return;
  try { server.close(); } catch (e) { /* ignore */ }
  server = null;
  serverUrl = '';
  started = false;
  memClear();
  try { agent.destroy(); } catch (e) { /* ignore */ }
}

function getStats() {
  return {
    enabled: enabled,
    started: started,
    cacheDir: cacheDir,
    totalBytes: totalBytes,
    requestsSeen: requestsSeen,
    hit: stats.hit,
    memHit: stats.memHit,
    memBytes: memBytes,
    memEntries: mem.size,
    miss: stats.miss,
    hitBytes: stats.hitBytes,
    missBytes: stats.missBytes,
    fail: stats.fail,
    patched: stats.patched
  };
}

module.exports = {
  init,
  start,
  attach,
  stop,
  setEnabled,
  setPatchEnabled,
  setPatchDisabled,
  listPatches,
  prefetch,
  isCached,
  getStats,
  matchAsset,
  // 测试用
  _shaOf: shaOf,
  _parseRange: parseRange
};
