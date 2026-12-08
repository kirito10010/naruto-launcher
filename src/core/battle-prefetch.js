'use strict';

// 战斗资源预热：记录本机实际请求过的战斗资源，下次进入游戏后提前拉进本地缓存。
// 只做 HTTP 预下载，不解析/执行 SWF，失败不影响游戏。
const fs = require('fs');
const path = require('path');

const MAX_LIST = 120;
const MAX_WARM = 30;
const CONCURRENCY = 4;

let file = '';
let logFn = null;
let list = [];
let saveTimer = null;
let warming = null;
let stopped = false;

function log(message, level) {
  if (typeof logFn !== 'function') return;
  try { logFn(message, level || 'info'); } catch (e) { /* ignore */ }
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(raw)) return;
    const seen = new Set();
    list = [];
    for (const item of raw) {
      if (typeof item !== 'string' || item.length > 512) continue;
      if (!item.startsWith('/') || seen.has(item)) continue;
      seen.add(item);
      list.push(item);
    }
    list = list.slice(-MAX_LIST);
  } catch (e) { /* first run */ }
}

function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(function () {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(list), 'utf8');
      fs.renameSync(tmp, file);
    } catch (e) { /* ignore */ }
  }, 1500);
  if (saveTimer.unref) saveTimer.unref();
}

function init(opts) {
  file = opts && opts.file ? opts.file : '';
  logFn = opts && opts.log ? opts.log : null;
  stopped = false;
  if (!file) return false;
  load();
  return true;
}

function battlePath(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname !== 'res.huoying.qq.com') return '';
    if (!/^\/NarutoBeta[^/]+\/(?:flash|assets)\/battle\//.test(u.pathname)) return '';
    if (/\/assets\/battle\/video\//.test(u.pathname)) return '';
    return u.pathname;
  } catch (e) {
    return '';
  }
}

function record(url) {
  if (stopped || !file || !url) return;
  const pathname = url.startsWith('/') ? battlePath('https://res.huoying.qq.com' + url) : battlePath(url);
  if (!pathname) return;
  const i = list.indexOf(pathname);
  if (i >= 0) list.splice(i, 1);
  list.push(pathname);
  if (list.length > MAX_LIST) list = list.slice(-MAX_LIST);
  saveSoon();
}

function warm(assetCache) {
  if (stopped || !assetCache || !list.length) return Promise.resolve({ done: 0, total: 0 });
  if (warming) return warming;
  const queue = list.slice(-MAX_WARM).reverse();
  let active = 0;
  let done = 0;
  let total = 0;
  warming = new Promise(function (resolve) {
    const next = function () {
      if (stopped) queue.length = 0;
      if (!queue.length && active === 0) return resolve({ done: done, total: total });
      while (active < CONCURRENCY && queue.length) {
        const item = queue.shift();
        if (assetCache.isCached(item)) { done++; continue; }
        active++;
        total++;
        assetCache.prefetch(item).then(function (ok) {
          if (ok) done++;
        }).catch(function () {}).finally(function () {
          active--;
          next();
        });
      }
      if (!queue.length && active === 0) resolve({ done: done, total: total });
    };
    next();
  }).then(function (result) {
    warming = null;
    if (!stopped && result.total) log('战斗资源预热完成：' + result.done + '/' + result.total);
    return result;
  }).catch(function () {
    warming = null;
    return { done: 0, total: 0 };
  });
  return warming;
}

function stop() {
  stopped = true;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(list), 'utf8');
  } catch (e) { /* ignore */ }
}

module.exports = {
  init,
  record,
  warm,
  stop,
  battlePath,
  _list: function () { return list.slice(); }
};
