// server-app/main.js —— 在线人数后台（Windows 独立小窗口 + 计数服务）
//
// 职责：
//   1) 监听 10001，接收启动器上报（POST /report），返回加成后的在线人数
//   2) 面板展示实时数据（实际 / 显示 / 在线客户端数）
//   3) 分时段「虚拟人数 + 浮动」规则，保存在 %APPDATA%\hyol-online-server\config.json
//   4) 关窗口最小化到托盘，服务继续跑
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');

const WINDOW_W = 920;
const WINDOW_H = 760;
const TTL = 20 * 1000;            // 20 秒没上报 → 剔除（启动器 5 秒上报一次）
const PRUNE_EVERY = 5 * 1000;
const MAX_BODY = 1024;
const DEFAULT_PORT = 10001;
const SNAPSHOT_EVERY = 10 * 60 * 1000;          // 每 10 分钟一个统计点
const STORAGE_VERSION = 1;
const ACTIVE_MONTHS = 2;                        // 当前月 + 上个月（覆盖最近 30 天视图）
const MAX_HISTORY = 20000;                      // 兜底上限

const CONFIG_DIR = path.join(app.getPath('appData'), 'hyol-online-server');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const AUDIT_FILE = path.join(CONFIG_DIR, 'audit.jsonl');
// 新版按月分文件：stats/YYYY-MM.json；超出常驻月份（2 个月）的移到 stats/archive/
const STATS_DIR = path.join(CONFIG_DIR, 'stats');
const ARCHIVE_DIR = path.join(STATS_DIR, 'archive');
const LEGACY_STATS_FILE = path.join(CONFIG_DIR, 'stats.json');
const DASHBOARD_FILE = path.join(__dirname, 'dashboard.html');
const ADMIN_FILE = path.join(__dirname, 'index.html');
const BAN_FILE = path.join(__dirname, 'ban.html');

const DEFAULT_CONFIG = {
  port: 10001,
  virtual: { fire: [], mini: [] },
  admin: { salt: '', hash: '' },
  blocklist: [],
  subadmins: [],
  announcements: [],
  banLogs: []
};

const SESSION_TTL = 12 * 60 * 60 * 1000;   // 管理后台登录 12 小时
const SUB_SESSION_TTL = 8 * 60 * 60 * 1000; // 禁用后台登录 8 小时
const LOGIN_WINDOW = 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const MAX_ADMIN_BODY = 64 * 1024;
const MAX_BLOCKLIST = 5000;
const MAX_SUBADMINS = 20;
const MAX_ANNOUNCEMENTS = 200;
const MAX_BAN_LOGS = 5000;
const MAX_AUDIT_BYTES = 2 * 1024 * 1024;
const HEADLESS = process.env.HYOL_SERVER_HEADLESS === '1';

let config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
let server = null;
let actualPort = 0;
let serverError = '';
let tray = null;
let win = null;
let isQuitting = false;
let adminHtml = '';
let banHtml = '';
let dashboardHtml = '';
const sessions = new Map();       // token -> { expiresAt }
const subSessions = new Map();    // token -> { id, name, expiresAt }
const loginFails = new Map();     // key -> { count, resetAt }

const clients = new Map();   // id -> { fire, mini, version, ts }
let history = [];            // 10 分钟快照
let bucketKey = 0;           // 当前 10 分钟桶
let bucketSeen = new Map();  // 当前桶内出现过的 id -> version

// ---------- 配置 ----------
function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return;
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    const data = JSON.parse(raw);
    config = normalizeConfig(data);
  } catch (e) {
    // 配置损坏：备份后回退默认
    try { fs.renameSync(CONFIG_FILE, CONFIG_FILE + '.bad'); } catch (_) {}
    config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }
}

function normalizeConfig(data) {
  const out = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  if (!data || typeof data !== 'object') return out;

  const port = Number(data.port);
  if (Number.isFinite(port) && port > 0 && port < 65536) out.port = Math.floor(port);

  for (const game of ['fire', 'mini']) {
    const list = data.virtual && Array.isArray(data.virtual[game]) ? data.virtual[game] : [];
    out.virtual[game] = list
      .filter((r) => r && isValidTime(r.start) && isValidTime(r.end))
      .slice(0, 50)
      .map((r) => ({
        start: r.start,
        end: r.end,
        value: clampInt(r.value, 0, 9999),
        float: clampInt(r.float, 0, 999)
      }));
  }

  const admin = data.admin && typeof data.admin === 'object' ? data.admin : {};
  out.admin = {
    salt: typeof admin.salt === 'string' ? admin.salt.slice(0, 128) : '',
    hash: typeof admin.hash === 'string' ? admin.hash.slice(0, 256) : ''
  };

  const rawList = Array.isArray(data.blocklist) ? data.blocklist : [];
  out.blocklist = rawList
    .map(normalizeBlockEntry)
    .filter(Boolean)
    .slice(0, MAX_BLOCKLIST);

  out.subadmins = (Array.isArray(data.subadmins) ? data.subadmins : [])
    .map(normalizeSubadmin)
    .filter(Boolean)
    .slice(0, MAX_SUBADMINS);

  out.announcements = (Array.isArray(data.announcements) ? data.announcements : [])
    .map(normalizeAnnouncement)
    .filter(Boolean)
    .slice(0, MAX_ANNOUNCEMENTS);

  out.banLogs = (Array.isArray(data.banLogs) ? data.banLogs : [])
    .map(normalizeBanLog)
    .filter(Boolean)
    .slice(-MAX_BAN_LOGS);

  return out;
}

function saveConfig() {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const json = JSON.stringify(config, null, 2);
    const tmp = CONFIG_FILE + '.tmp';
    try {
      fs.writeFileSync(tmp, json, 'utf8');
      fs.renameSync(tmp, CONFIG_FILE);
    } catch (e) {
      // Windows 目标被占用时退化为直接覆盖
      fs.writeFileSync(CONFIG_FILE, json, 'utf8');
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
    return true;
  } catch (e) {
    return false;
  }
}

// ---------- 封禁列表 ----------
function normalizeUin(raw) {
  const s = String(raw == null ? '' : raw).replace(/^o0*/i, '').replace(/\D/g, '');
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? String(n) : '';
}

function normalizeBlockEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const uin = normalizeUin(raw.uin);
  if (!uin) return null;
  const now = Date.now();
  const expiresAt = Math.max(0, Number(raw.expiresAt) || 0);
  const devices = Array.isArray(raw.purgedDevices) ? raw.purgedDevices : [];
  return {
    uin: uin,
    reason: String(raw.reason || '').slice(0, 200),
    expiresAt: expiresAt,
    enabled: raw.enabled !== false,
    purgeCredential: raw.purgeCredential === true,
    purgedDevices: devices.map((d) => String(d || '').slice(0, 64)).filter(Boolean).slice(-MAX_BLOCKLIST),
    createdAt: Number(raw.createdAt) || now,
    updatedAt: Number(raw.updatedAt) || now
  };
}

function randomId() {
  return crypto.randomBytes(9).toString('hex');
}

function normalizeSubadmin(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').trim().slice(0, 40);
  if (!name || !raw.salt || !raw.hash) return null;
  const now = Date.now();
  return {
    id: String(raw.id || '').trim().slice(0, 32) || randomId(),
    name: name,
    salt: String(raw.salt).slice(0, 128),
    hash: String(raw.hash).slice(0, 256),
    enabled: raw.enabled !== false,
    createdAt: Number(raw.createdAt) || now,
    updatedAt: Number(raw.updatedAt) || now
  };
}

function normalizeAnnouncement(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title || '').trim().slice(0, 100);
  const content = String(raw.content || '').slice(0, 20000);
  if (!title && !content) return null;
  const now = Date.now();
  return {
    id: String(raw.id || '').trim().slice(0, 32) || randomId(),
    title: title || '公告',
    content: content,
    enabled: raw.enabled !== false,
    createdAt: Number(raw.createdAt) || now,
    updatedAt: Number(raw.updatedAt) || now
  };
}

function normalizeBanLog(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const uin = normalizeUin(raw.uin);
  if (!uin) return null;
  return {
    id: String(raw.id || '').trim().slice(0, 32) || randomId(),
    uin: uin,
    reason: String(raw.reason || '').slice(0, 200),
    expiresAt: Math.max(0, Number(raw.expiresAt) || 0),
    duration: String(raw.duration || '').slice(0, 40),
    action: String(raw.action || 'ban').slice(0, 20),
    operatorType: raw.operatorType === 'subadmin' ? 'subadmin' : 'admin',
    operatorId: String(raw.operatorId || '').slice(0, 32),
    operatorName: String(raw.operatorName || '').slice(0, 60),
    createdAt: Number(raw.createdAt) || Date.now()
  };
}

function activeBlockEntries() {
  const now = Date.now();
  return config.blocklist.filter((e) => e.enabled && (!e.expiresAt || e.expiresAt > now));
}

function blocklistVersion(entries) {
  const raw = JSON.stringify(entries.map((e) => [e.uin, e.expiresAt, e.enabled, e.purgeCredential === true]));
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 12);
}

function toExpiresAt(value) {
  if (!value) return 0;
  const n = Number(value);
  if (Number.isFinite(n)) return n > 0 ? Math.floor(n) : 0;
  const t = Date.parse(String(value));
  return Number.isFinite(t) && t > 0 ? t : 0;
}

function upsertBlockEntry(data) {
  const uin = normalizeUin(data && data.uin);
  if (!uin) return { ok: false, error: 'QQ 号无效' };
  const now = Date.now();
  const expiresAt = toExpiresAt(data.expiresAt);
  const existing = config.blocklist.find((e) => e.uin === uin);
  const purgeCredential = data.purgeCredential !== undefined
    ? data.purgeCredential === true
    : (existing ? existing.purgeCredential === true : false);
  if (existing) {
    existing.reason = String(data.reason || '').slice(0, 200);
    existing.expiresAt = expiresAt;
    existing.enabled = data.enabled !== false;
    existing.purgeCredential = purgeCredential;
    existing.updatedAt = now;
  } else {
    config.blocklist.push({
      uin: uin,
      reason: String(data.reason || '').slice(0, 200),
      expiresAt: expiresAt,
      enabled: data.enabled !== false,
      purgeCredential: purgeCredential,
      purgedDevices: [],
      createdAt: now,
      updatedAt: now
    });
  }
  if (config.blocklist.length > MAX_BLOCKLIST) config.blocklist = config.blocklist.slice(-MAX_BLOCKLIST);
  const ok = saveConfig();
  return { ok: ok, error: ok ? '' : '保存失败', entry: config.blocklist.find((e) => e.uin === uin) };
}

function deleteBlockEntry(uinRaw) {
  const uin = normalizeUin(uinRaw);
  if (!uin) return { ok: false, error: 'QQ 号无效' };
  const before = config.blocklist.length;
  config.blocklist = config.blocklist.filter((e) => e.uin !== uin);
  const ok = saveConfig();
  return { ok: ok, removed: before !== config.blocklist.length, error: ok ? '' : '保存失败' };
}

function audit(action, detail, req) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const line = JSON.stringify({
      ts: Date.now(),
      ip: clientIp(req),
      action: String(action || ''),
      detail: detail || null
    }) + '\n';
    fs.appendFileSync(AUDIT_FILE, line, 'utf8');
    try {
      if (fs.statSync(AUDIT_FILE).size > MAX_AUDIT_BYTES) fs.renameSync(AUDIT_FILE, AUDIT_FILE + '.1');
    } catch (_) {}
  } catch (e) { /* 审计失败不影响业务 */ }
}

// ---------- 管理后台鉴权 ----------
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex');
}

function adminReady() {
  return !!(config.admin && config.admin.salt && config.admin.hash);
}

function setAdminPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  config.admin = { salt: salt, hash: hashPassword(password, salt) };
  return saveConfig();
}

function verifyAdminPassword(password) {
  if (!adminReady()) return false;
  try {
    const actual = Buffer.from(hashPassword(password, config.admin.salt), 'hex');
    const expected = Buffer.from(config.admin.hash, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (e) {
    return false;
  }
}

function parseCookies(req) {
  const out = {};
  const raw = String(req.headers && req.headers.cookie || '');
  raw.split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  });
  return out;
}

function getSession(req) {
  const token = parseCookies(req).hyol_admin;
  if (!token) return null;
  const entry = sessions.get(token);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return { token: token, entry: entry };
}

function requireAdmin(req, res) {
  const session = getSession(req);
  if (!session) {
    send(res, 401, { ok: false, error: '未登录', login: true });
    return null;
  }
  return session;
}

function clientIp(req) {
  try { return String(req.socket && req.socket.remoteAddress || ''); }
  catch (e) { return ''; }
}

function isLocalRequest(req) {
  const ip = clientIp(req);
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function loginAllowed(ip) {
  const now = Date.now();
  const rec = loginFails.get(ip);
  if (!rec || rec.resetAt <= now) {
    loginFails.set(ip, { count: 0, resetAt: now + LOGIN_WINDOW });
    return true;
  }
  return rec.count < LOGIN_MAX_FAILS;
}

function loginFailed(ip) {
  const now = Date.now();
  const rec = loginFails.get(ip);
  if (!rec || rec.resetAt <= now) {
    loginFails.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW });
    return;
  }
  rec.count++;
}

function sessionCookie(token) {
  return 'hyol_admin=' + token + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + Math.floor(SESSION_TTL / 1000);
}

function subSessionCookie(token) {
  return 'hyol_ban=' + token + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + Math.floor(SUB_SESSION_TTL / 1000);
}

function findSubadminByName(name) {
  const key = String(name || '').trim();
  if (!key) return null;
  return config.subadmins.find((s) => s.name === key) || null;
}

function verifySubadmin(name, password) {
  const sub = findSubadminByName(name);
  if (!sub || sub.enabled === false) return null;
  try {
    const actual = Buffer.from(hashPassword(password, sub.salt), 'hex');
    const expected = Buffer.from(sub.hash, 'hex');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
    return sub;
  } catch (e) {
    return null;
  }
}

function getSubSession(req) {
  const token = parseCookies(req).hyol_ban;
  if (!token) return null;
  const entry = subSessions.get(token);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    subSessions.delete(token);
    return null;
  }
  return { token: token, entry: entry };
}

function requireSub(req, res) {
  const session = getSubSession(req);
  if (!session) {
    send(res, 401, { ok: false, error: '未登录', login: true });
    return null;
  }
  return session;
}

function publicAnnouncements() {
  return config.announcements
    .filter((a) => a.enabled !== false)
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt);
}

function durationLabel(expiresAt) {
  const ts = Number(expiresAt) || 0;
  if (!ts) return '永久';
  const ms = ts - Date.now();
  if (ms <= 0) return '已过期';
  const days = Math.max(1, Math.round(ms / (24 * 60 * 60 * 1000)));
  return days + '天';
}

function addBanLog(entry) {
  const log = normalizeBanLog({
    id: randomId(),
    uin: entry.uin,
    reason: entry.reason,
    expiresAt: entry.expiresAt,
    duration: entry.duration || durationLabel(entry.expiresAt),
    action: entry.action || 'ban',
    operatorType: entry.operatorType,
    operatorId: entry.operatorId,
    operatorName: entry.operatorName,
    createdAt: Date.now()
  });
  if (!log) return false;
  config.banLogs.push(log);
  if (config.banLogs.length > MAX_BAN_LOGS) config.banLogs = config.banLogs.slice(-MAX_BAN_LOGS);
  return saveConfig();
}

function readJsonBody(req, res, cb) {
  let raw = '';
  let tooBig = false;
  req.on('data', (chunk) => {
    if (tooBig) return;
    raw += chunk;
    if (raw.length > MAX_ADMIN_BODY) tooBig = true;
  });
  req.on('end', () => {
    if (tooBig) return send(res, 413, { ok: false, error: '请求体过大' });
    let data;
    try { data = JSON.parse(raw || '{}'); }
    catch (e) { return send(res, 400, { ok: false, error: 'JSON 无效' }); }
    cb(data || {});
  });
}

function clampInt(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function isValidTime(t) {
  return typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
}

function timeToMinutes(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

// ---------- 虚拟人数 ----------
const FLOAT_INTERVAL = 10 * 60 * 1000;   // 浮动每 10 分钟变一次

// 命中第一条规则；start > end 视为跨天
function matchRule(rules, nowMin) {
  for (const r of (rules || [])) {
    const s = timeToMinutes(r.start);
    const e = timeToMinutes(r.end);
    if (s === e) continue;                       // 空区间忽略
    const hit = s < e ? (nowMin >= s && nowMin < e) : (nowMin >= s || nowMin < e);
    if (hit) return r;
  }
  return null;
}

// 每 10 分钟换一次的伪随机偏移，范围 [-float, +float]
function virtualOffset(game, floatVal, nowMs) {
  const f = clampInt(floatVal, 0, 999);
  if (f <= 0) return 0;
  const bucket = Math.floor(nowMs / FLOAT_INTERVAL);
  const h = crypto.createHash('md5').update(game + ':' + bucket).digest();
  const r = h.readUInt32BE(0) / 0xffffffff;      // 0~1
  return Math.round((r * 2 - 1) * f);            // -f ~ +f
}

function virtualFor(game, nowMs) {
  const rules = config.virtual[game] || [];
  const nowMin = new Date(nowMs).getHours() * 60 + new Date(nowMs).getMinutes();
  const rule = matchRule(rules, nowMin);
  if (!rule) return 0;
  return rule.value + virtualOffset(game, rule.float, nowMs);
}

// ---------- 计数 ----------
function actualTotals() {
  let fire = 0, mini = 0;
  for (const c of clients.values()) {
    fire += c.fire;
    mini += c.mini;
  }
  return { fire, mini, clients: clients.size };
}

function displayTotals(nowMs) {
  const a = actualTotals();
  const fire = Math.max(0, Math.min(99999, a.fire + virtualFor('fire', nowMs)));
  const mini = Math.max(0, Math.min(99999, a.mini + virtualFor('mini', nowMs)));
  return { fire, mini, clients: a.clients };
}

// ---------- 版本统计 / 10 分钟快照 ----------
function normalizeVersion(v) {
  const s = String(v || '').trim().slice(0, 32);
  return s || 'unknown';
}

function currentVersionCounts() {
  const out = {};
  for (const c of clients.values()) {
    const key = normalizeVersion(c.version);
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

function bucketVersionCounts() {
  const out = {};
  for (const v of bucketSeen.values()) {
    const key = normalizeVersion(v);
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

// ---------- 按月存储 ----------
function pad2(n) { return String(n).padStart(2, '0'); }

function monthKeyFromTs(ts) {
  const d = new Date(Number(ts) || Date.now());
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1);
}

function shiftMonthKey(key, delta) {
  const parts = String(key || '').split('-');
  const y = Number(parts[0]) || new Date().getFullYear();
  const m = Number(parts[1]) || (new Date().getMonth() + 1);
  const d = new Date(y, m - 1 + delta, 1);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1);
}

// 当前月 + 上个月（覆盖最近 30 天）；更早的月份归档，只有主动查全部历史才读
function activeMonthKeys(now) {
  const cur = monthKeyFromTs(now || Date.now());
  const out = [];
  for (let i = ACTIVE_MONTHS - 1; i >= 0; i--) out.push(shiftMonthKey(cur, -i));
  return out;
}

function ensureStatsDirs() {
  fs.mkdirSync(STATS_DIR, { recursive: true });
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
}

function mergeSnapshots(a, b) {
  const map = new Map();
  for (const r of (a || []).concat(b || [])) {
    if (!r || !Number.isFinite(Number(r.ts))) continue;
    map.set(Number(r.ts), r);
  }
  return Array.from(map.values()).sort((x, y) => Number(x.ts) - Number(y.ts));
}

function readMonthFile(file) {
  try {
    if (!fs.existsSync(file)) return [];
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.snapshots) ? data.snapshots : []);
    return list.filter((r) => r && Number.isFinite(Number(r.ts)));
  } catch (e) {
    return [];
  }
}

function writeMonthFile(file, month, snapshots) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const json = JSON.stringify({
      version: STORAGE_VERSION,
      month: month,
      snapshots: snapshots
    });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, json, 'utf8');
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      // Windows 目标被占用时退化为直接覆盖
      fs.writeFileSync(file, json, 'utf8');
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
    return true;
  } catch (e) {
    return false;
  }
}

function monthFile(key, archived) {
  return path.join(archived ? ARCHIVE_DIR : STATS_DIR, key + '.json');
}

// 旧版单文件 stats.json → 按月拆分；成功后改名 + 写标记，避免重复导入
function migrateLegacyIfNeeded() {
  const marker = path.join(STATS_DIR, '.legacy-migrated');
  if (!fs.existsSync(LEGACY_STATS_FILE) || fs.existsSync(marker)) return;
  try {
    const data = JSON.parse(fs.readFileSync(LEGACY_STATS_FILE, 'utf8'));
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.snapshots) ? data.snapshots : []);
    const byMonth = new Map();
    for (const r of list) {
      if (!r || !Number.isFinite(Number(r.ts))) continue;
      const key = monthKeyFromTs(r.ts);
      if (!byMonth.has(key)) byMonth.set(key, []);
      byMonth.get(key).push(r);
    }
    const active = new Set(activeMonthKeys());
    let allOk = true;
    for (const [key, snaps] of byMonth) {
      const file = monthFile(key, !active.has(key));
      const merged = mergeSnapshots(readMonthFile(file), snaps);
      if (!writeMonthFile(file, key, merged)) allOk = false;
    }
    if (!allOk) return;
    try { fs.renameSync(LEGACY_STATS_FILE, LEGACY_STATS_FILE + '.migrated'); } catch (e) {}
    fs.writeFileSync(marker, new Date().toISOString(), 'utf8');
  } catch (e) {
    // 保留旧文件，下次启动再试
  }
}

// 超出常驻月份（2 个月）的月份文件移到 stats/archive/
function archiveOldMonths() {
  ensureStatsDirs();
  const active = new Set(activeMonthKeys());
  let files = [];
  try { files = fs.readdirSync(STATS_DIR); } catch (e) { return; }
  for (const f of files) {
    const m = /^(\d{4}-\d{2})\.json$/.exec(f);
    if (!m || active.has(m[1])) continue;
    const src = path.join(STATS_DIR, f);
    const dst = path.join(ARCHIVE_DIR, f);
    try {
      const merged = mergeSnapshots(readMonthFile(dst), readMonthFile(src));
      if (writeMonthFile(dst, m[1], merged)) fs.unlinkSync(src);
    } catch (e) { /* ignore */ }
  }
}

// 只加载当前月 + 上个月；更久的归档文件不读
function loadHistory() {
  try {
    ensureStatsDirs();
    migrateLegacyIfNeeded();
    archiveOldMonths();
    let list = [];
    for (const key of activeMonthKeys()) {
      list = list.concat(readMonthFile(path.join(STATS_DIR, key + '.json')));
    }
    history = mergeSnapshots([], list).slice(-MAX_HISTORY);
    pruneHistory();
  } catch (e) {
    history = [];
  }
}

function saveMonthForTs(ts) {
  const key = monthKeyFromTs(ts);
  const snaps = history.filter((r) => monthKeyFromTs(r.ts) === key);
  writeMonthFile(monthFile(key, false), key, snaps);
}

function saveActiveMonths() {
  ensureStatsDirs();
  for (const key of activeMonthKeys()) {
    const snaps = history.filter((r) => monthKeyFromTs(r.ts) === key);
    if (snaps.length) writeMonthFile(monthFile(key, false), key, snaps);
  }
}

function pruneHistory() {
  const active = new Set(activeMonthKeys());
  history = history.filter((r) => active.has(monthKeyFromTs(r.ts)));
  if (history.length > MAX_HISTORY) history = history.slice(-MAX_HISTORY);
}

// 只有用户主动点「全部历史」时才读 archive，读完不常驻内存
function readAllHistory() {
  ensureStatsDirs();
  migrateLegacyIfNeeded();
  archiveOldMonths();
  const files = [];
  for (const dir of [STATS_DIR, ARCHIVE_DIR]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { names = []; }
    for (const f of names) {
      if (/^\d{4}-\d{2}\.json$/.test(f)) files.push(path.join(dir, f));
    }
  }
  let all = [];
  for (const file of files) all = all.concat(readMonthFile(file));
  return mergeSnapshots([], all);
}

function currentBucketKey() {
  return Math.floor(Date.now() / SNAPSHOT_EVERY);
}

function finalizeBucket(boundaryTs) {
  const a = actualTotals();
  const d = displayTotals(boundaryTs);
  history.push({
    ts: boundaryTs,
    uniqueClients: bucketSeen.size,
    uniqueVersions: bucketVersionCounts(),
    clients: a.clients,
    versions: currentVersionCounts(),
    fire: { actual: a.fire, display: d.fire },
    mini: { actual: a.mini, display: d.mini }
  });
  pruneHistory();
  archiveOldMonths();
  saveMonthForTs(boundaryTs);
  pushState();
}

function ensureBucket() {
  const nowKey = currentBucketKey();
  if (!bucketKey) { bucketKey = nowKey; return; }
  // 机器休眠/服务停了很久时不要补几百条空快照，只补最近一个点
  if (nowKey - bucketKey > 12) {
    bucketKey = nowKey - 1;
    bucketSeen = new Map();
  }
  while (bucketKey < nowKey) {
    finalizeBucket((bucketKey + 1) * SNAPSHOT_EVERY);
    bucketKey++;
    bucketSeen = new Map();
  }
}

function snapshotTick() {
  ensureBucket();
}

function dashboardOverview() {
  const now = Date.now();
  const a = actualTotals();
  const d = displayTotals(now);
  return {
    ok: true,
    now: now,
    port: actualPort || DEFAULT_PORT,
    preferredPort: DEFAULT_PORT,
    running: !!server && !serverError,
    error: serverError,
    warning: '',
    clients: a.clients,
    fire: { actual: a.fire, display: d.fire },
    mini: { actual: a.mini, display: d.mini },
    versions: currentVersionCounts(),
    active10m: {
      clients: bucketSeen.size,
      versions: bucketVersionCounts(),
      since: bucketKey * SNAPSHOT_EVERY
    },
    lastSnapshot: history.length ? history[history.length - 1] : null,
    recent: history.slice(-20),
    historyCount: history.length,
    blocked: activeBlockEntries().length,
    blocklistVersion: blocklistVersion(activeBlockEntries()),
    storage: {
      activeMonths: activeMonthKeys(now),
      currentMonth: monthKeyFromTs(now),
      historyCount: history.length
    }
  };
}

// ---------- HTTP ----------
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function sendHtml(res, code, html) {
  const body = Buffer.from(String(html || ''), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function handleRequest(req, res) {
  let u;
  try { u = new URL(req.url || '/', 'http://localhost'); }
  catch (e) { return send(res, 400, { ok: false, error: 'bad url' }); }
  const p = u.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  // 远程数据可视化面板（无需登录）
  if (req.method === 'GET' && (p === '/' || p === '/dashboard')) {
    if (!dashboardHtml) {
      try { dashboardHtml = fs.readFileSync(DASHBOARD_FILE, 'utf8'); } catch (e) { dashboardHtml = ''; }
    }
    if (dashboardHtml) return sendHtml(res, 200, dashboardHtml);
    return sendHtml(res, 500, '<!DOCTYPE html><meta charset="utf-8"><h1>数据面板文件缺失</h1><p>dashboard.html 未找到</p>');
  }

  // 管理后台
  if (req.method === 'GET' && (p === '/admin' || p === '/admin/')) {
    if (!adminHtml) {
  try { adminHtml = fs.readFileSync(ADMIN_FILE, 'utf8'); } catch (e) { adminHtml = ''; }
  try { banHtml = fs.readFileSync(BAN_FILE, 'utf8'); } catch (e) { banHtml = ''; }
    }
    if (adminHtml) return sendHtml(res, 200, adminHtml);
    return sendHtml(res, 500, '<!DOCTYPE html><meta charset="utf-8"><h1>管理后台文件缺失</h1><p>index.html 未找到</p>');
  }
  if (req.method === 'GET' && p === '/index.html') {
    res.writeHead(302, { Location: '/admin' });
    return res.end();
  }

  if (req.method === 'GET' && (p === '/ban' || p === '/ban/')) {
    if (!banHtml) {
      try { banHtml = fs.readFileSync(BAN_FILE, 'utf8'); } catch (e) { banHtml = ''; }
    }
    if (banHtml) return sendHtml(res, 200, banHtml);
    return sendHtml(res, 500, '<!DOCTYPE html><meta charset="utf-8"><h1>禁用后台文件缺失</h1><p>ban.html 未找到</p>');
  }

  if (req.method === 'GET' && p === '/health') {
    return send(res, 200, {
      ok: true,
      port: actualPort || DEFAULT_PORT,
      clients: clients.size,
      versions: currentVersionCounts()
    });
  }

  // 启动器上报后读取的在线人数
  if (req.method === 'GET' && p === '/stats') {
    return send(res, 200, Object.assign({ ok: true }, displayTotals(Date.now()), {
      clients: clients.size,
      versions: currentVersionCounts(),
      blocklistVersion: blocklistVersion(activeBlockEntries())
    }));
  }

  if (req.method === 'GET' && p === '/api/overview') {
    return send(res, 200, dashboardOverview());
  }

  if (req.method === 'GET' && p === '/api/history') {
    const all = u.searchParams.get('all') === '1';
    let hours = 0;
    let since = 0;
    let points;

    if (all) {
      // 只有主动点「全部历史」才读取 archive；读完不常驻内存
      points = readAllHistory();
    } else {
      hours = Number(u.searchParams.get('hours')) || 720;
      hours = Math.max(1, Math.min(720, hours));
      since = Date.now() - hours * 3600 * 1000;
      points = history.filter((r) => Number(r.ts) >= since);
    }

    // 最多 720 个点，保证浏览器绘制流畅；超过时按组求均值
    const MAX_POINTS = 720;
    let stepMinutes = 10;
    if (points.length > MAX_POINTS) {
      const step = Math.ceil(points.length / MAX_POINTS);
      stepMinutes = step * 10;
      const sampled = [];
      for (let i = 0; i < points.length; i += step) {
        const group = points.slice(i, i + step);
        const n = group.length || 1;
        const uSum = group.reduce((s, r) => s + (Number(r.uniqueClients) || 0), 0);
        const cSum = group.reduce((s, r) => s + (Number(r.clients) || 0), 0);
        const last = group[group.length - 1];
        sampled.push({
          ts: last.ts,
          uniqueClients: Math.round(uSum / n),
          clients: Math.round(cSum / n),
          fire: last.fire,
          mini: last.mini
        });
      }
      points = sampled;
    }

    return send(res, 200, {
      ok: true,
      scope: all ? 'all' : 'active',
      hours: hours,
      since: since,
      stepMinutes: stepMinutes,
      sampled: stepMinutes > 10,
      points: points
    });
  }

  // 启动器拉取的封禁列表（只返回生效条目）
  if (req.method === 'GET' && p === '/api/blocklist') {
    const entries = activeBlockEntries().map((e) => ({
      uin: e.uin,
      reason: e.reason,
      expiresAt: e.expiresAt,
      purgeCredential: e.purgeCredential === true
    }));
    return send(res, 200, {
      ok: true,
      version: blocklistVersion(entries),
      updatedAt: entries.reduce((max, e) => Math.max(max, e.expiresAt || 0), 0) || Date.now(),
      entries: entries
    });
  }

  if (req.method === 'GET' && p === '/api/announcements') {
    const list = publicAnnouncements().map((a) => ({
      id: a.id,
      title: a.title,
      content: a.content,
      createdAt: a.createdAt
    }));
    return send(res, 200, { ok: true, announcements: list });
  }

  if (req.method === 'POST' && p === '/api/credential-purged') {
    return readJsonBody(req, res, (data) => {
      const uin = normalizeUin(data.uin);
      const clientId = String(data.clientId || '').trim().slice(0, 64);
      if (!uin || !clientId) return send(res, 400, { ok: false, error: '参数无效' });
      const entry = activeBlockEntries().find((e) => e.uin === uin && e.purgeCredential === true);
      if (!entry) return send(res, 404, { ok: false, error: '该账号未开启凭证清除' });
      if (!Array.isArray(entry.purgedDevices)) entry.purgedDevices = [];
      if (entry.purgedDevices.indexOf(clientId) < 0) {
        entry.purgedDevices.push(clientId);
        if (entry.purgedDevices.length > MAX_BLOCKLIST) {
          entry.purgedDevices = entry.purgedDevices.slice(-MAX_BLOCKLIST);
        }
        saveConfig();
      }
      return send(res, 200, { ok: true, count: entry.purgedDevices.length });
    });
  }

  // ---------- 管理后台接口 ----------
  if (req.method === 'GET' && p === '/api/admin/session') {
    return send(res, 200, {
      ok: true,
      authed: !!getSession(req),
      setupRequired: !adminReady(),
      local: isLocalRequest(req)
    });
  }

  if (req.method === 'POST' && p === '/api/admin/setup') {
    if (adminReady()) return send(res, 409, { ok: false, error: '后台已初始化' });
    if (!isLocalRequest(req)) return send(res, 403, { ok: false, error: '首次设置密码仅允许本机操作' });
    return readJsonBody(req, res, (data) => {
      const password = String(data.password || '');
      if (password.length < 6) return send(res, 400, { ok: false, error: '密码至少 6 位' });
      if (!setAdminPassword(password)) return send(res, 500, { ok: false, error: '保存失败' });
      audit('admin-setup', null, req);
      return send(res, 200, { ok: true });
    });
  }

  if (req.method === 'POST' && p === '/api/admin/login') {
    if (!adminReady()) return send(res, 409, { ok: false, error: '请先初始化管理员密码', setupRequired: true });
    const ip = clientIp(req);
    const rateKey = 'admin:' + ip;
    if (!loginAllowed(rateKey)) return send(res, 429, { ok: false, error: '尝试次数过多，请稍后再试' });
    return readJsonBody(req, res, (data) => {
      if (!verifyAdminPassword(String(data.password || ''))) {
        loginFailed(rateKey);
        audit('admin-login-fail', null, req);
        return send(res, 401, { ok: false, error: '密码错误' });
      }
      loginFails.delete(rateKey);
      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, { expiresAt: Date.now() + SESSION_TTL });
      res.setHeader('Set-Cookie', sessionCookie(token));
      audit('admin-login', null, req);
      return send(res, 200, { ok: true });
    });
  }

  if (req.method === 'POST' && p === '/api/admin/logout') {
    const session = getSession(req);
    if (session) sessions.delete(session.token);
    res.setHeader('Set-Cookie', 'hyol_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && p === '/api/admin/password') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, (data) => {
      const oldPassword = String(data.oldPassword || '');
      const newPassword = String(data.newPassword || '');
      if (!verifyAdminPassword(oldPassword)) return send(res, 403, { ok: false, error: '原密码错误' });
      if (newPassword.length < 6) return send(res, 400, { ok: false, error: '新密码至少 6 位' });
      if (!setAdminPassword(newPassword)) return send(res, 500, { ok: false, error: '保存失败' });
      sessions.clear();
      res.setHeader('Set-Cookie', 'hyol_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      audit('admin-password', null, req);
      return send(res, 200, { ok: true, relogin: true });
    });
  }

  if (req.method === 'GET' && p === '/api/admin/blocklist') {
    if (!requireAdmin(req, res)) return;
    const entries = config.blocklist.slice().sort((a, b) => b.updatedAt - a.updatedAt)
      .map((e) => {
        const copy = Object.assign({}, e);
        copy.purgedCount = Array.isArray(e.purgedDevices) ? e.purgedDevices.length : 0;
        delete copy.purgedDevices;
        return copy;
      });
    return send(res, 200, {
      ok: true,
      entries: entries,
      active: activeBlockEntries().length,
      version: blocklistVersion(activeBlockEntries())
    });
  }

  if (req.method === 'POST' && p === '/api/admin/blocklist') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, (data) => {
      const result = upsertBlockEntry(data);
      if (!result.ok) return send(res, 400, { ok: false, error: result.error });
      addBanLog({
        uin: result.entry.uin,
        reason: result.entry.reason,
        expiresAt: result.entry.expiresAt,
        duration: durationLabel(result.entry.expiresAt),
        action: result.entry.enabled === false ? 'unban' : 'ban',
        operatorType: 'admin',
        operatorName: '主管理员'
      });
      audit('blocklist-upsert', { uin: result.entry && result.entry.uin }, req);
      return send(res, 200, { ok: true, entry: result.entry });
    });
  }

  if (req.method === 'POST' && p === '/api/admin/blocklist/delete') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, (data) => {
      const result = deleteBlockEntry(data.uin);
      if (!result.ok) return send(res, 400, { ok: false, error: result.error });
      if (result.removed) {
        addBanLog({
          uin: data.uin,
          reason: '',
          expiresAt: 0,
          duration: '解除',
          action: 'unban',
          operatorType: 'admin',
          operatorName: '主管理员'
        });
      }
      audit('blocklist-delete', { uin: normalizeUin(data.uin) }, req);
      return send(res, 200, { ok: true, removed: result.removed });
    });
  }

  if (req.method === 'GET' && p === '/api/admin/announcements') {
    if (!requireAdmin(req, res)) return;
    const list = config.announcements.slice().sort((a, b) => b.createdAt - a.createdAt);
    return send(res, 200, { ok: true, announcements: list });
  }

  if (req.method === 'POST' && p === '/api/admin/announcements') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, (data) => {
      const now = Date.now();
      const id = String(data.id || '').trim();
      const title = String(data.title || '').trim().slice(0, 100);
      const content = String(data.content || '').slice(0, 20000);
      if (!title && !content) return send(res, 400, { ok: false, error: '标题和内容不能都为空' });
      let entry = id ? config.announcements.find((a) => a.id === id) : null;
      if (entry) {
        entry.title = title || '公告';
        entry.content = content;
        entry.enabled = data.enabled !== false;
        entry.updatedAt = now;
      } else {
        entry = normalizeAnnouncement({
          id: randomId(),
          title: title || '公告',
          content: content,
          enabled: data.enabled !== false,
          createdAt: now,
          updatedAt: now
        });
        if (!entry) return send(res, 400, { ok: false, error: '公告内容无效' });
        config.announcements.push(entry);
        if (config.announcements.length > MAX_ANNOUNCEMENTS) {
          config.announcements = config.announcements.slice(-MAX_ANNOUNCEMENTS);
        }
      }
      if (!saveConfig()) return send(res, 500, { ok: false, error: '保存失败' });
      audit('announcement-upsert', { id: entry.id }, req);
      return send(res, 200, { ok: true, announcement: entry });
    });
  }

  if (req.method === 'POST' && p === '/api/admin/announcements/delete') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, (data) => {
      const id = String(data.id || '').trim();
      const before = config.announcements.length;
      config.announcements = config.announcements.filter((a) => a.id !== id);
      const removed = config.announcements.length !== before;
      if (!saveConfig()) return send(res, 500, { ok: false, error: '保存失败' });
      audit('announcement-delete', { id: id }, req);
      return send(res, 200, { ok: true, removed: removed });
    });
  }

  if (req.method === 'GET' && p === '/api/admin/subadmins') {
    if (!requireAdmin(req, res)) return;
    const list = config.subadmins.slice().sort((a, b) => a.createdAt - b.createdAt)
      .map((s) => ({ id: s.id, name: s.name, enabled: s.enabled, createdAt: s.createdAt }));
    return send(res, 200, { ok: true, subadmins: list });
  }

  if (req.method === 'POST' && p === '/api/admin/subadmins') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, (data) => {
      const name = String(data.name || '').trim().slice(0, 40);
      const password = String(data.password || '');
      if (!name) return send(res, 400, { ok: false, error: '请填写备注名' });
      if (password.length < 6) return send(res, 400, { ok: false, error: '密码至少 6 位' });
      if (findSubadminByName(name)) return send(res, 409, { ok: false, error: '备注名已存在' });
      if (config.subadmins.length >= MAX_SUBADMINS) return send(res, 400, { ok: false, error: '子管理员数量已达上限' });
      const salt = crypto.randomBytes(16).toString('hex');
      const now = Date.now();
      const entry = {
        id: randomId(),
        name: name,
        salt: salt,
        hash: hashPassword(password, salt),
        enabled: true,
        createdAt: now,
        updatedAt: now
      };
      config.subadmins.push(entry);
      if (!saveConfig()) return send(res, 500, { ok: false, error: '保存失败' });
      audit('subadmin-create', { id: entry.id, name: name }, req);
      return send(res, 200, { ok: true, subadmin: { id: entry.id, name: entry.name, enabled: entry.enabled, createdAt: entry.createdAt } });
    });
  }

  if (req.method === 'POST' && p === '/api/admin/subadmins/toggle') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, (data) => {
      const entry = config.subadmins.find((s) => s.id === String(data.id || ''));
      if (!entry) return send(res, 404, { ok: false, error: '子管理员不存在' });
      entry.enabled = data.enabled !== false;
      entry.updatedAt = Date.now();
      if (!entry.enabled) {
        for (const [token, sess] of subSessions) if (sess.id === entry.id) subSessions.delete(token);
      }
      if (!saveConfig()) return send(res, 500, { ok: false, error: '保存失败' });
      audit('subadmin-toggle', { id: entry.id, enabled: entry.enabled }, req);
      return send(res, 200, { ok: true });
    });
  }

  if (req.method === 'POST' && p === '/api/admin/subadmins/password') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, (data) => {
      const entry = config.subadmins.find((s) => s.id === String(data.id || ''));
      if (!entry) return send(res, 404, { ok: false, error: '子管理员不存在' });
      const password = String(data.password || '');
      if (password.length < 6) return send(res, 400, { ok: false, error: '密码至少 6 位' });
      entry.salt = crypto.randomBytes(16).toString('hex');
      entry.hash = hashPassword(password, entry.salt);
      entry.updatedAt = Date.now();
      for (const [token, sess] of subSessions) if (sess.id === entry.id) subSessions.delete(token);
      if (!saveConfig()) return send(res, 500, { ok: false, error: '保存失败' });
      audit('subadmin-password', { id: entry.id }, req);
      return send(res, 200, { ok: true });
    });
  }

  if (req.method === 'POST' && p === '/api/admin/subadmins/delete') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, (data) => {
      const id = String(data.id || '');
      const before = config.subadmins.length;
      config.subadmins = config.subadmins.filter((s) => s.id !== id);
      const removed = config.subadmins.length !== before;
      for (const [token, sess] of subSessions) if (sess.id === id) subSessions.delete(token);
      if (!saveConfig()) return send(res, 500, { ok: false, error: '保存失败' });
      audit('subadmin-delete', { id: id }, req);
      return send(res, 200, { ok: true, removed: removed });
    });
  }

  if (req.method === 'GET' && p === '/api/admin/banlogs') {
    if (!requireAdmin(req, res)) return;
    const limit = Math.max(1, Math.min(1000, Number(u.searchParams.get('limit')) || 300));
    const list = config.banLogs.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
    return send(res, 200, { ok: true, logs: list });
  }

  if (req.method === 'GET' && p === '/api/ban/session') {
    const session = getSubSession(req);
    return send(res, 200, {
      ok: true,
      authed: !!session,
      name: session ? session.entry.name : ''
    });
  }

  if (req.method === 'POST' && p === '/api/ban/login') {
    const rateKey = 'ban:' + clientIp(req);
    if (!loginAllowed(rateKey)) return send(res, 429, { ok: false, error: '尝试次数过多，请稍后再试' });
    return readJsonBody(req, res, (data) => {
      const sub = verifySubadmin(String(data.name || ''), String(data.password || ''));
      if (!sub) {
        loginFailed(rateKey);
        audit('ban-login-fail', { name: String(data.name || '') }, req);
        return send(res, 401, { ok: false, error: '备注名或密码错误' });
      }
      loginFails.delete(rateKey);
      const token = crypto.randomBytes(32).toString('hex');
      subSessions.set(token, { id: sub.id, name: sub.name, expiresAt: Date.now() + SUB_SESSION_TTL });
      res.setHeader('Set-Cookie', subSessionCookie(token));
      audit('ban-login', { id: sub.id, name: sub.name }, req);
      return send(res, 200, { ok: true, name: sub.name });
    });
  }

  if (req.method === 'POST' && p === '/api/ban/logout') {
    const session = getSubSession(req);
    if (session) subSessions.delete(session.token);
    res.setHeader('Set-Cookie', 'hyol_ban=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && p === '/api/ban/add') {
    const session = requireSub(req, res);
    if (!session) return;
    return readJsonBody(req, res, (data) => {
      const uin = normalizeUin(data.uin);
      if (!uin) return send(res, 400, { ok: false, error: 'QQ 号无效' });
      const rawDuration = String(data.duration || '');
      const dayMap = { '1': 1, '3': 3, '7': 7, '30': 30 };
      let expiresAt = 0;
      let duration = '永久';
      if (rawDuration && rawDuration !== 'permanent' && rawDuration !== '0') {
        const days = dayMap[rawDuration];
        if (!days) return send(res, 400, { ok: false, error: '禁用时长无效' });
        expiresAt = Date.now() + days * 24 * 60 * 60 * 1000;
        duration = days + '天';
      }
      const reason = String(data.reason || '').slice(0, 200);
      const result = upsertBlockEntry({
        uin: uin,
        reason: reason,
        expiresAt: expiresAt,
        enabled: true,
        purgeCredential: data.purgeCredential === true
      });
      if (!result.ok) return send(res, 400, { ok: false, error: result.error });
      addBanLog({
        uin: uin,
        reason: reason,
        expiresAt: expiresAt,
        duration: duration,
        action: 'ban',
        operatorType: 'subadmin',
        operatorId: session.entry.id,
        operatorName: session.entry.name
      });
      audit('ban-add', { uin: uin, operator: session.entry.name }, req);
      return send(res, 200, { ok: true, entry: result.entry, duration: duration });
    });
  }

  if (req.method === 'GET' && p === '/api/admin/virtual') {
    if (!requireAdmin(req, res)) return;
    return send(res, 200, { ok: true, virtual: config.virtual });
  }

  if (req.method === 'POST' && p === '/api/admin/virtual') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, (data) => {
      const result = saveVirtualRules(data);
      audit('virtual-save', { ok: result.ok }, req);
      return send(res, result.ok ? 200 : 400, result);
    });
  }

  if (req.method === 'GET' && p === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }

  if (req.method === 'POST' && p === '/report') {
    let raw = '';
    let tooBig = false;
    req.on('data', (c) => {
      if (tooBig) return;
      raw += c;
      if (raw.length > MAX_BODY) tooBig = true;
    });
    req.on('end', () => {
      if (tooBig) return send(res, 413, { ok: false, error: 'body too large' });
      let data;
      try { data = JSON.parse(raw || '{}'); }
      catch (e) { return send(res, 400, { ok: false, error: 'invalid json' }); }

      const id = String(data.id || '').slice(0, 64);
      if (!id) return send(res, 400, { ok: false, error: 'missing id' });

      const version = normalizeVersion(data.version);
      clients.set(id, {
        fire: clampInt(data.fire, 0, 999),
        mini: clampInt(data.mini, 0, 999),
        version: version,
        ts: Date.now()
      });

      // 当前 10 分钟桶记录去重后的客户端 / 版本
      ensureBucket();
      bucketSeen.set(id, version);

      return send(res, 200, Object.assign({ ok: true }, displayTotals(Date.now()), {
        clients: clients.size,
        versions: currentVersionCounts(),
        blocklistVersion: blocklistVersion(activeBlockEntries())
      }));
    });
    return;
  }

  send(res, 404, { ok: false, error: 'not found' });
}

function startServer() {
  stopServer();
  serverError = '';
  actualPort = 0;

  // 上报接口和数据面板共用 10001：启动器 POST /report，浏览器 GET /
  // 10001 被占用时不再偷偷换 10002，否则启动器仍上报 10001，会统计不到人数。
  const port = DEFAULT_PORT;
  const srv = http.createServer(handleRequest);
  server = srv;

  srv.once('error', (e) => {
    if (server !== srv) return;
    try { srv.close(); } catch (_) {}
    server = null;
    actualPort = 0;
    serverError = (e.code === 'EADDRINUSE')
      ? '端口 10001 已被占用：请先退出旧版在线人数后台，再重启本服务'
      : '端口 10001 启动失败：' + e.message;
    if (!HEADLESS) {
      if (!win || win.isDestroyed()) createWindow();
      else loadAdminPage();
    }
    pushState();
  });

  srv.listen(port, '0.0.0.0', () => {
    actualPort = port;
    serverError = '';
    if (!HEADLESS) {
      if (!win || win.isDestroyed()) createWindow();
      else loadAdminPage();
    }
    pushState();
  });
}

function stopServer() {
  if (server) {
    try { server.close(); } catch (e) {}
    server = null;
  }
  actualPort = 0;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, c] of clients) {
    if (now - c.ts > TTL) clients.delete(id);
  }
}, PRUNE_EVERY);

// ---------- 状态推送 ----------
function buildState() {
  const now = Date.now();
  const a = actualTotals();
  const d = displayTotals(now);
  const port = actualPort || DEFAULT_PORT;
  return {
    running: !!server && !serverError,
    error: serverError,
    port: port,
    preferredPort: DEFAULT_PORT,
    dashboardUrl: 'http://127.0.0.1:' + port + '/',
    warning: '',
    clients: a.clients,
    fire: { actual: a.fire, display: d.fire },
    mini: { actual: a.mini, display: d.mini },
    versions: currentVersionCounts(),
    active10m: bucketSeen.size,
    historyCount: history.length,
    blocked: activeBlockEntries().length,
    virtual: config.virtual,
    now: now
  };
}

function pushState() {
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('state', buildState()); } catch (e) {}
  }
  updateTrayTitle();
}

function updateTrayTitle() {
  if (!tray) return;
  try {
    const s = buildState();
    tray.setToolTip('火影OL 管理后台 · ' + (s.running ? '运行中' : '未运行') +
      ' · 火影 ' + s.fire.display + ' / 4399 ' + s.mini.display +
      ' · 封禁 ' + s.blocked);
  } catch (e) {}
}

function loadAdminPage() {
  if (!win || win.isDestroyed()) return;
  if (serverError || !actualPort) {
    const message = serverError || '服务尚未启动';
    const html = '<!DOCTYPE html><meta charset="utf-8"><title>管理后台启动失败</title>' +
      '<style>body{font-family:"Microsoft YaHei",sans-serif;padding:40px;color:#334155}' +
      'h1{font-size:20px;margin-bottom:12px}p{line-height:1.8}</style>' +
      '<h1>管理后台启动失败</h1><p>' + String(message).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c])) + '</p>' +
      '<p>请确认 10001 端口没有被占用，然后重启本程序。</p>';
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    return;
  }
  win.loadURL('http://127.0.0.1:' + actualPort + '/admin');
}

// ---------- 窗口 / 托盘 ----------
function createWindow() {
  const { width, height } = screen.getPrimaryDisplay().workAreaSize;
  const w = Math.min(WINDOW_W, width - 40);
  const h = Math.min(WINDOW_H, height - 40);

  win = new BrowserWindow({
    width: w,
    height: h,
    minWidth: 720,
    minHeight: 600,
    title: '火影OL 管理后台',
    backgroundColor: '#f4f7fb',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  win.setMenu(null);
  loadAdminPage();

  win.webContents.on('did-finish-load', () => pushState());

  win.on('close', (e) => {
    if (isQuitting) return;
    e.preventDefault();
    win.hide();
  });

  win.on('closed', () => { win = null; });
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  pushState();
}

function createTray() {
  let icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
  if (icon.isEmpty()) icon = nativeImage.createEmpty();
  try {
    tray = new Tray(icon);
  } catch (e) {
    return;
  }
  tray.setToolTip('火影OL 管理后台');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开管理后台', click: showWindow },
    { type: 'separator' },
    { label: '退出', click: () => { isQuitting = true; app.quit(); } }
  ]));
  tray.on('double-click', showWindow);
}

// ---------- IPC ----------
ipcMain.on('get-state', (event) => {
  event.reply('state', buildState());
});

// 校验同一游戏内的时间段是否重叠（跨天按两段算）
function validateRules(rules) {
  const segs = [];
  for (const r of (rules || [])) {
    const s = timeToMinutes(r.start);
    const e = timeToMinutes(r.end);
    if (s === e) return '开始时间和结束时间不能相同（' + r.start + '）';
    if (s < e) segs.push([[s, e]]);
    else segs.push([[s, 1440], [0, e]]);
  }
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      for (const a of segs[i]) {
        for (const b of segs[j]) {
          if (a[0] < b[1] && b[0] < a[1]) {
            return '第 ' + (i + 1) + ' 条与第 ' + (j + 1) + ' 条时间段重叠';
          }
        }
      }
    }
  }
  return '';
}

function saveVirtualRules(payload) {
  const next = normalizeConfig({ port: config.port, virtual: payload });

  let err = validateRules(next.virtual.fire);
  if (err) err = '火影忍者Online：' + err;
  if (!err) {
    const e2 = validateRules(next.virtual.mini);
    if (e2) err = '4399小游戏：' + e2;
  }
  if (err) return { ok: false, error: err, state: buildState() };

  config.virtual = next.virtual;
  const ok = saveConfig();
  pushState();
  return { ok: ok, error: ok ? '' : '保存失败', state: buildState() };
}

ipcMain.handle('save-rules', (event, payload) => saveVirtualRules(payload));

ipcMain.handle('restart-server', () => {
  startServer();
  return { ok: !serverError, state: buildState() };
});

// ---------- 启动 ----------
app.whenReady().then(() => {
  loadConfig();
  loadHistory();
  bucketKey = currentBucketKey();
  try { dashboardHtml = fs.readFileSync(DASHBOARD_FILE, 'utf8'); } catch (e) { dashboardHtml = ''; }
  try { adminHtml = fs.readFileSync(ADMIN_FILE, 'utf8'); } catch (e) { adminHtml = ''; }
  if (!HEADLESS) createTray();
  startServer();
  setInterval(snapshotTick, 15 * 1000);
  setInterval(pushState, 1000);
});

app.on('window-all-closed', () => {
  // 关窗口不退出，留在托盘
});

app.on('before-quit', () => {
  isQuitting = true;
  saveActiveMonths();
  stopServer();
});
