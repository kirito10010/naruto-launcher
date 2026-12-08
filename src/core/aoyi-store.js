// 奥义视频外部库：导入 / 删除 / 迁移
//
// 目录：<root>/videos、<root>/manifest.json
// 导入始终完整替换旧库，不做合并。
const fs = require('fs');
const path = require('path');
const zipReader = require('./zip-reader');
const crypto = require('crypto');

const MANIFEST_VERSION = 1;

let ROOT = '';
let VIDEO_DIR = '';
let MANIFEST_FILE = '';
let JOURNAL_FILE = '';
let recovery = 'pending';
let recoveryError = '';
let activeTransaction = null;
let logFn = null;
let busy = false;
let builtin = { hyolToAsset: {}, assets: [] };
let assetSet = new Set();

function log(message, level) {
  try {
    if (typeof logFn === 'function') logFn(message, level || 'INFO');
  } catch (e) { /* ignore */ }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function removePath(p) {
  try {
    fs.rmdirSync(p, { recursive: true });
  } catch (e) {
    if (e && e.code !== 'ENOENT') throw e;
  }
}

async function removeWithRetry(p) {
  let last;
  for (let i = 0; i < 3; i++) {
    try { removePath(p); return; } catch (e) { last = e; await sleep(300); }
  }
  throw last;
}

async function renameWithRetry(from, to) {
  let last;
  for (let i = 0; i < 3; i++) {
    try { fs.renameSync(from, to); return; } catch (e) { last = e; await sleep(300); }
  }
  throw last;
}

function atomicWrite(file, text) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp';
  checkPath(file);
  checkPath(tmp);
  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) { /* preserve original error */ } }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* recovery detects residue */ }
    throw e;
  }
}

// 固定路径 + 精确事务目录名，不接受日志提供的任意绝对/相对路径。
function checkPath(file, directory) {
  const relative = path.relative(ROOT, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('事务路径越界: ' + file);
  const parts = relative ? relative.split(path.sep) : [];
  let current = ROOT;
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) current = path.join(current, parts[i]);
    let st;
    try { st = fs.lstatSync(current); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (st.isSymbolicLink() || ((i < parts.length - 1 || directory) && !st.isDirectory())) {
      throw new Error('事务目录/路径不安全: ' + current);
    }
  }
}

function readManifestText() {
  checkPath(MANIFEST_FILE);
  try { return fs.readFileSync(MANIFEST_FILE, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function validateTransaction(txn) {
  if (!txn || txn.version !== 1 || typeof txn.id !== 'string' || !/^\d{1,16}-[a-f0-9]{16}$/.test(txn.id) ||
      !['import', 'delete'].includes(txn.type) ||
      !['prepared', 'moving', 'installing', 'committing', 'committed', 'cleanup',
        'rolling-back', 'restoring', 'restored'].includes(txn.stage) ||
      typeof txn.hadVideos !== 'boolean' || !(txn.oldManifest === null || typeof txn.oldManifest === 'string') ||
      txn.backup !== 'videos.' + (txn.type === 'import' ? 'old-' : 'deleted-') + txn.id ||
      txn.temp !== (txn.type === 'import' ? '.import-' + txn.id : '') ||
      (txn.type === 'delete' && txn.stage === 'installing')) {
    throw new Error('事务日志格式/目录不合法，需人工处理');
  }
  checkPath(ROOT, true);
  checkPath(VIDEO_DIR, true);
  checkPath(MANIFEST_FILE);
  checkPath(JOURNAL_FILE);
  checkPath(path.join(ROOT, txn.backup), true);
  if (!txn.hadVideos && fs.existsSync(path.join(ROOT, txn.backup))) {
    throw new Error('不应存在的恢复备份: ' + txn.backup);
  }
  if (txn.temp) {
    checkPath(path.join(ROOT, txn.temp), true);
    checkPath(path.join(ROOT, txn.temp, 'videos'), true);
  }
  return txn;
}

function writeStage(txn, stage) {
  const next = Object.assign({}, txn, { stage });
  validateTransaction(next);
  const text = JSON.stringify(next);
  if (Buffer.byteLength(text, 'utf8') > 8 * 1024 * 1024) throw new Error('事务日志过大');
  atomicWrite(JOURNAL_FILE, text);
  txn.stage = stage; // 写成功才改变内存阶段。
  activeTransaction = txn;
}

function getOperationState() {
  return { busy, recovery, error: recoveryError, transactionId: activeTransaction ? activeTransaction.id : '' };
}

function backupSize(dir) {
  let bytes = 0;
  function walk(current) {
    checkPath(current);
    const st = fs.lstatSync(current);
    if (st.isSymbolicLink()) throw new Error('备份含不安全链接: ' + current);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(current)) walk(path.join(current, name));
    } else if (st.isFile()) bytes += st.size;
    else throw new Error('备份含不安全文件: ' + current);
  }
  walk(dir);
  return bytes;
}

function inspectBackups(expectedRoot, ownsLock) {
  const state = getOperationState();
  const report = { locked: true, bytes: 0, count: 0, error: '', transaction: null };
  try {
    if (!ROOT || !expectedRoot || path.resolve(expectedRoot) !== ROOT) throw new Error('视频库未初始化或维护根目录不匹配');
    if (state.busy && !ownsLock) throw new Error('视频库正在导入、删除、恢复或清理');
    checkPath(ROOT, true);
    checkPath(JOURNAL_FILE);
    checkPath(JOURNAL_FILE + '.tmp');
    let txn = null;
    if (fs.existsSync(JOURNAL_FILE)) {
      if (fs.statSync(JOURNAL_FILE).size > 8 * 1024 * 1024) throw new Error('事务日志过大');
      txn = validateTransaction(JSON.parse(fs.readFileSync(JOURNAL_FILE, 'utf8')));
      if (!isCommitted(txn)) throw new Error('事务未提交或未恢复，备份保留');
      if (txn.type === 'import' && !fs.existsSync(VIDEO_DIR)) throw new Error('已提交视频目录缺失');
      if (txn.type === 'delete' && fs.existsSync(VIDEO_DIR)) throw new Error('已提交删除但视频目录重新出现');
    } else {
      if (state.recovery !== 'ready') throw new Error('视频库恢复未完成: ' + state.error);
      if (fs.existsSync(JOURNAL_FILE + '.tmp')) throw new Error('不明事务临时日志，备份保留');
    }
    const allowed = txn ? [txn.backup, txn.temp] : [];
    const residues = fs.readdirSync(ROOT).filter(name => /^(videos\.(old|deleted)-|\.import-|\.migrate-)/.test(name));
    for (const name of residues) {
      if (!allowed.includes(name)) throw new Error('不明或未恢复备份，禁止清理: ' + name);
      const dir = path.join(ROOT, name);
      checkPath(dir, true);
      report.bytes += backupSize(dir);
      report.count++;
    }
    report.transaction = txn;
    report.locked = false;
  } catch (e) { report.error = e.message; }
  return report;
}

function scanBackups(expectedRoot) {
  const report = inspectBackups(expectedRoot, false);
  // 日志只在 store 内部流转；UI 的扫描结果不构成清理授权。
  return { locked: report.locked, bytes: report.bytes, count: report.count, error: report.error };
}

async function cleanupBackups(expectedRoot) {
  const before = scanBackups(expectedRoot);
  if (before.locked) return { ok: false, locked: true, bytes: 0, count: 0, error: before.error };
  busy = true; // 同步取得与 import/delete/recover 共用的锁，覆盖所有重试 await。
  try {
    const current = inspectBackups(expectedRoot, true); // 执行前重新读取目录、日志和提交证据。
    if (current.locked) return { ok: false, locked: true, bytes: 0, count: 0, error: current.error };
    if (current.transaction) {
      await cleanTransaction(current.transaction, true);
      recovery = 'ready';
      recoveryError = '';
    }
    return { ok: true, locked: false, bytes: current.bytes, count: current.count, error: '' };
  } catch (e) {
    recovery = 'pending';
    recoveryError = e.message;
    log('维护视频备份清理失败，事务记录保留: ' + e.message, 'WARN');
    return { ok: false, locked: false, bytes: 0, count: 0, error: e.message };
  } finally { busy = false; }
}

function assertReady() {
  if (busy) throw new Error('正在导入、删除或恢复，请稍候');
  if (recovery !== 'ready' || fs.existsSync(JOURNAL_FILE) || fs.existsSync(JOURNAL_FILE + '.tmp')) {
    throw new Error('视频库恢复未完成，禁止变更: ' + recoveryError);
  }
}

function beginTransaction(type) {
  const id = Date.now() + '-' + crypto.randomBytes(8).toString('hex');
  const txn = {
    version: 1, id, type, stage: 'prepared', hadVideos: fs.existsSync(VIDEO_DIR),
    oldManifest: readManifestText(), backup: 'videos.' + (type === 'import' ? 'old-' : 'deleted-') + id,
    temp: type === 'import' ? '.import-' + id : ''
  };
  validateTransaction(txn);
  if (fs.existsSync(path.join(ROOT, txn.backup)) || (txn.temp && fs.existsSync(path.join(ROOT, txn.temp)))) {
    throw new Error('事务目录已存在，未覆盖');
  }
  writeStage(txn, 'prepared');
  return txn;
}

function isCommitted(txn) {
  if (['rolling-back', 'restoring', 'restored'].includes(txn.stage)) return false;
  const text = readManifestText();
  if (txn.type === 'delete') {
    if (text !== null && text !== txn.oldManifest) throw new Error('删除事务清单发生未知变更');
    return ['committing', 'committed', 'cleanup'].includes(txn.stage) && text === null;
  }
  if (text === null || text === txn.oldManifest) return false;
  let manifest;
  try { manifest = JSON.parse(text); } catch (_) { throw new Error('事务清单损坏，不能判断提交'); }
  if (manifest.transactionId === txn.id) return true;
  throw new Error('事务清单 ID 不匹配，禁止猜测恢复');
}

async function cleanTransaction(txn, committed) {
  validateTransaction(txn);
  if (committed) {
    writeStage(txn, 'cleanup'); // 此阶段之后只能继续清理，不能回滚部分删除的备份。
    if (txn.type === 'import' && !fs.existsSync(VIDEO_DIR)) throw new Error('已提交视频目录缺失');
    if (txn.type === 'delete' && fs.existsSync(VIDEO_DIR)) throw new Error('已提交删除但视频目录重新出现');
    if (fs.existsSync(path.join(ROOT, txn.backup))) await removeWithRetry(path.join(ROOT, txn.backup));
  }
  if (txn.temp && fs.existsSync(path.join(ROOT, txn.temp))) await removeWithRetry(path.join(ROOT, txn.temp));
  for (const file of [MANIFEST_FILE + '.tmp', JOURNAL_FILE + '.tmp']) {
    checkPath(file);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  fs.unlinkSync(JOURNAL_FILE);
  activeTransaction = null;
}

async function rollbackTransaction(txn) {
  validateTransaction(txn);
  const backup = path.join(ROOT, txn.backup);
  const staged = txn.temp ? path.join(ROOT, txn.temp, 'videos') : '';
  const hasBackup = fs.existsSync(backup), hasVideos = fs.existsSync(VIDEO_DIR);
  const stage = txn.stage;
  // 缺备份只能是旧目录尚未移走或已明确进入恢复重命名；其余状态不猜。
  if (txn.hadVideos && !hasBackup && (!hasVideos ||
      !['prepared', 'moving', 'restoring', 'restored'].includes(stage))) {
    throw new Error('恢复备份缺失，无法安全回滚: ' + backup);
  }
  if (!txn.hadVideos && hasBackup) throw new Error('不应存在的恢复备份: ' + backup);
  if (hasVideos && (hasBackup || !txn.hadVideos)) {
    if (txn.type !== 'import' || fs.existsSync(staged) ||
        !['installing', 'committing', 'rolling-back'].includes(stage)) {
      throw new Error('目标视频目录已存在，未覆盖: ' + VIDEO_DIR);
    }
    writeStage(txn, 'rolling-back');
    await removeWithRetry(VIDEO_DIR);
  }
  if (hasBackup) {
    writeStage(txn, 'restoring'); // crash after rename is replayable: backup absent + videos present.
    await renameWithRetry(backup, VIDEO_DIR);
  }
  const current = readManifestText();
  if (current !== txn.oldManifest) {
    if (txn.oldManifest === null) {
      if (current !== null) fs.unlinkSync(MANIFEST_FILE);
    } else atomicWrite(MANIFEST_FILE, txn.oldManifest);
  }
  writeStage(txn, 'restored');
  await cleanTransaction(txn, false);
}

async function recover() {
  if (busy) throw new Error('正在导入、删除或恢复，请稍候');
  busy = true;
  recovery = 'recovering';
  recoveryError = '';
  try {
    checkPath(ROOT, true);
    checkPath(JOURNAL_FILE);
    let txn = null;
    if (fs.existsSync(JOURNAL_FILE)) {
      if (fs.statSync(JOURNAL_FILE).size > 8 * 1024 * 1024) throw new Error('事务日志过大');
      try { txn = validateTransaction(JSON.parse(fs.readFileSync(JOURNAL_FILE, 'utf8'))); }
      catch (e) { throw new Error('事务日志读取失败: ' + e.message); }
      activeTransaction = txn;
    }
    const allowed = txn ? [txn.backup, txn.temp] : [];
    const unknown = fs.readdirSync(ROOT).filter(function (name) {
      return /^(videos\.(old|deleted)-|\.import-|\.migrate-)/.test(name) && !allowed.includes(name);
    });
    if (unknown.length || (!txn && fs.existsSync(JOURNAL_FILE + '.tmp'))) {
      throw new Error('不明事务残留，需人工处理: ' + unknown.join(', '));
    }
    if (txn) {
      const committed = isCommitted(txn);
      if (!committed && ['committed', 'cleanup'].includes(txn.stage)) throw new Error('已提交事务证据不一致');
      if (committed) await cleanTransaction(txn, true);
      else await rollbackTransaction(txn);
    }
    checkPath(VIDEO_DIR, true);
    checkPath(MANIFEST_FILE);
    recovery = 'ready';
    activeTransaction = null;
    return { ok: true };
  } catch (e) {
    recovery = 'failed';
    recoveryError = e.message;
    throw new Error('视频库恢复失败: ' + e.message);
  } finally { busy = false; }
}

async function handleTransactionError(txn, error, warnings) {
  if (!txn) {
    if (fs.existsSync(JOURNAL_FILE) || fs.existsSync(JOURNAL_FILE + '.tmp')) {
      recovery = 'failed';
      recoveryError = error.message;
    }
    throw error;
  }
  try {
    if (isCommitted(txn)) {
      validateTransaction(txn);
      if (txn.type === 'import' && !fs.existsSync(VIDEO_DIR)) throw new Error('已提交视频目录缺失');
      if (txn.type === 'delete' && fs.existsSync(VIDEO_DIR)) throw new Error('已提交删除但视频目录重新出现');
      // 清单已原子提交，但阶段记录/清理失败：已完成的变更仍返回成功。
      const warning = '视频库已提交，但事务备份清理失败，请恢复后再变更: ' +
        path.join(ROOT, txn.backup) + ': ' + error.message;
      warnings.push(warning);
      log(warning, 'WARN');
      const status = getStatus();
      recovery = 'pending';
      recoveryError = warning;
      return status;
    }
    await rollbackTransaction(txn);
  } catch (rollbackError) {
    recovery = 'failed';
    recoveryError = rollbackError.message;
    throw new Error(error.message + '；回滚失败: ' + rollbackError.message +
      '；恢复记录/备份已保留（请勿删除）: ' + JOURNAL_FILE + ' / ' + path.join(ROOT, txn.backup));
  }
  throw error;
}

function sanitizeName(name) {
  let s = path.basename(String(name || '').replace(/\\/g, '/'));
  s = s.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '');
  if (!s) return '';
  if (!/\.flv$/i.test(s)) s += '.flv';
  return s;
}

function normalizeTargets(value) {
  const arr = Array.isArray(value) ? value : [value];
  const out = [];
  arr.forEach(function (v) {
    const s = sanitizeName(v);
    if (s && out.indexOf(s) < 0) out.push(s);
  });
  return out;
}

function readMappingFile(file) {
  const map = new Map();
  if (!file) return map;
  let data;
  try {
    data = JSON.parse(String(fs.readFileSync(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (e) {
    log('mapping.json 解析失败: ' + e.message, 'WARN');
    return map;
  }
  const obj = data && data.map && typeof data.map === 'object' ? data.map : data;
  if (!obj || typeof obj !== 'object') return map;
  Object.keys(obj).forEach(function (key) {
    const targets = normalizeTargets(obj[key]);
    if (!targets.length) return;
    const base = path.basename(String(key).replace(/\\/g, '/'));
    map.set(base.toLowerCase(), targets);
    map.set(base.replace(/\.flv$/i, '').toLowerCase(), targets);
  });
  return map;
}

function lookupExplicit(map, names) {
  for (let i = 0; i < names.length; i++) {
    const n = names[i];
    if (!n) continue;
    const hit = map.get(n.toLowerCase()) || map.get(n.replace(/\.flv$/i, '').toLowerCase());
    if (hit) return hit;
  }
  return null;
}

function lookupBuiltin(names) {
  for (let i = 0; i < names.length; i++) {
    const n = names[i];
    if (!n) continue;
    if (Object.prototype.hasOwnProperty.call(builtin.hyolToAsset, n)) return builtin.hyolToAsset[n];
    const noExt = n.replace(/\.flv$/i, '');
    if (Object.prototype.hasOwnProperty.call(builtin.hyolToAsset, noExt)) return builtin.hyolToAsset[noExt];
  }
  return null;
}

function buildPlan(files, explicit) {
  const served = new Map();
  const unmapped = [];
  const warnings = [];

  function put(servedName, localName) {
    const key = servedName.toLowerCase();
    const old = served.get(key);
    if (old && old.local !== localName) {
      warnings.push('资源名重复: ' + servedName + ' -> ' + old.local + ' / ' + localName);
    }
    served.set(key, { served: servedName, local: localName });
  }

  files.forEach(function (f) {
    const base = f.name;
    const orig = path.basename(String(f.original || f.name).replace(/\\/g, '/'));
    const names = [base, orig];
    let targets = lookupExplicit(explicit, names);
    let mapped = !!targets;

    if (!targets) {
      targets = lookupBuiltin(names);
      mapped = !!targets;
    }

    if (!targets) {
      const m = /^\d{3}_(.+?)__/.exec(base) || /^\d{3}_(.+?)__/.exec(orig);
      if (m) {
        targets = [m[1]];
        mapped = true;
      }
    }

    if (!targets && (assetSet.has(base.toLowerCase()) || assetSet.has(orig.toLowerCase()))) {
      targets = [base];
      mapped = true;
    }

    if (!targets) {
      targets = [base];
      mapped = false;
    }

    const normalized = normalizeTargets(targets);
    if (!normalized.length) {
      targets = [base];
      mapped = false;
    } else {
      targets = normalized;
    }

    targets.forEach(function (t) { put(t, base); });
    if (!mapped) unmapped.push(base);
  });

  const videos = {};
  served.forEach(function (v) { videos[v.served] = v.local; });
  return { videos: videos, unmappedFiles: unmapped, warnings: warnings };
}

function manifestSummary(manifest) {
  const videos = manifest && manifest.videos && typeof manifest.videos === 'object' ? manifest.videos : {};
  const seen = new Set();
  const list = [];
  let bytes = 0;
  Object.keys(videos).forEach(function (servedName) {
    const local = path.basename(String(videos[servedName] || ''));
    if (!local) return;
    const file = path.join(VIDEO_DIR, local);
    let st;
    try { st = fs.statSync(file); } catch (e) { return; }
    if (!st.isFile()) return;
    list.push({ served: servedName, local: local, bytes: st.size });
    if (!seen.has(local.toLowerCase())) {
      seen.add(local.toLowerCase());
      bytes += st.size;
    }
  });
  list.sort(function (a, b) { return a.served.localeCompare(b.served); });
  return { videos: list, count: seen.size, bytes: bytes };
}

function getStatus() {
  if (recovery !== 'ready') {
    return { ok: false, error: '视频库恢复未完成: ' + recoveryError, operation: getOperationState(), count: 0, bytes: 0 };
  }
  let manifest = null;
  try {
    const raw = String(fs.readFileSync(MANIFEST_FILE, 'utf8')).replace(/^\uFEFF/, '');
    manifest = JSON.parse(raw);
  } catch (e) { /* 未导入或损坏 */ }

  if (manifest && manifest.videos && typeof manifest.videos === 'object') {
    const sum = manifestSummary(manifest);
    return {
      ok: true,
      root: ROOT,
      videoDir: VIDEO_DIR,
      manifestFile: MANIFEST_FILE,
      source: manifest.source || '',
      importedAt: manifest.importedAt || '',
      count: sum.count,
      bytes: sum.bytes,
      mapped: Number(manifest.mapped) || 0,
      unmapped: Number(manifest.unmapped) || 0,
      videos: sum.videos,
      unmappedFiles: Array.isArray(manifest.unmappedFiles) ? manifest.unmappedFiles : []
    };
  }

  // manifest 缺失/损坏：按文件名回退
  const list = [];
  let bytes = 0;
  try {
    fs.readdirSync(VIDEO_DIR).forEach(function (name) {
      if (!/\.flv$/i.test(name)) return;
      const file = path.join(VIDEO_DIR, name);
      let st;
      try { st = fs.statSync(file); } catch (e) { return; }
      if (!st.isFile()) return;
      list.push({ served: name, local: name, bytes: st.size });
      bytes += st.size;
    });
  } catch (e) { /* 目录不存在 */ }
  list.sort(function (a, b) { return a.served.localeCompare(b.served); });
  return {
    ok: true,
    root: ROOT,
    videoDir: VIDEO_DIR,
    manifestFile: MANIFEST_FILE,
    source: list.length ? '未登记（按文件名）' : '',
    importedAt: '',
    count: list.length,
    bytes: bytes,
    mapped: 0,
    unmapped: list.length,
    videos: list,
    unmappedFiles: list.map(function (v) { return v.local; })
  };
}

async function ensureMigrated(legacyDir) {
  assertReady();
  ensureDir(ROOT);

  let existing = [];
  try { existing = fs.readdirSync(VIDEO_DIR).filter(function (n) { return /\.flv$/i.test(n); }); } catch (e) { /* ignore */ }
  if (existing.length) return { migrated: false, count: existing.length };

  if (!legacyDir) return { migrated: false, count: 0 };
  let legacy = [];
  try { legacy = fs.readdirSync(legacyDir).filter(function (n) { return /\.flv$/i.test(n); }); } catch (e) { /* ignore */ }
  if (!legacy.length) return { migrated: false, count: 0 };

  const tmp = path.join(ROOT, '.migrate-' + Date.now());
  const tmpVideos = path.join(tmp, 'videos');
  try {
    ensureDir(tmpVideos);
    const used = new Set();
    const videos = {};
    let bytes = 0;
    legacy.forEach(function (name) {
      const src = path.join(legacyDir, name);
      let st;
      try { st = fs.statSync(src); } catch (e) { return; }
      if (!st.isFile()) return;
      let local = name;
      const ext = path.extname(name);
      const stem = name.slice(0, name.length - ext.length);
      let i = 2;
      while (used.has(local.toLowerCase())) { local = stem + ' (' + i + ')' + ext; i++; }
      used.add(local.toLowerCase());
      fs.copyFileSync(src, path.join(tmpVideos, local));
      videos[local] = local;
      bytes += st.size;
    });

    const count = Object.keys(videos).length;
    if (!count) { removePath(tmp); return { migrated: false, count: 0 }; }

    if (fs.existsSync(VIDEO_DIR)) await removeWithRetry(VIDEO_DIR);
    await renameWithRetry(tmpVideos, VIDEO_DIR);
    atomicWrite(MANIFEST_FILE, JSON.stringify({
      version: MANIFEST_VERSION,
      source: '内置迁移',
      importedAt: new Date().toISOString(),
      count: count,
      bytes: bytes,
      mapped: count,
      unmapped: 0,
      videos: videos,
      unmappedFiles: []
    }, null, 2));
    removePath(tmp);
    log('已迁移旧内置视频 ' + count + ' 个');
    return { migrated: true, count: count, bytes: bytes };
  } catch (e) {
    try { removePath(tmp); } catch (e2) { /* ignore */ }
    log('旧视频迁移失败: ' + e.message, 'WARN');
    return { migrated: false, error: e.message };
  }
}

async function importZip(zipPath) {
  assertReady();
  if (!zipPath || !fs.existsSync(zipPath)) throw new Error('ZIP 文件不存在');
  busy = true;

  let txn;
  let result;
  const warnings = [];
  try {
    ensureDir(ROOT);
    txn = beginTransaction('import');
    const tmpRoot = path.join(ROOT, txn.temp);
    const tmpFiles = path.join(tmpRoot, 'files');
    const tmpVideos = path.join(tmpRoot, 'videos');
    ensureDir(tmpFiles);

    const zr = await zipReader.extract(zipPath, tmpFiles, {
      onProgress: function (n, total, name) {
        log('解压 ' + n + '/' + total + ': ' + name);
      }
    });
    if (!zr.files.length) throw new Error('ZIP 内没有找到 .flv 视频');

    const explicit = readMappingFile(zr.mappingFile);
    const plan = buildPlan(zr.files, explicit);

    if (zr.mappingFile) {
      try { fs.unlinkSync(zr.mappingFile); } catch (e) { /* ignore */ }
    }
    await renameWithRetry(tmpFiles, tmpVideos);

    let bytes = 0;
    zr.files.forEach(function (f) { bytes += f.size; });
    const manifest = {
      version: MANIFEST_VERSION,
      transactionId: txn.id,
      source: path.basename(zipPath),
      importedAt: new Date().toISOString(),
      count: zr.files.length,
      bytes: bytes,
      mapped: zr.files.length - plan.unmappedFiles.length,
      unmapped: plan.unmappedFiles.length,
      videos: plan.videos,
      unmappedFiles: plan.unmappedFiles
    };

    warnings.push.apply(warnings, zr.warnings.concat(plan.warnings));
    writeStage(txn, 'moving');
    if (txn.hadVideos) await renameWithRetry(VIDEO_DIR, path.join(ROOT, txn.backup));
    writeStage(txn, 'installing');
    await renameWithRetry(tmpVideos, VIDEO_DIR);
    writeStage(txn, 'committing');
    atomicWrite(MANIFEST_FILE, JSON.stringify(manifest, null, 2));
    result = getStatus();
    writeStage(txn, 'committed');
    await cleanTransaction(txn, true);
    log('导入完成，来源=' + manifest.source + '，文件=' + manifest.count + '，映射=' + manifest.mapped + '，未映射=' + manifest.unmapped);
  } catch (e) {
    result = await handleTransactionError(txn, e, warnings);
  } finally {
    busy = false;
  }
  return Object.assign({}, result, { ok: true, warnings });
}

async function deleteAll() {
  assertReady();
  busy = true;
  let txn;
  let result;
  const warnings = [];

  try {
    ensureDir(ROOT);
    txn = beginTransaction('delete');
    writeStage(txn, 'moving');
    if (txn.hadVideos) await renameWithRetry(VIDEO_DIR, path.join(ROOT, txn.backup));
    writeStage(txn, 'committing');
    if (fs.existsSync(MANIFEST_FILE)) {
      fs.unlinkSync(MANIFEST_FILE);
    }
    result = getStatus();
    writeStage(txn, 'committed');
    await cleanTransaction(txn, true);
    log('已删除全部导入视频');
  } catch (e) {
    try { result = await handleTransactionError(txn, e, warnings); }
    catch (failure) { throw new Error('删除失败，请先关闭游戏窗口后重试: ' + failure.message); }
  } finally {
    busy = false;
  }
  return Object.assign({}, result, { ok: true, warnings });
}

function init(opts) {
  if (busy) throw new Error('正在导入、删除或恢复，不能重新初始化');
  opts = opts || {};
  if (!opts.rootDir) throw new Error('aoyi-store.init 需要 rootDir');
  ROOT = path.resolve(opts.rootDir);
  VIDEO_DIR = path.join(ROOT, 'videos');
  MANIFEST_FILE = path.join(ROOT, 'manifest.json');
  JOURNAL_FILE = path.join(ROOT, 'transaction.json');
  recovery = 'pending';
  recoveryError = '';
  activeTransaction = null;
  busy = false;
  logFn = opts.log || null;
  builtin = opts.mapping || { hyolToAsset: {}, assets: [] };
  assetSet = new Set((builtin.assets || []).map(function (s) { return String(s).toLowerCase(); }));
  ensureDir(ROOT);
}

module.exports = {
  init,
  recover,
  getOperationState,
  scanBackups,
  cleanupBackups,
  getStatus,
  ensureMigrated,
  importZip,
  deleteAll,
  // 测试用
  _buildPlan: buildPlan,
  _readMappingFile: readMappingFile,
  _sanitizeName: sanitizeName
};
