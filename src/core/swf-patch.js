'use strict';

// 游戏 SWF 补丁：整文件替换，基座 SHA 校验不通过时返回 null（调用方回退官方资源）。
// 当前产品不启用任何替换，清单为空；此处仅保留通用能力，避免未来重复实现校验逻辑。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');


const MAX_SWF = 4 * 1024 * 1024;

const KINDS = ['entry', 'core', 'battle'];
const KIND_NAMES = { entry: '入口补丁', core: '核心补丁', battle: '战斗补丁' };

let patchDir = '';
let manifest = null;
let patches = [];
let logFn = null;
const enabled = { entry: true, core: true, battle: true };
const disabled = new Set();
const patchedCache = new Map();
const warned = new Set();

function log(message, level) {
  if (typeof logFn !== 'function') return;
  try { logFn(message, level || 'info'); } catch (e) { /* ignore */ }
}

function warnOnce(key, message) {
  if (warned.has(key)) return;
  warned.add(key);
  log(message, 'warn');
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

// 兼容 v2（{version, patches:[...]}）与旧格式（{entry:{...}, core:{...}, battle:{...}}）。
function normalizePatches(raw) {
  const list = [];
  if (raw && Array.isArray(raw.patches)) {
    for (let i = 0; i < raw.patches.length; i++) {
      const item = raw.patches[i];
      if (!item || !item.pattern) continue;
      const kind = KINDS.includes(item.kind) ? item.kind : 'core';
      list.push({
        id: String(item.id || kind + '-' + i),
        kind: kind,
        name: item.name || KIND_NAMES[kind],
        pattern: String(item.pattern),
        sha256: item.sha256,
        file: item.file,
        defaultEnabled: item.defaultEnabled !== false,
        note: item.note || ''
      });
    }
    return list;
  }
  if (raw && typeof raw === 'object') {
    for (const kind of KINDS) {
      const item = raw[kind];
      if (!item || !item.pattern) continue;
      list.push({
        id: String(item.id || kind),
        kind: kind,
        name: item.name || KIND_NAMES[kind],
        pattern: String(item.pattern),
        sha256: item.sha256,
        file: item.file,
        defaultEnabled: item.defaultEnabled !== false,
        note: item.note || ''
      });
    }
  }
  return list;
}

function defaultDisabledIds() {
  const ids = new Set();
  for (const patch of patches) {
    if (patch.defaultEnabled === false) ids.add(patch.id);
  }
  return ids;
}

// 未传参数时按清单的 defaultEnabled 初始化。
function setDisabled(ids) {
  disabled.clear();
  if (Array.isArray(ids)) {
    for (const id of ids) {
      if (id !== null && id !== undefined) disabled.add(String(id));
    }
    return;
  }
  for (const id of defaultDisabledIds()) disabled.add(id);
}

function loadPatches(dir) {
  patchDir = dir || '';
  manifest = null;
  patches = [];
  disabled.clear();
  if (!patchDir) return false;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(patchDir, 'patches.json'), 'utf8'));
  } catch (e) {
    log('补丁清单读取失败，已停用：' + e.message, 'warn');
    return false;
  }
  manifest = raw;
  patches = normalizePatches(raw);
  for (const patch of patches) {
    try { patch.re = new RegExp(patch.pattern); } catch (e) { patch.re = null; }
  }
  setDisabled();
  return patches.length > 0;
}

function init(opts) {
  logFn = opts && opts.log ? opts.log : null;
  const ok = loadPatches(opts && opts.dir);
  if (opts && opts.enabled) setEnabled(opts.enabled);
  if (opts && Array.isArray(opts.disabled)) setDisabled(opts.disabled);
  return ok;
}

function setEnabled(next) {
  if (!next || typeof next !== 'object') return;
  for (const kind of KINDS) {
    if (typeof next[kind] === 'boolean') enabled[kind] = next[kind];
  }
}

function matchPatch(pathname) {
  for (const patch of patches) {
    if (patch.re && patch.re.test(pathname)) return patch;
  }
  return null;
}

function isActive(patch) {
  if (!patch || !patch.re) return false;
  if (enabled[patch.kind] === false) return false;
  return !disabled.has(patch.id);
}

function kindFor(pathname) {
  const patch = matchPatch(pathname);
  return patch ? patch.kind : '';
}

function fileReady(patch) {
  if (!patchDir) return false;
  const file = patch.file;
  if (!file) return false;
  try { return fs.statSync(path.join(patchDir, file)).isFile(); } catch (e) { return false; }
}

function getPatches() {
  return patches.map(function (patch) {
    return {
      id: patch.id,
      kind: patch.kind,
      name: patch.name,
      note: patch.note,
      file: patch.file || '',
      defaultEnabled: patch.defaultEnabled,
      missing: !fileReady(patch),
      enabled: isActive(patch)
    };
  });
}



function loadWholeFile(file) {
  try {
    const full = path.join(patchDir, file);
    const st = fs.statSync(full);
    if (!st.isFile() || st.size < 16 || st.size > MAX_SWF * 4) return null;
    return fs.readFileSync(full);
  } catch (e) {
    warnOnce('file:' + file, '补丁文件不可用：' + file + '（' + e.message + '）');
    return null;
  }
}

function patchWhole(patch, buf) {
  if (!patch || !patch.file) return null;
  const sha = sha256(buf);
  if (String(patch.sha256 || '').toUpperCase() !== sha) {
    warnOnce(patch.id + ':' + sha, patch.name + ' 版本不匹配，已保留官方资源');
    return null;
  }
  const key = patch.kind + ':' + patch.id + ':' + sha;
  if (patchedCache.has(key)) return patchedCache.get(key);
  const file = loadWholeFile(patch.file);
  if (!file) return null;
  patchedCache.set(key, file);
  log(patch.name + ' 已应用');
  return file;
}

// 返回 { buf, kind, id }；不适合/不需要补丁时返回 null。
function resolve(pathname, buf) {
  if (!patches.length || !Buffer.isBuffer(buf)) return null;
  const patch = matchPatch(pathname);
  if (!patch || !isActive(patch)) return null;
  const patched = patchWhole(patch, buf);
  return patched ? { buf: patched, kind: patch.kind, id: patch.id } : null;
}


function reset() {
  patchedCache.clear();
  warned.clear();
}

module.exports = {
  init,
  loadPatches,
  setEnabled,
  setDisabled,
  getPatches,
  kindFor,
  matchPatch,
  resolve,
  sha256,
  reset,
  _enabled: enabled
};
