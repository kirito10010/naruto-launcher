'use strict';

// 清理与维护：只读扫描 + 按项删除，不做后台定时任务。
// 账号分区（已保存账号的 qq-<uin>）永远锁定，不允许通过本模块删除。
const fs = require('fs');
const path = require('path');
const aoyiStore = require('./aoyi-store');
const { types } = require('util');

const CAPTURE_RE = /^(netlog|http)-.*\.(json|jsonl)$/i;
const LOG_RE = /\.log$/i;
const UPDATE_RE = /\.(exe|zip|7z|blockmap)$/i;
const ELECTRON_DIRS = ['Cache', 'Dictionaries', 'blob_storage', 'Session Storage', 'Service Worker', 'shared_proto_db'];

function toSet(value) {
  const set = new Set();
  if (Array.isArray(value) || types.isSet(value)) {
    for (const item of value) {
      const qq = String(item || '').replace(/\D/g, '');
      if (/^\d{5,12}$/.test(qq)) set.add(qq);
    }
  }
  return set;
}

// 仅受信主进程/内部调用方提供保护信息；缺失、异常、Promise 都不授权删分区。
function readProtection(opts) {
  const closed = { trusted: false, saved: new Set() };
  try {
    if (opts && opts.getProtection !== undefined && typeof opts.getProtection !== 'function') return closed;
    const p = opts && typeof opts.getProtection === 'function' ? opts.getProtection() : opts && opts.protection;
    if (types.isPromise(p)) {
      p.catch(function () {}); // 异步回调不受支持；既不授权，也不留下未处理拒绝。
      return closed;
    }
    if (!p || p.trusted !== true || (typeof p.then === 'function') ||
        !(Array.isArray(p.savedQqs) || types.isSet(p.savedQqs))) return closed;
    return { trusted: true, saved: toSet(p.savedQqs) };
  } catch (e) { return closed; }
}

function partitionOwnerQq(name) {
  const m = /(?:^|[^0-9])(\d{5,12})(?:[^0-9]|$)/.exec(String(name || ''));
  return m ? m[1] : '';
}

function statSafe(target) {
  try { return fs.lstatSync(target); } catch (e) { return null; }
}

// 递归统计目录大小；不跟随符号链接，单目录异常不阻塞整体扫描。
function dirSize(dir) {
  let bytes = 0;
  let count = 0;
  const walk = (current) => {
    let names;
    try { names = fs.readdirSync(current); } catch (e) { return; }
    for (const name of names) {
      const full = path.join(current, name);
      const st = statSafe(full);
      if (!st) continue;
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) { bytes += st.size; count++; }
    }
  };
  walk(dir);
  return { bytes, count };
}

function fileSize(file) {
  const st = statSafe(file);
  return st && st.isFile() ? st.size : 0;
}

function forceRemove(target) {
  const st = statSafe(target);
  if (!st) return true;
  try {
    if (st.isDirectory()) {
      let names = [];
      try { names = fs.readdirSync(target); } catch (e) { return false; }
      let ok = true;
      for (const name of names) {
        if (!forceRemove(path.join(target, name))) ok = false;
      }
      try { fs.rmdirSync(target); } catch (e) { ok = false; }
      return ok;
    }
    try { fs.chmodSync(target, 0x1b6); } catch (e) { /* ignore */ }
    fs.unlinkSync(target);
    return true;
  } catch (e) {
    return false;
  }
}

function clearFile(file) {
  try { fs.unlinkSync(file); return true; } catch (e) { /* 可能被日志句柄占用 */ }
  try { fs.truncateSync(file, 0); return true; } catch (e) { return false; }
}

function listFiles(dir, re) {
  const out = [];
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return out; }
  for (const name of names) {
    if (re && !re.test(name)) continue;
    const full = path.join(dir, name);
    const st = statSafe(full);
    if (st && st.isFile()) out.push({ path: full, name, size: st.size, mtime: st.mtimeMs });
  }
  return out;
}

function listDirs(dir, re) {
  const out = [];
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return out; }
  for (const name of names) {
    if (re && !re.test(name)) continue;
    const full = path.join(dir, name);
    const st = statSafe(full);
    if (st && st.isDirectory() && !st.isSymbolicLink()) out.push({ path: full, name, mtime: st.mtimeMs });
  }
  return out;
}

function expiredLocalStorageEntries(userData, retainDays) {
  const dir = path.join(userData, 'Local Storage');
  const cutoff = Date.now() - retainDays * 24 * 60 * 60 * 1000;
  const out = [];
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return out; }
  for (const name of names) {
    const full = path.join(dir, name);
    const st = statSafe(full);
    if (!st) continue;
    if (st.mtimeMs >= cutoff) continue;
    const size = st.isDirectory() ? dirSize(full) : { bytes: st.size, count: 1 };
    out.push({ path: full, name, bytes: size.bytes, count: size.count });
  }
  return out;
}

function makeItem(id, label, desc, bytes, count, extra) {
  return Object.assign({
    id: id,
    label: label,
    desc: desc,
    bytes: bytes,
    count: count,
    locked: false,
    confirm: false
  }, extra || {});
}

async function scan(opts) {
  const userData = opts && opts.userData ? opts.userData : '';
  if (!userData) return [];
  const items = [];

  // 抓包缓存
  const captures = listFiles(path.join(userData, 'captures'), CAPTURE_RE);
  items.push(makeItem('captures', '抓包缓存',
    'netlog / http jsonl，抓包产生的原始记录',
    captures.reduce((s, f) => s + f.size, 0), captures.length));

  // 日志
  const logs = listFiles(userData, LOG_RE);
  items.push(makeItem('logs', '运行日志',
    'launcher.log 与导出错误日志',
    logs.reduce((s, f) => s + f.size, 0), logs.length));

  // Electron 缓存（不包含 GPUCache / Code Cache）
  let eBytes = 0;
  let eCount = 0;
  for (const name of ELECTRON_DIRS) {
    const dir = path.join(userData, name);
    const st = statSafe(dir);
    if (!st || !st.isDirectory()) continue;
    const size = dirSize(dir);
    eBytes += size.bytes;
    eCount += size.count;
  }
  const lsExpired = expiredLocalStorageEntries(userData, 30);
  eBytes += lsExpired.reduce((s, f) => s + f.bytes, 0);
  eCount += lsExpired.reduce((s, f) => s + f.count, 0);
  items.push(makeItem('electron-cache', 'Electron 缓存',
    'Cache / Session Storage / 过期 Local Storage（保留 GPU/Code Cache）。' +
    '启动器运行中会立刻重新产生几 MB，属正常现象',
    eBytes, eCount, { confirm: true }));

  // 资源 / 配置缓存
  const resSize = dirSize(path.join(userData, 'res-cache'));
  items.push(makeItem('res-cache', '游戏资源缓存',
    'res-cache：删除后重新进入游戏会自动下载',
    resSize.bytes, resSize.count));

  const cfgSize = dirSize(path.join(userData, 'cfg-cache'));
  items.push(makeItem('cfg-cache', '配置表缓存',
    'cfg-cache：导出时解压的配置表，删除后下次重新下载',
    cfgSize.bytes, cfgSize.count));

  // 奥义视频备份（不动当前 videos 与 manifest.json）
  const aoyiRoot = path.join(userData, 'aoyi');
  const aoyiBackups = aoyiStore.scanBackups(aoyiRoot);
  items.push(makeItem('aoyi-backups', '奥义视频备份',
    aoyiBackups.locked ? aoyiBackups.error : '仅清理已提交事务残留（当前视频不受影响）',
    aoyiBackups.bytes, aoyiBackups.count, { locked: aoyiBackups.locked }));

  // 更新临时文件
  let uBytes = 0;
  let uCount = 0;
  const pendingFiles = listFiles(path.join(userData, 'pending'), UPDATE_RE);
  for (const f of pendingFiles) { uBytes += f.size; uCount++; }
  const rootUpdate = listFiles(userData, /\.(exe|blockmap)$/i);
  for (const f of rootUpdate) { uBytes += f.size; uCount++; }
  items.push(makeItem('update-temp', '更新临时文件',
    'pending 安装包与残留 exe/blockmap',
    uBytes, uCount));

  // 会话分区：逐项列出，已保存账号的分区锁定
  const partitions = listDirs(path.join(userData, 'Partitions'));
  for (const entry of partitions) {
    const owner = partitionOwnerQq(entry.name);
    const protection = readProtection(opts);
    const locked = !protection.trusted || !!(owner && protection.saved.has(owner));
    const size = dirSize(entry.path);
    items.push(makeItem('partition:' + entry.name,
      '会话分区 ' + entry.name,
      !protection.trusted ? '账号集合不可信，分区保留' :
        locked ? '账号登录态，保留' : '未使用的会话分区（默认不勾选）',
      size.bytes, size.count,
      { locked: locked, confirm: !locked }));
  }

  // 会话分区里的纯缓存：不动 Cookie / Local Storage，登录态安全，含已保存账号的分区
  let pcBytes = 0;
  let pcCount = 0;
  for (const entry of partitions) {
    for (const name of ['Cache', 'GPUCache', 'Code Cache']) {
      const st = statSafe(path.join(entry.path, name));
      if (!st || !st.isDirectory()) continue;
      const size = dirSize(path.join(entry.path, name));
      pcBytes += size.bytes;
      pcCount += size.count;
    }
  }
  items.push(makeItem('partition-cache', '会话分区缓存',
    '各分区内的 Cache / GPUCache / Code Cache（不动 Cookie 与 Local Storage，登录态安全；默认不勾选）',
    pcBytes, pcCount, { confirm: true }));

  return items;
}

// 自动清理档位：只处理「可再生成的缓存」。
// 硬规则（用户明确要求）：
//   · 登录凭证（Partitions/Cookies、Local Storage、accounts.dat）**永不自动清理**；
//   · 配置与游戏设置（config.json、Preferences、Local Storage）**永不自动清理**；
//   · 游戏资源缓存给足 2GB，不够用才淘汰最旧的。
const TRIM_PROFILES = {
  standard: {
    captureKeep: 1, captureDays: 3, captureMaxMB: 500,
    resMaxMB: 2048, cfgMaxMB: 512,
    partitionCache: false
  },
  aggressive: {
    captureKeep: 1, captureDays: 1, captureMaxMB: 200,
    resMaxMB: 1024, cfgMaxMB: 256,
    partitionCache: false
  }
};

const MB = 1024 * 1024;

// 递归收集文件（按 mtime 升序 = 最旧在前），用于按体积淘汰
function collectFiles(dir, acc) {
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return acc; }
  for (const name of names) {
    const full = path.join(dir, name);
    const st = statSafe(full);
    if (!st || st.isSymbolicLink()) continue;
    if (st.isDirectory()) collectFiles(full, acc);
    else if (st.isFile()) acc.push({ path: full, size: st.size, mtime: st.mtimeMs });
  }
  return acc;
}

// 把目录压到上限以内：从最旧的文件开始删
function capDir(dir, maxBytes) {
  const st = statSafe(dir);
  if (!st || !st.isDirectory()) return { bytes: 0, count: 0 };
  const files = collectFiles(dir, []).sort((a, b) => a.mtime - b.mtime);
  let total = files.reduce((s, f) => s + f.size, 0);
  let bytes = 0;
  let count = 0;
  for (const f of files) {
    if (total <= maxBytes) break;
    if (forceRemove(f.path)) {
      total -= f.size;
      bytes += f.size;
      count++;
    }
  }
  return { bytes: bytes, count: count };
}

// 会话分区里的纯缓存（不动 Cookies / Local Storage，登录态安全）
function clearPartitionCaches(userData) {
  const root = path.join(userData, 'Partitions');
  let bytes = 0;
  let count = 0;
  for (const entry of listDirs(root)) {
    for (const name of ['Cache', 'GPUCache', 'Code Cache']) {
      const target = path.join(entry.path, name);
      const st = statSafe(target);
      if (!st || !st.isDirectory()) continue;
      const size = dirSize(target);
      if (forceRemove(target)) { bytes += size.bytes; count += size.count; }
    }
  }
  return { bytes: bytes, count: count };
}

// 一次抓包会话会产生 netlog-*.json 和 http-*.jsonl 两个文件（新版本共用同一个时间戳）。
// 自动清理必须按「会话」成对保留；按文件数保留会只删掉 jsonl，导致导出取不到资源版本目录。
const CAPTURE_PAIR_WINDOW_MS = 10 * 60 * 1000;
function captureFileTime(name, fallback) {
  const m = /^(?:netlog|http)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.(?:json|jsonl)$/i.exec(name);
  if (m) {
    const iso = m[1].replace(/^(\d{4}-\d{2}-\d{2}T)(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, '$1$2:$3:$4.$5Z');
    const t = Date.parse(iso);
    if (!isNaN(t)) return t;
  }
  return fallback || 0;
}

function groupCaptureSessions(files) {
  const items = files.map((f) => Object.assign({}, f, {
    kind: /^netlog-/i.test(f.name) ? 'netlog' : 'http',
    stamp: captureFileTime(f.name, f.mtime)
  }));
  const nets = items.filter((x) => x.kind === 'netlog');
  const https = items.filter((x) => x.kind === 'http');
  const pairs = [];
  for (const n of nets) {
    for (const h of https) {
      const diff = Math.abs(n.stamp - h.stamp);
      if (diff <= CAPTURE_PAIR_WINDOW_MS) pairs.push({ n: n, h: h, diff: diff });
    }
  }
  pairs.sort((a, b) => a.diff - b.diff);
  const usedN = new Set();
  const usedH = new Set();
  const sessions = [];
  for (const p of pairs) {
    if (usedN.has(p.n) || usedH.has(p.h)) continue;
    usedN.add(p.n);
    usedH.add(p.h);
    sessions.push({
      files: [p.n, p.h],
      mtime: Math.max(p.n.mtime, p.h.mtime),
      size: p.n.size + p.h.size
    });
  }
  for (const x of items) {
    if (x.kind === 'netlog' && !usedN.has(x)) {
      sessions.push({ files: [x], mtime: x.mtime, size: x.size });
    } else if (x.kind === 'http' && !usedH.has(x)) {
      sessions.push({ files: [x], mtime: x.mtime, size: x.size });
    }
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  return sessions;
}

// 启动 / 退出时的自动裁剪。profile = 'standard' | 'aggressive'，也可直接传配置对象（测试用）
async function trim(userData, profile) {
  const cfg = (profile && typeof profile === 'object') ? profile : TRIM_PROFILES[profile];
  if (!userData || !cfg) return { bytes: 0, items: {} };
  const items = {};
  let bytes = 0;

  // ① 抓包：按会话保留最新 N 份（netlog + http jsonl 一起保留/删除）+ 天数 + 总量上限
  try {
    const files = listFiles(path.join(userData, 'captures'), CAPTURE_RE);
    const sessions = groupCaptureSessions(files);
    const cutoff = Date.now() - cfg.captureDays * 24 * 60 * 60 * 1000;
    let kept = 0;
    let keptBytes = 0;
    let freedBytes = 0;
    let freedCount = 0;
    for (const s of sessions) {
      const overCount = kept >= cfg.captureKeep;
      const overAge = s.mtime < cutoff;
      const overSize = keptBytes > cfg.captureMaxMB * MB;
      if (overCount || overAge || overSize) {
        for (const f of s.files) {
          if (forceRemove(f.path)) { freedBytes += f.size; freedCount++; }
        }
        continue;
      }
      kept++;
      keptBytes += s.size;
    }
    items.captures = { bytes: freedBytes, count: freedCount };
    bytes += freedBytes;
  } catch (e) { /* ignore */ }

  // ② 资源 / 配置缓存：按体积上限 LRU
  try {
    const r = capDir(path.join(userData, 'res-cache'), cfg.resMaxMB * MB);
    items['res-cache'] = r;
    bytes += r.bytes;
    const c = capDir(path.join(userData, 'cfg-cache'), cfg.cfgMaxMB * MB);
    items['cfg-cache'] = c;
    bytes += c.bytes;
  } catch (e) { /* ignore */ }

  // ③ 会话分区内的纯缓存：**默认不做**（用户要求凭证绝对不能被自动清理）。
  //    只有手动「清理与维护」里勾选「会话分区缓存」才会清，而且只删 Cache 类，不动 Cookie / Local Storage。
  if (cfg.partitionCache) {
    try {
      const p = clearPartitionCaches(userData);
      items['partition-cache'] = p;
      bytes += p.bytes;
    } catch (e) { /* ignore */ }
  }

  return { bytes: bytes, items: items };
}

function runOne(id, userData, opts) {
  if (id.indexOf('partition:') === 0) {
    const name = id.slice('partition:'.length);
    if (!name || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name.indexOf('..') >= 0) {
      return { id: id, ok: false, error: '非法分区名' };
    }
    const owner = partitionOwnerQq(name);
    const protection = readProtection(opts);
    if (!protection.trusted || (owner && protection.saved.has(owner))) {
      return { id: id, ok: false, locked: true,
        error: protection.trusted ? '账号登录态，保留' : '账号集合不可信，分区保留' };
    }
    const target = path.join(userData, 'Partitions', name);
    if (!fs.existsSync(target)) return { id: id, ok: false, error: '目录不存在' };
    const before = dirSize(target);
    const latest = readProtection(opts);
    if (!latest.trusted || (owner && latest.saved.has(owner))) {
      return { id: id, ok: false, locked: true,
        error: latest.trusted ? '账号登录态，保留' : '账号集合不可信，分区保留' };
    }
    const ok = forceRemove(target);
    return { id: id, ok: ok, bytes: before.bytes, count: before.count, error: ok ? '' : '删除失败（可能正在使用）' };
  }

  if (id === 'captures') {
    const files = listFiles(path.join(userData, 'captures'), CAPTURE_RE);
    let bytes = 0;
    let removed = 0;
    for (const f of files) {
      if (forceRemove(f.path)) { bytes += f.size; removed++; }
    }
    return { id: id, ok: removed === files.length, bytes: bytes, count: removed, error: removed === files.length ? '' : '部分文件被占用' };
  }

  if (id === 'logs') {
    const files = listFiles(userData, LOG_RE);
    let bytes = 0;
    let removed = 0;
    for (const f of files) {
      if (clearFile(f.path)) { bytes += f.size; removed++; }
    }
    return { id: id, ok: removed === files.length, bytes: bytes, count: removed, error: removed === files.length ? '' : '部分日志被占用' };
  }

  if (id === 'electron-cache') {
    let bytes = 0;
    let count = 0;
    let ok = true;
    for (const name of ELECTRON_DIRS) {
      const dir = path.join(userData, name);
      const st = statSafe(dir);
      if (!st || !st.isDirectory()) continue;
      const size = dirSize(dir);
      if (forceRemove(dir)) { bytes += size.bytes; count += size.count; } else { ok = false; }
    }
    const expired = expiredLocalStorageEntries(userData, 30);
    for (const entry of expired) {
      if (forceRemove(entry.path)) { bytes += entry.bytes; count += entry.count; } else { ok = false; }
    }
    return { id: id, ok: ok, bytes: bytes, count: count, error: ok ? '' : '部分缓存被占用' };
  }

  if (id === 'res-cache' || id === 'cfg-cache') {
    const dir = path.join(userData, id === 'res-cache' ? 'res-cache' : 'cfg-cache');
    if (!fs.existsSync(dir)) return { id: id, ok: true, bytes: 0, count: 0 };
    const before = dirSize(dir);
    const ok = forceRemove(dir);
    return { id: id, ok: ok, bytes: before.bytes, count: before.count, error: ok ? '' : '删除失败（可能正在使用）' };
  }

  if (id === 'partition-cache') {
    const r = clearPartitionCaches(userData);
    return { id: id, ok: true, bytes: r.bytes, count: r.count };
  }


  if (id === 'aoyi-backups') {
    return aoyiStore.cleanupBackups(path.join(userData, 'aoyi')).then(result => Object.assign({ id }, result));
  }

  if (id === 'update-temp') {
    const files = listFiles(path.join(userData, 'pending'), UPDATE_RE)
      .concat(listFiles(userData, /\.(exe|blockmap)$/i));
    let bytes = 0;
    let removed = 0;
    for (const f of files) {
      if (forceRemove(f.path)) { bytes += f.size; removed++; }
    }
    return { id: id, ok: removed === files.length, bytes: bytes, count: removed, error: removed === files.length ? '' : '部分文件被占用' };
  }

  return { id: id, ok: false, error: '未知清理项' };
}

async function run(ids, opts) {
  const userData = opts && opts.userData ? opts.userData : '';
  const list = Array.isArray(ids) ? ids : [];
  const results = [];
  for (const raw of list) {
    const id = String(raw || '');
    if (!id) continue;
    try {
      results.push(await runOne(id, userData, opts));
    } catch (e) {
      results.push({ id: id, ok: false, error: e.message });
    }
  }
  return results;
}

module.exports = { scan, run, trim, partitionOwnerQq, TRIM_PROFILES };
