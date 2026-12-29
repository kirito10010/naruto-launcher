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
const tls = require('tls');
const net = require('net');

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
const REVIEW_FILE = path.join(__dirname, 'ban-review.html');
const galleryDir = path.join(app.isPackaged ? process.resourcesPath : path.dirname(__dirname), 'images');
const gallery = require(path.join(galleryDir, 'banners.json'));
const banners = new Map(gallery.items.map(item => [item.id, item]));
const sendBannerPreview = require(path.join(__dirname, 'banner-preview.js'))(nativeImage, send);
const eventSchedule = require(path.join(__dirname, 'event-schedule.js'));

const DEFAULT_CONFIG = {
  port: 10001,
  admin: { salt: '', hash: '' },
  blocklist: [],
  announcements: [],
  bannerId: gallery.defaultId,
  ...eventSchedule.normalize({}),
  banLogs: [],
  banRequests: [],
  mail: {
    host: 'smtp.163.com',
    port: 465,
    secure: true,
    username: 'a3025863517@163.com',
    password: '',
    fromName: '火影忍者启动器',
    to: 'a3025863517@163.com',
    fallbackTo: '3025863517@qq.com',
    publicUrl: 'http://49.235.142.253:10001'
  }
};

const SESSION_TTL = 12 * 60 * 60 * 1000;   // 管理后台登录 12 小时
const LOGIN_WINDOW = 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const MAX_ADMIN_BODY = 64 * 1024;
const MAX_BLOCKLIST = 5000;
const MAX_ANNOUNCEMENTS = 200;
const MAX_BAN_LOGS = 5000;
const MAX_BAN_REQUESTS = 2000;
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
let reviewHtml = '';
let dashboardHtml = '';
const sessions = new Map();       // token -> { expiresAt }
const loginFails = new Map();     // key -> { count, resetAt }
const banReqHits = new Map();     // ip -> { count, resetAt }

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
  syncEvent();
  armEventTimer();
}

function normalizeConfig(data) {
  const out = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  if (!data || typeof data !== 'object') return out;

  const port = Number(data.port);
  if (Number.isFinite(port) && port > 0 && port < 65536) out.port = Math.floor(port);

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

  // 旧版曾允许把节日图设为普通主图；只回退主图，不推断或修改活动。
  const banner = banners.get(data.bannerId);
  if (banner && !banner.eventId) out.bannerId = banner.id;
  Object.assign(out, eventSchedule.normalize(data));
  out.announcements = (Array.isArray(data.announcements) ? data.announcements : [])
    .map(normalizeAnnouncement)
    .filter(Boolean)
    .slice(0, MAX_ANNOUNCEMENTS);

  out.banLogs = (Array.isArray(data.banLogs) ? data.banLogs : [])
    .map(normalizeBanLog)
    .filter(Boolean)
    .slice(-MAX_BAN_LOGS);

  out.mail = normalizeMailConfig(data.mail);
  out.banRequests = (Array.isArray(data.banRequests) ? data.banRequests : [])
    .map(normalizeBanRequest)
    .filter(Boolean)
    .slice(-MAX_BAN_REQUESTS);

  return out;
}

function saveConfig(candidate = config) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const json = JSON.stringify(candidate, null, 2);
    const tmp = CONFIG_FILE + '.tmp';
    try {
      fs.writeFileSync(tmp, json, 'utf8');
      fs.renameSync(tmp, CONFIG_FILE);
    } catch (e) {
      // 活动变更必须原子替换，不能直接覆盖时写坏上一份排期。
      if (candidate !== config) {
        try { fs.unlinkSync(tmp); } catch (_) {}
        return false;
      }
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


const NEWS_TYPES = new Map([
  ['notice', '公告'], ['update', '版本更新'], ['event', '活动前瞻'],
  ['guide', '实用指南'], ['other', '其他资讯']
]);
function normalizeAnnouncement(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title || '').trim().slice(0, 100);
  const content = String(raw.content || '').slice(0, 20000);
  if (!title && !content) return null;
  const now = Date.now();
  return {
    id: String(raw.id || '').trim().slice(0, 32) || randomId(),
    type: NEWS_TYPES.has(raw.type) ? raw.type : 'notice',
    title: title || NEWS_TYPES.get(raw.type) || '公告',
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

function normalizeMailConfig(raw) {
  const def = DEFAULT_CONFIG.mail;
  const r = raw && typeof raw === 'object' ? raw : {};
  const port = Number(r.port);
  return {
    host: String(r.host || def.host).trim().slice(0, 100) || def.host,
    port: Number.isFinite(port) && port > 0 && port < 65536 ? Math.floor(port) : def.port,
    secure: r.secure !== undefined ? r.secure !== false : def.secure,
    username: String(r.username !== undefined ? r.username : def.username).trim().slice(0, 120),
    password: String(r.password || '').slice(0, 256),
    fromName: String(r.fromName !== undefined ? r.fromName : def.fromName).slice(0, 60),
    to: String(r.to !== undefined ? r.to : def.to).trim().slice(0, 120),
    fallbackTo: String(r.fallbackTo !== undefined ? r.fallbackTo : def.fallbackTo).trim().slice(0, 120),
    publicUrl: String(r.publicUrl !== undefined ? r.publicUrl : def.publicUrl).trim().replace(/\/+$/, '').slice(0, 200)
  };
}

function normalizeContactValue(type, raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (type === 'phone') {
    const digits = value.replace(/\D/g, '');
    return digits.length >= 6 && digits.length <= 15 ? digits : '';
  }
  const qq = normalizeUin(value);
  return qq && qq.length >= 5 && qq.length <= 15 ? qq : '';
}

function normalizeBanRequest(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const uin = normalizeUin(raw.uin);
  if (!uin) return null;
  const contactType = raw.contactType === 'phone' ? 'phone' : 'qq';
  const contactValue = normalizeContactValue(contactType, raw.contactValue);
  if (!contactValue) return null;
  const status = ['pending', 'approved', 'rejected'].indexOf(raw.status) >= 0 ? raw.status : 'pending';
  const now = Date.now();
  return {
    id: String(raw.id || '').trim().slice(0, 32) || randomId(),
    token: String(raw.token || '').trim().slice(0, 128) || crypto.randomBytes(24).toString('hex'),
    type: raw.type === 'unban' ? 'unban' : 'ban',
    uin: uin,
    reason: String(raw.reason || '').slice(0, 200),
    contactType: contactType,
    contactValue: contactValue,
    status: status,
    createdAt: Number(raw.createdAt) || now,
    reviewedAt: Number(raw.reviewedAt) || 0,
    emailSent: raw.emailSent === true,
    emailTo: String(raw.emailTo || '').slice(0, 120),
    emailError: String(raw.emailError || '').slice(0, 300),
    baseUrl: String(raw.baseUrl || '').slice(0, 200)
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

function allowBanRequest(ip) {
  const now = Date.now();
  const rec = banReqHits.get(ip);
  if (!rec || rec.resetAt <= now) {
    banReqHits.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    return true;
  }
  if (rec.count >= 10) return false;
  rec.count++;
  return true;
}

function sessionCookie(token) {
  return 'hyol_admin=' + token + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + Math.floor(SESSION_TTL / 1000);
}


// A new process starts a new revision, so reconnecting clients also refresh after a restart.
let eventTimer = null;
function armEventTimer() {
  if (!config.schedules.length) {
    if (eventTimer) clearTimeout(eventTimer);
    eventTimer = null;
    return;
  }
  if (eventTimer) return;
  const now = Date.now();
  eventTimer = setTimeout(() => {
    eventTimer = null;
    syncEvent();
    armEventTimer();
  }, eventSchedule.nextMidnight(now) - now);
  eventTimer.unref();
}

function commitEvent(result, action, req) {
  if (result.error) return result;
  const { patch } = result;
  if (!patch) return null;
  const previous = config.eventKey;
  if (!saveConfig({ ...config, ...patch })) return { status: 500, error: '保存失败' };
  Object.assign(config, patch);
  const { eventKey, schedules, scheduleVersion } = config;
  if (patch.schedules) armEventTimer();
  if (previous !== eventKey) publishChange({ eventKey });
  const detail = { previous, eventKey };
  if (patch.schedules) Object.assign(detail, { schedules, scheduleVersion });
  audit('event-' + action, detail, req);
  return null;
}

function syncEvent(now = Date.now()) {
  if (!config.schedules.length && !config.scheduledEventId) return null;
  return commitEvent(eventSchedule.reconcile(config, now), 'sync');
}

function adminEvent(req, res, body) {
  // POST 在收完请求体后再取时间和校验快照，避免跨零点或并发提交覆盖新状态。
  const now = Date.now();
  let failure = syncEvent(now);
  if (!failure && body) failure = commitEvent(eventSchedule.change(config, body, now), body.action, req);
  const { eventKey, schedules, scheduleVersion } = config;
  const snapshot = { ok: !failure, eventKey, schedules, scheduleVersion };
  if (failure) return send(res, failure.status, { ...snapshot, error: failure.error });
  return send(res, 200, snapshot);
}

let newsVersion = randomId();
const subscribers = new Set();
function publishChange(change) {
  const message = 'data: ' + JSON.stringify(change) + '\n\n';
  for (const res of subscribers) {
    if (!res.write(message)) res.destroy();
  }
}
function newsChanged() {
  newsVersion = randomId();
  publishChange({ newsVersion });
}
function subscribeLauncher(res) {
  if (subscribers.size >= 2000) return send(res, 503, { ok: false });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
    'Access-Control-Allow-Origin': '*', 'X-Accel-Buffering': 'no'
  });
  subscribers.add(res);
  res.on('close', () => subscribers.delete(res));
  res.on('error', () => res.destroy());
  res.write('retry: 5000\ndata: ' + JSON.stringify({ bannerId: config.bannerId, newsVersion, eventKey: config.eventKey }) + '\n\n');
}
setInterval(() => {
  syncEvent();
  for (const res of subscribers) {
    if (!res.write(': keepalive\n\n')) res.destroy();
  }
}, 25000).unref();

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

// ---------- 禁用申请 / 解禁申请 + 邮件审批 ----------
function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}

function publicMailConfig() {
  const m = config.mail || {};
  return {
    host: m.host || '',
    port: m.port || 465,
    secure: m.secure !== false,
    username: m.username || '',
    fromName: m.fromName || '',
    to: m.to || '',
    fallbackTo: m.fallbackTo || '',
    publicUrl: m.publicUrl || '',
    passwordSet: !!(m.password && String(m.password).length)
  };
}

function mailConfigured() {
  const m = config.mail || {};
  return !!(m.host && m.username && m.password && m.to);
}

function encodeMailHeader(text) {
  return '=?UTF-8?B?' + Buffer.from(String(text || ''), 'utf8').toString('base64') + '?=';
}

function buildMimeMessage(cfg, to, subject, html) {
  const fromName = cfg.fromName ? encodeMailHeader(cfg.fromName) + ' ' : '';
  const b64 = Buffer.from(String(html || ''), 'utf8').toString('base64')
    .replace(/.{1,76}/g, '$&\r\n').replace(/\r\n$/, '');
  return [
    'From: ' + fromName + '<' + cfg.username + '>',
    'To: <' + to + '>',
    'Subject: ' + encodeMailHeader(subject),
    'Date: ' + new Date().toUTCString(),
    'Message-ID: <' + randomId() + '@' + (cfg.host || 'localhost') + '>',
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64
  ].join('\r\n');
}

// 极简 SMTP 客户端：不依赖第三方包，支持 465 SSL/TLS 与普通 TCP。
function sendSmtpMail(cfg, to, subject, html) {
  return new Promise((resolve, reject) => {
    const host = cfg.host;
    const port = Number(cfg.port) || 465;
    const secure = cfg.secure !== false;
    let socket = null;
    let buffer = '';
    let responseLines = [];
    const queued = [];
    let pending = null;
    let finished = false;
    let timer = null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      try { if (socket) socket.destroy(); } catch (e) { /* ignore */ }
    };
    const fail = (err) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const succeed = (value) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(value);
    };
    const onData = (chunk) => {
      if (finished) return;
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        responseLines.push(line);
        if (/^\d{3} /.test(line)) {
          const response = { code: parseInt(line.slice(0, 3), 10), text: responseLines.join('\n') };
          responseLines = [];
          if (pending) {
            const p = pending;
            pending = null;
            p.resolve(response);
          } else {
            queued.push(response);
          }
        }
      }
    };
    const waitResponse = () => {
      if (queued.length) return Promise.resolve(queued.shift());
      return new Promise((resolveWait, rejectWait) => {
        pending = { resolve: resolveWait, reject: rejectWait };
      });
    };
    const expect = async (codes, label) => {
      const r = await waitResponse();
      if (codes.indexOf(r.code) < 0) throw new Error((label || 'SMTP') + '失败：' + r.text);
      return r;
    };
    const command = async (line, codes) => {
      socket.write(line + '\r\n');
      return expect(codes, line.split(' ')[0]);
    };
    const attach = (sock) => {
      socket = sock;
      sock.setEncoding('utf8');
      sock.on('data', onData);
      sock.on('error', (e) => fail(e));
      sock.on('close', () => { if (!finished) fail(new Error('SMTP 连接已关闭')); });
    };

    timer = setTimeout(() => fail(new Error('SMTP 超时')), 20000);
    try {
      attach(secure
        ? tls.connect({ host: host, port: port, servername: host })
        : net.connect({ host: host, port: port }));
    } catch (e) {
      fail(e);
      return;
    }

    (async () => {
      await expect([220], '连接邮件服务器');
      await command('EHLO localhost', [250]);
      await command('AUTH LOGIN', [334]);
      await command(Buffer.from(cfg.username, 'utf8').toString('base64'), [334]);
      await command(Buffer.from(cfg.password, 'utf8').toString('base64'), [235]);
      await command('MAIL FROM:<' + cfg.username + '>', [250]);
      await command('RCPT TO:<' + to + '>', [250, 251]);
      await command('DATA', [354]);
      socket.write(buildMimeMessage(cfg, to, subject, html) + '\r\n.\r\n');
      await expect([250], '发送邮件正文');
      try { socket.write('QUIT\r\n'); } catch (e) { /* ignore */ }
      succeed({ to: to });
    })().catch(fail);
  });
}

async function sendNotificationMail(subject, html) {
  if (!mailConfigured()) {
    return { ok: false, to: '', fallbackUsed: false, error: '尚未配置 SMTP 授权码 / 发件邮箱 / 收件邮箱' };
  }
  const cfg = config.mail;
  const targets = [];
  if (cfg.to) targets.push(cfg.to);
  if (cfg.fallbackTo && cfg.fallbackTo !== cfg.to) targets.push(cfg.fallbackTo);
  let lastError = '';
  for (let i = 0; i < targets.length; i++) {
    try {
      await sendSmtpMail(cfg, targets[i], subject, html);
      return { ok: true, to: targets[i], fallbackUsed: i > 0, error: '' };
    } catch (e) {
      lastError = (e && e.message) || String(e);
    }
  }
  return { ok: false, to: targets[0] || '', fallbackUsed: false, error: lastError || '发送失败' };
}

function requestBaseUrl(req) {
  const configured = String((config.mail && config.mail.publicUrl) || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const host = req && req.headers && req.headers.host
    ? String(req.headers.host)
    : ('49.235.142.253:' + DEFAULT_PORT);
  return 'http://' + host;
}

function findBanRequestByToken(token) {
  const key = String(token || '').trim();
  if (!key) return null;
  return config.banRequests.find((r) => r.token === key) || null;
}

function findLatestBanRequest(uin) {
  const list = config.banRequests.filter((r) => r.type === 'ban' && r.uin === uin && r.status !== 'rejected')
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return list[0] || null;
}

function buildRequestEmailHtml(req, baseUrl) {
  const typeLabel = req.type === 'unban' ? '申请解禁' : '申请禁用';
  const contactLabel = req.contactType === 'phone' ? '联系电话' : '联系QQ';
  const reviewUrl = String(baseUrl || '').replace(/\/+$/, '') + '/ban-review?token=' + encodeURIComponent(req.token);
  const created = new Date(req.createdAt || Date.now()).toLocaleString('zh-CN', { hour12: false });
  return '<div style="font-family:Microsoft YaHei,Arial,sans-serif;line-height:1.8;color:#1e293b;">' +
    '<h2 style="color:#0f766e;margin:0 0 12px;">火影忍者启动器 · ' + typeLabel + '</h2>' +
    '<p style="margin:4px 0;"><b>QQ 账号：</b>' + escapeHtml(req.uin) + '</p>' +
    '<p style="margin:4px 0;"><b>原因：</b>' + escapeHtml(req.reason || '（未填写）') + '</p>' +
    '<p style="margin:4px 0;"><b>本人联系方式：</b>' + contactLabel + ' ' + escapeHtml(req.contactValue) + '</p>' +
    '<p style="margin:4px 0;"><b>申请时间：</b>' + escapeHtml(created) + '</p>' +
    '<p style="margin:18px 0 10px;">点击下方按钮打开审批页面，可直接选择「通过」或「拒绝」：</p>' +
    '<p style="margin:12px 0;"><a href="' + escapeHtml(reviewUrl) + '" ' +
    'style="display:inline-block;padding:10px 20px;background:#14b8a6;color:#fff;text-decoration:none;border-radius:8px;font-weight:bold;">打开审批页面</a></p>' +
    '<p style="margin:8px 0;font-size:12px;color:#64748b;word-break:break-all;">如果按钮无法打开，请复制此链接到浏览器：<br>' + escapeHtml(reviewUrl) + '</p>' +
    '</div>';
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
  return { fire: a.fire, mini: a.mini, clients: a.clients };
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
    }
    if (adminHtml) return sendHtml(res, 200, adminHtml);
    return sendHtml(res, 500, '<!DOCTYPE html><meta charset="utf-8"><h1>管理后台文件缺失</h1><p>index.html 未找到</p>');
  }
  if (req.method === 'GET' && p === '/index.html') {
    res.writeHead(302, { Location: '/admin' });
    return res.end();
  }

  // 旧子管理员禁用页已下线，统一走启动器申请 + 邮件审批
  if (req.method === 'GET' && (p === '/ban' || p === '/ban/')) {
    res.writeHead(302, { Location: '/admin' });
    return res.end();
  }

  if (req.method === 'GET' && (p === '/ban-review' || p === '/ban-review/')) {
    if (!reviewHtml) {
      try { reviewHtml = fs.readFileSync(REVIEW_FILE, 'utf8'); } catch (e) { reviewHtml = ''; }
    }
    if (reviewHtml) return sendHtml(res, 200, reviewHtml);
    return sendHtml(res, 500, '<!DOCTYPE html><meta charset="utf-8"><h1>审批页面文件缺失</h1><p>ban-review.html 未找到</p>');
  }

  // 启动器弹窗提交禁用/解禁申请（公开接口，邮件审批）
  if (req.method === 'GET' && p === '/api/ban/request/info') {
    const token = String(u.searchParams.get('token') || '').trim();
    const r = findBanRequestByToken(token);
    if (!r) return send(res, 404, { ok: false, error: '审批链接无效或已不存在' });
    return send(res, 200, {
      ok: true,
      request: {
        id: r.id,
        type: r.type,
        uin: r.uin,
        reason: r.reason,
        contactType: r.contactType,
        contactValue: r.contactValue,
        status: r.status,
        createdAt: r.createdAt,
        reviewedAt: r.reviewedAt
      }
    });
  }

  if (req.method === 'POST' && p === '/api/ban/request') {
    const ip = clientIp(req);
    if (!allowBanRequest(ip)) return send(res, 429, { ok: false, error: '提交过于频繁，请稍后再试' });
    return readJsonBody(req, res, async (data) => {
      try {
        const type = data.type === 'unban' ? 'unban' : 'ban';
        const uin = normalizeUin(data.uin);
        if (!uin) return send(res, 400, { ok: false, error: 'QQ 号无效' });
        const reason = String(data.reason || '').trim().slice(0, 200);
        if (type === 'ban' && !reason) return send(res, 400, { ok: false, error: '请填写禁用原因' });
        const contactType = data.contactType === 'phone' ? 'phone' : 'qq';
        const contactValue = normalizeContactValue(contactType, data.contactValue);
        if (!contactValue) {
          return send(res, 400, { ok: false, error: contactType === 'phone' ? '请填写有效联系电话' : '请填写有效联系QQ' });
        }

        const pending = config.banRequests.find((r) => r.uin === uin && r.type === type && r.status === 'pending');
        if (pending) {
          return send(res, 409, { ok: false, error: type === 'ban' ? '该账号已有待审批的禁用申请' : '该账号已有待审批的解禁申请' });
        }
        const active = activeBlockEntries().some((e) => e.uin === uin);
        if (type === 'ban') {
          if (active) return send(res, 409, { ok: false, error: '该账号当前已被禁用，无需重复申请' });
        } else {
          if (!active) return send(res, 400, { ok: false, error: '该账号当前未被禁用' });
          const orig = findLatestBanRequest(uin);
          if (!orig) return send(res, 400, { ok: false, error: '未找到该账号的禁用申请记录，无法核对联系方式' });
          if (orig.contactType !== contactType || orig.contactValue !== contactValue) {
            return send(res, 400, { ok: false, error: '联系方式需与申请禁用时填写的一致' });
          }
        }

        const baseUrl = requestBaseUrl(req);
        const now = Date.now();
        const reqEntry = normalizeBanRequest({
          id: randomId(),
          token: crypto.randomBytes(24).toString('hex'),
          type: type,
          uin: uin,
          reason: reason,
          contactType: contactType,
          contactValue: contactValue,
          status: 'pending',
          createdAt: now,
          baseUrl: baseUrl
        });
        if (!reqEntry) return send(res, 400, { ok: false, error: '申请内容无效' });
        config.banRequests.push(reqEntry);
        if (config.banRequests.length > MAX_BAN_REQUESTS) {
          config.banRequests = config.banRequests.slice(-MAX_BAN_REQUESTS);
        }
        if (!saveConfig()) return send(res, 500, { ok: false, error: '保存申请失败' });

        const subject = '【火影启动器】' + (type === 'ban' ? '禁用申请' : '解禁申请') + ' - QQ ' + uin;
        const html = buildRequestEmailHtml(reqEntry, baseUrl);
        const mailResult = await sendNotificationMail(subject, html);
        if (!mailResult.ok) {
          config.banRequests = config.banRequests.filter((r) => r.id !== reqEntry.id);
          saveConfig();
          return send(res, 502, { ok: false, error: '通知邮件发送失败：' + (mailResult.error || '未知错误') });
        }
        reqEntry.emailSent = true;
        reqEntry.emailTo = mailResult.to || '';
        reqEntry.emailError = '';
        saveConfig();
        audit('ban-request', {
          id: reqEntry.id, uin: uin, type: type,
          emailTo: mailResult.to, fallbackUsed: mailResult.fallbackUsed
        }, req);
        return send(res, 200, {
          ok: true, id: reqEntry.id, type: type, uin: uin,
          emailSent: true, emailTo: mailResult.to, fallbackUsed: mailResult.fallbackUsed
        });
      } catch (e) {
        return send(res, 500, { ok: false, error: (e && e.message) || String(e) });
      }
    });
  }

  if (req.method === 'POST' && p === '/api/ban/request/decision') {
    return readJsonBody(req, res, (data) => {
      const token = String(data.token || '').trim();
      const r = findBanRequestByToken(token);
      if (!r) return send(res, 404, { ok: false, error: '审批链接无效或已不存在' });
      if (r.status !== 'pending') {
        return send(res, 409, { ok: false, error: '该申请已处理', status: r.status });
      }
      const decision = String(data.decision || '');
      if (decision !== 'approve' && decision !== 'reject') {
        return send(res, 400, { ok: false, error: '无效的审批操作' });
      }
      if (decision === 'approve') {
        if (r.type === 'ban') {
          const existing = config.blocklist.find((e) => e.uin === r.uin);
          const result = upsertBlockEntry({
            uin: r.uin,
            reason: r.reason,
            expiresAt: 0,
            enabled: true,
            purgeCredential: existing ? existing.purgeCredential === true : false
          });
          if (!result.ok) return send(res, 500, { ok: false, error: result.error || '保存封禁失败' });
          addBanLog({
            uin: r.uin, reason: r.reason, expiresAt: 0, duration: '永久',
            action: 'ban', operatorType: 'admin', operatorName: '邮件审批'
          });
        } else {
          const result = deleteBlockEntry(r.uin);
          if (!result.ok) return send(res, 500, { ok: false, error: result.error || '保存解禁失败' });
          addBanLog({
            uin: r.uin, reason: r.reason || '', expiresAt: 0, duration: '解除',
            action: 'unban', operatorType: 'admin', operatorName: '邮件审批'
          });
        }
      }
      r.status = decision === 'approve' ? 'approved' : 'rejected';
      r.reviewedAt = Date.now();
      if (!saveConfig()) return send(res, 500, { ok: false, error: '保存审批结果失败' });
      audit('ban-request-decision', { id: r.id, uin: r.uin, type: r.type, decision: decision }, req);
      return send(res, 200, {
        ok: true, status: r.status, uin: r.uin, type: r.type, reviewedAt: r.reviewedAt
      });
    });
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

  if (req.method === 'GET' && p === '/api/launcher-events') {
    syncEvent();
    return subscribeLauncher(res);
  }

  if (p === '/api/admin/event') {
    if (!requireAdmin(req, res)) return;
    if (req.method === 'GET') return adminEvent(req, res);
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: '不支持的请求方式' });
    return readJsonBody(req, res, body => adminEvent(req, res, body));
  }

  if (req.method === 'GET' && p === '/api/admin/banners') syncEvent();
  if (p === '/api/admin/banners' || p === '/api/admin/banner-preview') {
    if (!requireAdmin(req, res)) return;
    if (req.method === 'GET' && p === '/api/admin/banner-preview') {
      const item = banners.get(u.searchParams.get('id'));
      if (!item) return send(res, 404, { ok: false });
      return sendBannerPreview(req, res, path.join(galleryDir, item.file));
    }
    if (req.method === 'GET') {
      return send(res, 200, { ok: true, bannerId: config.bannerId, eventKey: config.eventKey,
        items: gallery.items.map(({ id, name, eventId }) => ({ id, name, eventId: eventId || '' })) });
    }
    if (req.method === 'POST' && p === '/api/admin/banners') {
      return readJsonBody(req, res, data => {
        const item = banners.get(data.bannerId);
        if (item && item.eventId) {
          return send(res, 400, { ok: false, error: '节日主图请通过活动发放' });
        }
        if (!item || !fs.existsSync(path.join(galleryDir, item.file))) {
          return send(res, 400, { ok: false, error: '主图不存在' });
        }
        const previous = config.bannerId;
        config.bannerId = item.id;
        if (!saveConfig()) {
          config.bannerId = previous;
          return send(res, 500, { ok: false, error: '保存失败' });
        }
        publishChange({ bannerId: item.id });
        audit('banner-change', { id: item.id }, req);
        return send(res, 200, { ok: true, bannerId: item.id });
      });
    }
  }

  if (req.method === 'GET' && p === '/api/announcements') {
    const list = publicAnnouncements().map((a) => ({
      id: a.id,
      type: a.type,
      title: a.title,
      content: a.content,
      createdAt: a.createdAt
    }));
    return send(res, 200, { ok: true, announcements: list, newsVersion });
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
      const existing = id ? config.announcements.find((a) => a.id === id) : null;
      const entry = normalizeAnnouncement({
        id: existing && existing.id,
        type: data.type === undefined && existing ? existing.type : data.type,
        title, content, enabled: data.enabled,
        createdAt: existing ? existing.createdAt : now,
        updatedAt: now
      });
      if (!entry) return send(res, 400, { ok: false, error: '资讯内容无效' });
      const previous = config.announcements;
      config.announcements = existing
        ? previous.map(item => item === existing ? entry : item)
        : previous.concat(entry).slice(-MAX_ANNOUNCEMENTS);
      if (!saveConfig()) {
        config.announcements = previous;
        return send(res, 500, { ok: false, error: '保存失败' });
      }
      newsChanged();
      audit('announcement-upsert', { id: entry.id }, req);
      return send(res, 200, { ok: true, announcement: entry });
    });
  }

  if (req.method === 'POST' && p === '/api/admin/announcements/delete') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, (data) => {
      const id = String(data.id || '').trim();
      const previous = config.announcements;
      config.announcements = previous.filter((a) => a.id !== id);
      const removed = config.announcements.length !== previous.length;
      if (!saveConfig()) {
        config.announcements = previous;
        return send(res, 500, { ok: false, error: '保存失败' });
      }
      if (removed) newsChanged();
      audit('announcement-delete', { id: id }, req);
      return send(res, 200, { ok: true, removed: removed });
    });
  }

  if (req.method === 'GET' && p === '/api/admin/banlogs') {
    if (!requireAdmin(req, res)) return;
    const limit = Math.max(1, Math.min(1000, Number(u.searchParams.get('limit')) || 300));
    const list = config.banLogs.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
    return send(res, 200, { ok: true, logs: list });
  }

  if (req.method === 'GET' && p === '/api/admin/banrequests') {
    if (!requireAdmin(req, res)) return;
    const limit = Math.max(1, Math.min(500, Number(u.searchParams.get('limit')) || 200));
    const list = config.banRequests.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, limit)
      .map((r) => {
        const copy = Object.assign({}, r);
        delete copy.token;
        return copy;
      });
    return send(res, 200, { ok: true, requests: list });
  }

  if (req.method === 'GET' && p === '/api/admin/mail') {
    if (!requireAdmin(req, res)) return;
    return send(res, 200, { ok: true, mail: publicMailConfig() });
  }

  if (req.method === 'POST' && p === '/api/admin/mail') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, (data) => {
      const cur = config.mail || normalizeMailConfig({});
      const next = normalizeMailConfig({
        host: data.host !== undefined ? data.host : cur.host,
        port: data.port !== undefined ? data.port : cur.port,
        secure: data.secure !== undefined ? data.secure !== false : cur.secure,
        username: data.username !== undefined ? data.username : cur.username,
        password: data.password ? String(data.password) : (data.clearPassword ? '' : cur.password),
        fromName: data.fromName !== undefined ? data.fromName : cur.fromName,
        to: data.to !== undefined ? data.to : cur.to,
        fallbackTo: data.fallbackTo !== undefined ? data.fallbackTo : cur.fallbackTo,
        publicUrl: data.publicUrl !== undefined ? data.publicUrl : cur.publicUrl
      });
      config.mail = next;
      if (!saveConfig()) return send(res, 500, { ok: false, error: '保存失败' });
      audit('mail-save', { host: next.host, to: next.to, fallbackTo: next.fallbackTo }, req);
      return send(res, 200, { ok: true, mail: publicMailConfig() });
    });
  }

  if (req.method === 'POST' && p === '/api/admin/mail/test') {
    if (!requireAdmin(req, res)) return;
    return readJsonBody(req, res, async () => {
      try {
        const result = await sendNotificationMail(
          '【火影启动器】SMTP 测试邮件',
          '<div style="font-family:Microsoft YaHei,Arial,sans-serif;line-height:1.8;color:#1e293b;">' +
          '<h2 style="color:#0f766e;">SMTP 配置测试成功</h2>' +
          '<p>这是一封来自火影忍者启动器管理后台的测试邮件。</p>' +
          '<p>禁用 / 解禁申请通知将发送到该邮箱，邮件内链接可直接审批。</p></div>'
        );
        if (!result.ok) return send(res, 502, { ok: false, error: result.error || '发送失败' });
        audit('mail-test', { to: result.to, fallbackUsed: result.fallbackUsed }, req);
        return send(res, 200, {
          ok: true, to: result.to, fallbackUsed: result.fallbackUsed
        });
      } catch (e) {
        return send(res, 500, { ok: false, error: (e && e.message) || String(e) });
      }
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

      syncEvent();
      return send(res, 200, Object.assign({ ok: true }, displayTotals(Date.now()), {
        clients: clients.size,
        versions: currentVersionCounts(),
        bannerId: config.bannerId, newsVersion, eventKey: eventSchedule.reportKey(config.eventKey, version),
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
  for (const res of subscribers) res.end();
  subscribers.clear();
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
  const port = actualPort || DEFAULT_PORT;
  return {
    running: !!server && !serverError,
    error: serverError,
    port: port,
    preferredPort: DEFAULT_PORT,
    dashboardUrl: 'http://127.0.0.1:' + port + '/',
    warning: '',
    clients: a.clients,
    fire: { actual: a.fire, display: a.fire },
    mini: { actual: a.mini, display: a.mini },
    versions: currentVersionCounts(),
    active10m: bucketSeen.size,
    historyCount: history.length,
    blocked: activeBlockEntries().length,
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
