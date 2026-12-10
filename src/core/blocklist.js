// blocklist.js —— 管理后台封禁列表：拉取、缓存、命中判断
//
// 服务端不可达时保持旧缓存；没有缓存则放行（fail-open）。
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const DEFAULT_URL = process.env.HYOL_ONLINE_URL || 'http://49.235.142.253:10001';
const REFRESH_EVERY = 5 * 60 * 1000;
const REQUEST_TIMEOUT = 3000;

let log = () => {};
let cacheFile = '';
let entries = new Map();
let version = '';
let timer = null;
let inflight = null;

function normalizeUin(raw) {
  const s = String(raw == null ? '' : raw).replace(/^o0*/i, '').replace(/\D/g, '');
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? String(n) : '';
}

function isActive(entry, now) {
  return entry && entry.enabled !== false && (!entry.expiresAt || Number(entry.expiresAt) > now);
}

function applyEntries(list) {
  const now = Date.now();
  const next = new Map();
  for (const raw of (Array.isArray(list) ? list : [])) {
    if (!raw || typeof raw !== 'object') continue;
    const uin = normalizeUin(raw.uin);
    if (!uin) continue;
    const entry = {
      uin: uin,
      reason: String(raw.reason || '').slice(0, 200),
      expiresAt: Number(raw.expiresAt) || 0,
      enabled: raw.enabled !== false,
      purgeCredential: raw.purgeCredential === true
    };
    if (isActive(entry, now)) next.set(uin, entry);
  }
  entries = next;
}

function readCache() {
  if (!cacheFile) return;
  try {
    const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    applyEntries(data && data.entries);
    version = String(data && data.version || '');
  } catch (e) { /* 没有缓存或损坏：保持空列表 */ }
}

function writeCache() {
  if (!cacheFile) return;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const payload = JSON.stringify({
      version: version,
      updatedAt: Date.now(),
      entries: getEntries()
    });
    const tmp = cacheFile + '.tmp';
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, cacheFile);
  } catch (e) { /* 缓存写失败不影响判断 */ }
}

function requestJson(url) {
  return new Promise((resolve) => {
    let parsed;
    try { parsed = new URL(url); } catch (e) { resolve(null); return; }
    const lib = parsed.protocol === 'https:' ? https : http;
    let req;
    try {
      req = lib.request({
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers: { 'Cache-Control': 'no-store' }
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          raw += c;
          if (raw.length > 1024 * 1024) { try { req.destroy(); } catch (e) {} }
        });
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(null);
          try { resolve(JSON.parse(raw)); } catch (e) { resolve(null); }
        });
        res.on('error', () => resolve(null));
      });
      req.on('error', () => resolve(null));
      req.setTimeout(REQUEST_TIMEOUT, () => {
        try { req.destroy(); } catch (e) { /* ignore */ }
        resolve(null);
      });
      req.end();
    } catch (e) {
      resolve(null);
    }
  });
}

async function doRefresh() {
  const data = await requestJson(DEFAULT_URL.replace(/\/+$/, '') + '/api/blocklist');
  if (!data || !data.ok || !Array.isArray(data.entries)) {
    log('[blocklist] 拉取失败，继续使用本地缓存');
    return false;
  }
  version = String(data.version || '');
  applyEntries(data.entries);
  writeCache();
  log('[blocklist] 已更新：' + entries.size + ' 个生效条目');
  return true;
}

function refresh() {
  if (inflight) return inflight;
  inflight = doRefresh().then((result) => {
    inflight = null;
    return result;
  }, (error) => {
    inflight = null;
    throw error;
  });
  return inflight;
}

function init(opts) {
  log = (opts && opts.log) || (() => {});
  cacheFile = (opts && opts.cacheFile) || '';
  readCache();
}

function start() {
  refresh();
  if (timer) clearInterval(timer);
  timer = setInterval(refresh, REFRESH_EVERY);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

function isBlocked(uin) {
  const key = normalizeUin(uin);
  if (!key) return null;
  const entry = entries.get(key);
  if (!entry) return null;
  if (!isActive(entry, Date.now())) {
    entries.delete(key);
    return null;
  }
  return {
    blocked: true,
    uin: key,
    reason: entry.reason || '',
    expiresAt: entry.expiresAt || 0,
    purgeCredential: entry.purgeCredential === true
  };
}

function getEntries() {
  const now = Date.now();
  return Array.from(entries.values())
    .filter((entry) => isActive(entry, now))
    .map((entry) => ({
      uin: entry.uin,
      reason: entry.reason,
      expiresAt: entry.expiresAt,
      purgeCredential: entry.purgeCredential === true
    }));
}

function getVersion() {
  return version;
}

module.exports = { init, start, stop, refresh, isBlocked, getEntries, getVersion, normalizeUin, readCache };
