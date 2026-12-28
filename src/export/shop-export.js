// shop-export.js —— 商城特惠抓包：解析 net-log 里的商城商品数据 + 从 CDP jsonl 取商品图标
//
// 协议（zone.huoying.qq.com，36 字节头 + Protobuf 载荷，下行 TEA 加密）：
//   1048608 请求：f1 = 商店ID（= 活动ID × 2），f2 = { f1: 0 商品列表 / 2 购物车 }
//   1048608 响应：f1 = 状态，f2 = { f1: 活动开始, f2: 活动结束 }，f3 × N = 商品对象
//     商品对象：f1 = 槽位，f2 = { f1: 物品ID, f2: 类型 }，
//               f3 = 每日限购 ×2，f4 = 已购数量，f7 = 折扣价 ×2，f9 = 货币类型，
//               f11 = 当日窗口开始，f12 = 当日窗口结束
//   199458  响应：f2 × N = 活动对象（f1 = 活动ID，f2 = 名称，f3 = 开始，f4 = 结束，f12 = 服务器当前时间）
//              商城特惠 = 800276
//
// 时间：全部按 UTC+8 换算，不依赖本机时区。当日窗口固定 05:00 ~ 次日 04:59:59（每日 05:00 刷新限购）。
const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');
const crypto = require('crypto');
const readline = require('readline');
const { extractGameStream, waitForNetlog, frames, dec, pb } = require('./export');

const CMD_SHOP = 1048608;
const CMD_ACTIVITY = 199458;
const SHOP_ACTIVITY_ID = 800276;
const SHOP_ACTIVITY_NAME = '商城特惠';
const TZ_OFFSET = 8 * 3600;      // UTC+8
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const CURRENCY = { 1: '点券' };

const ICON_RE = /\/assets\/bag\/item\/(\d+)\.(png|jpg|jpeg|gif|webp)/i;
const SKILL_ICON_RE = /res\.huoying\.qq\.com\/(NarutoBeta[^/]+)\/assets\/skill\/([^/]*)\/(\d+)\.(png|jpg|jpeg|gif|webp)/i;

// 已确认的物品名称（2026-11-06 抓包与游戏内截屏逐条核对）。
// 协议里不带名称，这里只是本地种子；新物品会在 shop-item-names.json 里留空待补。
const NAME_SEED = {
  20400446: '蝎[绯流琥]碎片',
  20400420: '机甲鸣人碎片',
  20400387: '佐井[泳装]碎片',
  20400372: '宇智波带土[忍界大战]碎片',
  20400339: '阿斯玛[夏装]碎片',
  20400458: '鬼灯幻月[泳装]碎片',
  10190903: '秘卷残页',
  10190904: '真言合剂',
  10190651: '试验礼包',
  10190119: '洞穴密钥礼包',
  10190045: '洗炼保护礼包',
  10190044: '洗炼礼包',
  10190256: '宝具精粹礼包',
  10190519: '羁绊手札任选包',
  10190830: '高级试验礼袋',
  10190248: '幸运钥匙包'
};

// 碎片物品 ID → 忍者 ID。
// 图鉴（config/archives/item1.pkg）里缺了少数新形态，按名字查不到，这里用抓包里
// 「悬停时客户端请求的头像/技能图标」反推出来的对应关系兜底（可在
// %APPDATA%\naruto-online-launcher\shop-ninja-map.json 里自行补充，优先级更高）。
const NINJA_ID_SEED = {
  20400387: 11005651,   // 佐井[泳装]       → 头像 head_176_68/11005651.png + 技能 2100565x.png
  20400372: 11006041,   // 宇智波带土[忍界大战] → 头像 head_176_68/11006041.png + 技能 2100604x.png
  20400475: 11016511,   // 神秘面具男[忍者之路] → 头像 head_176_68/11016511.png
  20400352: 11003321,   // 千手柱间[新春]      → 头像 head_176_68/11003321.png
  20400404: 11002441,   // 猿飞日斩[新春]      → 头像 head_176_68/11002441.png
  // 形态记录 ID 不一定是 11 开头，下面两条已用 2026-11-10 抓包截图逐技能核对
  20400321: 11007111,   // 大野木[五影会谈]：尘遁·原界剥离 / 岩石攻击 / 土遁·加重岩 / 土遁·轻重岩 / 老当益壮
  20400354: 77731501,   // 艾[四代雷影·和服]：义雷沉怒雷斧 / 雷虐水平千代舞 / 雷遁·雷我爆弹 / 雷遁护体 / 协同作战
  20400383: 11006051,   // 宇智波带土[暴走]：神威·虚空转移 / 神威·下劈 / 木遁·地狱之乱 / 木遁·扦插之术 / 神威·暴走
  20400323: 11001351    // 我爱罗[西装]：沙瀑大葬 / 沙之盾 / 沙瀑送葬 / 沙之铠 / 气魄感化
};

const g = (f, n) => { for (const [fn, v] of f) if (fn === n) return v; return undefined; };
const ga = (f, n) => f.filter(([fn]) => fn === n).map(([, v]) => v);
const isNum = (v) => typeof v === 'number';

// ---------- 时间 ----------
function fmtTime(sec) {
  if (!isNum(sec) || sec <= 0) return '';
  const d = new Date(sec * 1000 + TZ_OFFSET * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds());
}

function weekdayOf(sec) {
  if (!isNum(sec) || sec <= 0) return '';
  return WEEK[new Date(sec * 1000 + TZ_OFFSET * 1000).getUTCDay()];
}

function fmtTimeW(sec) {
  const t = fmtTime(sec);
  return t ? t + '（' + weekdayOf(sec) + '）' : '';
}

function daysBetween(a, b) {
  if (!isNum(a) || !isNum(b) || b <= a) return null;
  return Math.round((b - a + 1) / 86400);
}

// ---------- 载荷解码 ----------
function safePb(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  try {
    const f = pb(buf);
    return f && f.length ? f : null;
  } catch (e) {
    return null;
  }
}

// 打分：可读子结构越多越像真的 protobuf（密文误判成明文的概率很低）
function pbScore(fields) {
  if (!fields) return -1;
  let s = 0;
  for (const [, v] of fields) {
    if (typeof v === 'number') { s += 1; continue; }
    if (!Buffer.isBuffer(v)) continue;
    const sub = safePb(v);
    if (sub && sub.length >= 2) s += 2 + sub.length;
    else s += 0.5;
  }
  return s;
}

// 同一帧可能是明文，也可能是 TEA 密文（type=3 也会出现密文），两边都试取更像的那个
function decodeFrame(payload) {
  let enc = null;
  try {
    const buf = dec(0, payload);     // export.js 的 dec(cmd, p) 里 cmd 未使用，传 0 即可
    if (buf) enc = safePb(buf);
  } catch (e) { enc = null; }
  const plain = safePb(payload);
  const a = pbScore(plain);
  const b = pbScore(enc);
  if (b > a && enc) return { kind: 'tea', fields: enc };
  if (plain) return { kind: 'plain', fields: plain };
  return { kind: 'none', fields: null };
}

// ---------- 解析 ----------
function parseRange(buf) {
  const f = safePb(buf);
  if (!f) return null;
  const start = g(f, 1), end = g(f, 2);
  if (!isNum(start) || !isNum(end)) return null;
  return { start, end };
}

function parseItem(buf) {
  const f = safePb(buf);
  if (!f) return null;
  const goods = g(f, 2);
  const gf = Buffer.isBuffer(goods) ? safePb(goods) : null;
  if (!gf) return null;
  const itemId = g(gf, 1);
  if (!isNum(itemId)) return null;

  const rawLimit = g(f, 3);
  const rawPrice = g(f, 7);
  const bought = g(f, 4);

  return {
    slot: isNum(g(f, 1)) ? g(f, 1) : null,
    itemId,
    itemType: g(gf, 2),
    dailyLimit: isNum(rawLimit) ? Math.round(rawLimit / 2) : null,
    bought: isNum(bought) ? bought : 0,
    price: isNum(rawPrice) ? Math.round(rawPrice / 2) : null,
    currency: g(f, 9),
    start: isNum(g(f, 11)) ? g(f, 11) : null,
    end: isNum(g(f, 12)) ? g(f, 12) : null,
    rawLimit: isNum(rawLimit) ? rawLimit : null,
    rawPrice: isNum(rawPrice) ? rawPrice : null
  };
}

function remainingOf(item) {
  if (!isNum(item.dailyLimit)) return null;
  return Math.max(0, item.dailyLimit - (item.bought || 0));
}

// RX 里所有 1048608 响应；只保留商品列表非空的那几条（购物车响应 f3 为空）
function parseShop(rx) {
  const responses = [];
  for (const [cmd, payload] of frames(rx)) {
    if (cmd !== CMD_SHOP) continue;
    const d = decodeFrame(payload);
    if (!d.fields) continue;
    // f3 是一整块「重复 f2」的容器；空购物车响应里 f3 长度为 0
    const rawList = ga(d.fields, 3).filter((v) => Buffer.isBuffer(v) && v.length);
    let items = [];
    for (const raw of rawList) {
      const container = safePb(raw);
      if (!container) continue;
      items = items.concat(ga(container, 2).map(parseItem).filter(Boolean));
    }
    if (!items.length) continue;
    responses.push({ range: parseRange(g(d.fields, 2)), items });
  }
  if (!responses.length) return null;
  // 一次打开商城可能有多条 1048608 响应（例如先刷新单个槽位、再返回整页）。
  // 不能只用最后一条，否则会丢商品；按槽位合并，后到的覆盖先到的。
  const merged = new Map();
  for (const r of responses) {
    for (const it of r.items) {
      const key = isNum(it.slot) ? 's' + it.slot : 'i' + it.itemId;
      merged.set(key, it);
    }
  }
  const items = [...merged.values()].sort((a, b) => (a.slot || 0) - (b.slot || 0));
  return { responses, last: responses[responses.length - 1], items };
}

// 199458 里的商城特惠活动（拿不到不报错）
function parseActivity(rx) {
  for (const [cmd, payload] of frames(rx)) {
    if (cmd !== CMD_ACTIVITY) continue;
    const d = decodeFrame(payload);
    if (!d.fields) continue;
    for (const v of ga(d.fields, 2)) {
      const f = Buffer.isBuffer(v) ? safePb(v) : null;
      if (!f) continue;
      if (g(f, 1) !== SHOP_ACTIVITY_ID) continue;
      const name = g(f, 2);
      return {
        id: SHOP_ACTIVITY_ID,
        name: Buffer.isBuffer(name) ? name.toString('utf8').trim() : '',
        start: isNum(g(f, 3)) ? g(f, 3) : null,
        end: isNum(g(f, 4)) ? g(f, 4) : null,
        serverNow: isNum(g(f, 12)) ? g(f, 12) : null
      };
    }
  }
  return null;
}

// ---------- 名称缓存 ----------
function namesFile(userData) {
  return path.join(userData, 'shop-item-names.json');
}

function loadNames(userData) {
  let cached = {};
  try {
    const data = JSON.parse(fs.readFileSync(namesFile(userData), 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) cached = data;
  } catch (e) { /* 没有缓存就用种子 */ }
  return Object.assign({}, NAME_SEED, cached);
}

function saveNames(userData, names) {
  try {
    fs.writeFileSync(namesFile(userData), JSON.stringify(names, null, 2), 'utf8');
  } catch (e) { /* 写不进去不影响导出 */ }
}

function ninjaMapFile(userData) {
  return path.join(userData, 'shop-ninja-map.json');
}

function loadNinjaMap(userData) {
  let user = {};
  try {
    const data = JSON.parse(fs.readFileSync(ninjaMapFile(userData), 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) user = data;
  } catch (e) { /* 没有就只用种子 */ }
  return Object.assign({}, NINJA_ID_SEED, user);
}

function saveNinjaMap(userData, map) {
  try {
    // 只写用户自定义部分，种子留在代码里
    const user = {};
    for (const k of Object.keys(map)) if (String(map[k]) !== String(NINJA_ID_SEED[k])) user[k] = map[k];
    fs.writeFileSync(ninjaMapFile(userData), JSON.stringify(user, null, 2), 'utf8');
  } catch (e) { /* ignore */ }
}

// ---------- 图片 ----------
function findSessionJsonl(userData, netlogPath) {
  const dir = path.join(userData, 'captures');
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => /^http-.*\.jsonl$/.test(f)).map((f) => path.join(dir, f));
  } catch (e) {
    return null;
  }
  if (!files.length) return null;
  let start = 0;
  try {
    const st = fs.statSync(netlogPath);
    start = Math.min(st.birthtimeMs || st.mtimeMs, st.mtimeMs) - 10 * 60 * 1000;
  } catch (e) { /* ignore */ }
  const byNewest = (a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
  const session = files.filter((f) => fs.statSync(f).mtimeMs >= start).sort(byNewest);
  return session[0] || files.sort(byNewest)[0];
}

// 没有 http jsonl（被清理/丢失）时的兜底：从 res-cache 元数据里找资源版本目录。
// 优先 cfg-cache 里已经缓存过配置表的版本，其次按 Build 版本号从新到旧。
function resolveFallbackBuildDirs(userData, relPaths) {
  const dir = path.join(userData, 'res-cache');
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { return []; }
  const cfgKeys = new Set();
  try {
    for (const f of fs.readdirSync(cfgCacheDir(userData))) {
      if (/\.bin$/i.test(f)) cfgKeys.add(f.replace(/\.bin$/i, ''));
    }
  } catch (e) { /* 没有配置缓存也不要紧 */ }
  const map = new Map();
  for (const f of files) {
    if (!/\.json$/i.test(f)) continue;
    const meta = readJsonSafe(path.join(dir, f), null);
    if (!meta || typeof meta.build !== 'string' || !/^NarutoBeta/.test(meta.build)) continue;
    const cur = map.get(meta.build) || { build: meta.build, latestAt: 0 };
    cur.latestAt = Math.max(cur.latestAt, Number(meta.at) || 0);
    map.set(meta.build, cur);
  }
  const rels = (relPaths && relPaths.length) ? relPaths : [
    'config/bag/conf/CommonItemCFG.xml',
    'config/archives/item1.pkg',
    'config/archives/item2.pkg',
    'config/archives/item3.pkg'
  ];
  for (const info of map.values()) {
    info.cached = rels.some((rel) => cfgKeys.has(cacheKey(RES_BASE + info.build + '/' + rel)));
  }
  return [...map.values()]
    .sort((a, b) => (Number(b.cached) - Number(a.cached)) ||
      (buildRank(b.build) - buildRank(a.build)) ||
      (b.latestAt - a.latestAt))
    .map((x) => x.build)
    .slice(0, 8);
}

// 从本地 res-cache 元数据补物品图标：客户端有时直接从 Flash 侧缓存取图，不经过本次抓包请求。
async function loadLocalItemIcons(userData, idSet) {
  const out = new Map();
  const ids = new Set([...(idSet || [])].map(String));
  if (!ids.size) return out;
  const dir = path.join(userData, 'res-cache');
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { return out; }
  const cand = new Map();
  for (const f of files) {
    if (!/\.json$/i.test(f)) continue;
    const meta = readJsonSafe(path.join(dir, f), null);
    const pathname = meta && typeof meta.pathname === 'string' ? meta.pathname : '';
    if (!pathname) continue;
    const m = /\/assets\/bag\/item\/(\d+)\.(png|jpg|jpeg|gif|webp)$/i.exec(pathname);
    if (!m || !ids.has(m[1])) continue;
    const at = Number(meta.at) || 0;
    const prev = cand.get(m[1]);
    if (!prev || at >= prev.at) {
      cand.set(m[1], {
        key: f.replace(/\.json$/i, ''),
        ext: m[2].toLowerCase(),
        url: meta.url || '',
        at: at
      });
    }
  }
  for (const [id, info] of cand) {
    let buf = null;
    try {
      buf = fs.readFileSync(path.join(dir, info.key + '.bin'));
    } catch (e) { /* 缺二进制文件就尝试补下载 */ }
    if ((!buf || !buf.length) && info.url) {
      try {
        const got = await loadCached(userData, info.url, 6000);
        if (got.buf && got.buf.length) buf = got.buf;
      } catch (e) { /* ignore */ }
    }
    if (buf && buf.length) out.set(id, { buf: buf, ext: info.ext, url: info.url });
  }
  return out;
}

function httpsGetBuffer(url, referer, timeoutMs, depth) {
  const d = depth || 0;
  let req, response, redirected, finish, settled = false;
  const pending = new Promise((resolve) => {
    finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      req = https.get(url, {
        timeout: timeoutMs || 5000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.141 Safari/537.36',
          Referer: referer || 'https://game.huoying.qq.com/'
        }
      }, (res) => {
        response = res;
        if (settled) { res.resume(); return; }
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && d < 2) {
          res.resume();
          try {
            const next = new URL(res.headers.location, url).toString();
            redirected = httpsGetBuffer(next, referer, timeoutMs, d + 1);
            redirected.then(finish);
          } catch (e) { finish(null); }
          return;
        }
        if (res.statusCode !== 200) { res.resume(); return finish(null); }
        const chunks = [];
        res.on('data', (c) => { if (!settled) chunks.push(c); });
        res.on('end', () => finish(Buffer.concat(chunks)));
        res.on('error', () => finish(null));
        res.on('aborted', () => finish(null));
      });
    } catch (e) {
      return finish(null);
    }
    req.on('error', () => finish(null));
    req.on('timeout', () => { finish(null); try { req.destroy(); } catch (e) {} });
  });
  // Promise 结果仍是 Buffer/null；旧调用无需传参数或处理取消。
  pending.cancel = () => {
    if (settled) return;
    finish(null);
    if (redirected) redirected.cancel();
    try { if (response && response.destroy) response.destroy(); } catch (e) {}
    try { if (req) req.destroy(); } catch (e) {}
  };
  return pending;
}

// ---------- 配置表（名称 / 说明 / 图标 ID） ----------
// 物品名称与说明不在协议里，只在游戏的配置表中：
//   · 道具/礼包：config/bag/conf/CommonItemCFG.xml（明文 XML，字段 name / src / desc / extraDesc）
//     <src> 就是图标资源 ID —— 礼包共用 10100000，高级试验礼袋是 10100038
//   · 忍者碎片：config/archives/item1..3.pkg（zlib），记录里有「招募，升星XXX所需材料。」
const RES_BASE = 'https://res.huoying.qq.com/';
const BAG_CFG_RE = /res\.huoying\.qq\.com\/(NarutoBeta[^/]+)\/config\/bag\/conf\/CommonItemCFG\.cfg/;
const ENTRY_RE = /res\.huoying\.qq\.com\/(NarutoBeta[^/]+)\/entry\.swf/;
const ANY_BUILD_RE = /res\.huoying\.qq\.com\/(NarutoBeta[^/"]+)\//;

function inflateAny(buf) {
  if (!buf || !buf.length) return null;
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    try { return zlib.gunzipSync(buf); } catch (e) { /* fallthrough */ }
  }
  if (buf[0] === 0x78) {
    try { return zlib.inflateSync(buf); } catch (e) { /* fallthrough */ }
    try { return zlib.inflateRawSync(buf); } catch (e) { /* fallthrough */ }
  }
  return null;
}

// 从本会话 jsonl 里收集资源版本目录：装背包配置的目录优先，其次 entry.swf 目录，其余殿后
function resolveBuildDirs(jsonlPath) {
  return new Promise((resolve) => {
    const bag = [], entry = [], other = [];
    if (!jsonlPath || !fs.existsSync(jsonlPath)) return resolve([]);

    const rl = readline.createInterface({ input: fs.createReadStream(jsonlPath, 'utf8') });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const all = [];
      const push = (d) => { if (d && all.indexOf(d) < 0) all.push(d); };
      bag.forEach(push);
      entry.forEach(push);
      other.forEach(push);
      resolve(all.slice(0, 8));
    };

    rl.on('line', (line) => {
      if (!line || line.indexOf('NarutoBeta') < 0) return;
      let m = BAG_CFG_RE.exec(line);
      if (m) { bag.push(m[1]); return; }
      m = ENTRY_RE.exec(line);
      if (m) { entry.push(m[1]); return; }
      m = ANY_BUILD_RE.exec(line);
      if (m) other.push(m[1]);
    });
    rl.on('close', finish);
    rl.on('error', finish);
  });
}

// 每类配置文件在本会话里实际用的是哪个版本目录（资源目录逐个资源版本化，
// 光靠「前 8 个目录」会漏掉，比如 SkillExStateCFG 只在 NarutoBeta11.30Build301 里）
function resolveDirHints(jsonlPath) {
  return new Promise((resolve) => {
    const hints = {};
    if (!jsonlPath || !fs.existsSync(jsonlPath)) return resolve(hints);

    const rl = readline.createInterface({ input: fs.createReadStream(jsonlPath, 'utf8') });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(hints);
    };

    rl.on('line', (line) => {
      if (!line || line.indexOf('NarutoBeta') < 0 || line.indexOf('/config/') < 0) return;
      const m = /res\.huoying\.qq\.com\/(NarutoBeta[^/]+)\/(config\/[^"'?\s]+)/.exec(line);
      if (!m) return;
      if (!hints[m[2]]) hints[m[2]] = m[1];
    });
    rl.on('close', finish);
    rl.on('error', finish);
  });
}

// 悬停商品卡片时客户端会请求忍者头像 head_176_68/<忍者ID>.png，
// 用它可以在「图鉴里查不到名字」时反推碎片对应的忍者
function collectHeadNinjas(jsonlPath) {
  return new Promise((resolve) => {
    const ids = [];
    if (!jsonlPath || !fs.existsSync(jsonlPath)) return resolve(ids);
    const rl = readline.createInterface({ input: fs.createReadStream(jsonlPath, 'utf8') });
    rl.on('line', (line) => {
      if (!line || line.indexOf('head_176_68') < 0) return;
      const m = /head_176_68\/(\d+)\.png/.exec(line);
      if (m && ids.indexOf(m[1]) < 0) ids.push(m[1]);
    });
    rl.on('close', () => resolve(ids));
    rl.on('error', () => resolve(ids));
  });
}

// 按 label/加载尝试切请求段；只保留头像身份、图标顺序及请求位置，不存 body。
// 不完整段也必须留下：不能删掉它后让剩余段看起来恰好与商品对齐。
function collectHoverSegments(jsonlPath) {
  return new Promise((resolve) => {
    const sequences = [], contexts = new Map();
    let incomplete = false, segmentCount = 0, requestCount = 0, order = 0, input, rl, done = false;
    const finish = (failed) => {
      if (done) return;
      done = true; if (failed) incomplete = true;
      if (rl) rl.close();
      if (input) input.destroy();
      resolve({ sequences, incomplete });
    };
    const start = (ctx) => {
      if (sequences.length >= 128) { incomplete = true; return null; }
      const seq = { label: ctx.label, attempt: ++ctx.attempt, segments: [], invalid: false };
      ctx.sequence = seq; ctx.current = null; ctx.seen = new Map();
      sequences.push(seq); return seq;
    };
    if (!jsonlPath || !fs.existsSync(jsonlPath)) return finish(false);
    try {
      input = fs.createReadStream(jsonlPath, 'utf8');
      input.on('error', () => finish(true));
      rl = readline.createInterface({ input });
    } catch (e) { return finish(true); }
    rl.on('line', (line) => {
      if (done || incomplete || !line) return;
      let record;
      try { record = JSON.parse(line); } catch (e) { return; }
      if (!record || !['req', 'attach', 'detach', 'navigate', 'load'].includes(record.type) ||
          (record.label != null && typeof record.label !== 'string')) return;
      const label = record.label || '';
      if (label.length > 128) { incomplete = true; return; }
      let ctx = contexts.get(label);
      if (!ctx) {
        if (contexts.size >= 64) { incomplete = true; return; }
        ctx = { label, attempt: 0, loader: '', sequence: null, current: null, seen: new Map(), history: new Map() };
        contexts.set(label, ctx);
      }
      if (record.type !== 'req') { start(ctx); ctx.loader = ''; return; }
      if ((typeof record.id !== 'string' && typeof record.id !== 'number') || record.id === '' ||
          (typeof record.id === 'number' && !Number.isFinite(record.id))) return;
      const requestId = String(record.id);
      if (requestId.length > 128) { incomplete = true; return; }
      let url;
      if (typeof record.url !== 'string' || record.url.length > 4096) { incomplete = true; return; }
      try { url = new URL(record.url); } catch (e) { return; }
      if (!/^https?:$/.test(url.protocol)) return;
      const official = url.hostname === 'res.huoying.qq.com';
      const head = official && /\/assets\/battle\/role\/head_176_68\/(\d+)\.png$/i.exec(url.pathname);
      const skill = official && /\/assets\/skill\/[^/]*\/(\d+)\.(png|jpg|jpeg|gif|webp)$/i.exec(url.pathname);
      const boundary = record.resourceType === 'Document' || record.requestType === 'Document' ||
        (official && /\/(?:entry\.swf|resource\.cfg)$/i.test(url.pathname));
      if (!head && !skill && !boundary) return; // includes localhost redirect reqs
      const loader = record.loaderId != null ? String(record.loaderId) :
        record.attempt != null ? String(record.attempt) : '';
      if (loader.length > 128) { incomplete = true; return; }
      if (loader && loader !== ctx.loader) {
        if (ctx.sequence && ctx.sequence.segments.length) start(ctx);
        ctx.loader = loader;
      }
      const identity = url.origin + url.pathname;
      const previous = ctx.seen.get(requestId);
      if (previous && previous.identity === identity) {
        // 同一次请求的重复日志不计第二次悬停；跨头像段重新出现的旧请求
        // 不能静默丢弃，否则会掩盖额外/乱序的头像或技能证据。
        if (!boundary && ctx.sequence && (previous.segment !== ctx.current ||
            (head && ctx.current && ctx.current.skillIds.length))) ctx.sequence.invalid = true;
        return;
      }
      if (ctx.seen.has(requestId) && ctx.sequence) ctx.sequence.invalid = true;
      if (++requestCount > 4096) { incomplete = true; return; }
      if (boundary) start(ctx);
      else if (!ctx.sequence) start(ctx);
      if (incomplete) return;
      const priorAttempt = ctx.history.get(requestId);
      if (priorAttempt != null && priorAttempt !== ctx.attempt) {
        ctx.sequence.invalid = true; return; // old in-flight request after reload; never join attempts
      }
      ctx.history.set(requestId, ctx.attempt);
      ctx.seen.set(requestId, { identity, segment: ctx.current });
      if (boundary) return;
      if (head) {
        if (++segmentCount > 256) { incomplete = true; ctx.sequence.invalid = true; return; }
        ctx.current = { ninja: head[1], skillIds: [], requestId, order: order++ };
        ctx.sequence.segments.push(ctx.current);
        ctx.seen.get(requestId).segment = ctx.current;
      } else if (ctx.current) {
        if (ctx.current.skillIds.length >= 32) { ctx.sequence.invalid = true; return; }
        ctx.current.skillIds.push(skill[1]); order++;
      } else {
        // Skills before any head are evidence of an incomplete loading attempt.
        ctx.sequence.invalid = true;
      }
    });
    rl.on('close', () => finish(false));
    rl.on('error', () => finish(true));
  });
}

// 有条件的顺序证据，不是 HTTP 直接提供的物品→忍者关系。
// 所有段参与整序列校验；仅由可靠映射/图鉴锚点两侧包围且唯一对齐的缺项
// 才返回本次导出补全。不修改输入 ninjaOf，更不接触持久映射。
function resolveNinjasByHover(ctx) {
  const { fragIds, ninjaOf, reliableIds, capture, ninjaSkills, skills } = ctx;
  const assigned = new Map(), notes = [];
  const missing = fragIds.filter(id => {
    const info = ninjaOf.get(id);
    return !info || !Array.isArray(info.技能列表) || !info.技能列表.length;
  });
  if (!missing.length) return { assigned, notes };
  if (!capture || capture.incomplete || new Set(fragIds).size !== fragIds.length) {
    notes.push('悬停条件补全拒绝：元数据不完整或商品身份重复'); return { assigned, notes };
  }
  const candidates = [];
  const sameIcons = (list, ids) => list && list.length > 0 && list.length === ids.length &&
    list.every((block, i) => block.图标ID && String(block.图标ID) === String(ids[i]));
  for (const seq of capture.sequences || []) {
    if (!seq.segments.length) continue;
    const reject = (reason) => notes.push('悬停条件补全拒绝：label=' + seq.label + ' attempt=' + seq.attempt + '；' + reason);
    const segments = seq.segments;
    if (seq.invalid || segments.length !== fragIds.length) {
      reject('加载尝试不完整、额外头像或缺段（不删除不完整段）'); continue;
    }
    const ninjaIds = segments.map(seg => String(seg.ninja));
    if (new Set(ninjaIds).size !== ninjaIds.length ||
        ninjaIds.some(id => !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
      reject('头像身份无效或重复，无法唯一对齐'); continue;
    }
    const blocks = segments.map(seg => buildSkillBlocks(ninjaSkills.get(String(seg.ninja)), skills));
    if (segments.some((seg, i) => !sameIcons(blocks[i], seg.skillIds))) {
      reject('头像段与配置可见技能图标的数量/顺序不符'); continue;
    }
    const anchors = [];
    let conflict = false;
    fragIds.forEach((id, i) => {
      const info = ninjaOf.get(id);
      if (!info) return;
      // 连名称评分结果也必须全序列顺序一致，但不将弱推断升级为可靠锚点。
      if (String(info.忍者ID) !== ninjaIds[i]) { conflict = true; return; }
      if (reliableIds.has(id) && Array.isArray(info.技能列表) && info.技能列表.length) {
        const positions = ninjaIds.reduce((out, nid, j) => { if (nid === String(info.忍者ID)) out.push(j); return out; }, []);
        if (positions.length !== 1 || positions[0] !== i || !sameIcons(info.技能列表, segments[i].skillIds)) conflict = true;
        else anchors.push(i);
      }
    });
    if (conflict) { reject('已识别商品锚点不唯一、乱序或与配置证据矛盾'); continue; }
    if (anchors.length < 2) { reject('可靠的双侧锚点不足（名称评分不作可靠锚点）'); continue; }
    const fills = new Map(), evidence = [];
    for (const id of missing) {
      const i = fragIds.indexOf(id);
      const left = anchors.filter(pos => pos < i).pop(), right = anchors.find(pos => pos > i);
      if (left == null || right == null) { conflict = true; break; }
      // 整序列等长 + 每个已识别项顺序一致 + 唯一双侧锚点使 gap 仅有一次对齐；
      // 仅等长本身绝不触发映射，边界未知项不做排除法。
      fills.set(id, { ...(ninjaOf.get(id) || {}), 忍者ID: Number(ninjaIds[i]), 技能列表: blocks[i] });
      evidence.push(id + '→' + ninjaIds[i] + '；两侧锚点 ' + fragIds[left] + '→' + ninjaIds[left] +
        ' / ' + fragIds[right] + '→' + ninjaIds[right]);
    }
    if (conflict) { reject('未知项没有可靠双侧锚点包围'); continue; }
    candidates.push({ fills, seq, evidence });
  }
  if (candidates.length !== 1) {
    notes.push('悬停条件补全拒绝：可解释的 label/attempt 对齐数=' + candidates.length + '，必须唯一');
    return { assigned, notes };
  }
  const candidate = candidates[0];
  for (const [id, info] of candidate.fills) assigned.set(id, info);
  notes.push('悬停条件顺序补全：label=' + candidate.seq.label + ' attempt=' + candidate.seq.attempt +
    '；完整配置段与全序列唯一有序锚点一致；' + candidate.evidence.join('；') +
    '；以连续按商品顺序悬停为条件，非 HTTP 直接物品映射，非绝对关系；仅本次导出，不持久化');
  return { assigned, notes };
}

// 名字查不到的碎片：用「头像候选 + 技能描述里出现忍者名」打分，不做 1:1 排除
function autoResolveNinjas(unresolved, heads, ninjaSkills, skills) {
  const assigned = new Map();
  const notes = [];
  const cands = heads.slice();
  const scores = [];
  for (const f of unresolved) {
    const base = (/^(.+?)\[/.exec(f.name) || [])[1] || f.name;
    for (const h of cands) {
      const nb = ninjaSkills.get(h);
      if (!nb) continue;
      let text = '';
      for (const sid of [].concat(nb.normals || [], nb.specials || [], nb.skills || [])) {
        const s = skills.get(String(sid));
        if (s && s.desc) text += s.desc;
      }
      let n = 0;
      let from = 0;
      while (base.length >= 2) {
        const i = text.indexOf(base, from);
        if (i < 0) break;
        n++;
        from = i + 1;
      }
      if (n) scores.push({ item: f.id, ninja: h, n });
    }
  }
  scores.sort((a, b) => b.n - a.n);
  for (const s of scores) {
    if (assigned.has(s.item)) continue;
    const taken = [...assigned.values()].indexOf(s.ninja) >= 0;
    if (taken) continue;
    const second = scores.find((x) => x.item === s.item && x.ninja !== s.ninja);
    if (s.n >= 2 && (!second || s.n > second.n * 2)) {
      assigned.set(s.item, s.ninja);
      notes.push(s.item + '→' + s.ninja + '（技能描述里出现名字 ' + s.n + ' 次）');
    }
  }
  // 不再用「1:1 排除法」兜底：同名形态（如 [五影会谈] 同时有手鞠/大野木）很容易错配，
  // 错配后还会写进缓存长期生效。剩余项只记录，不猜。
  const leftItems = unresolved.filter((f) => !assigned.has(f.id));
  if (leftItems.length) {
    notes.push('未能确定：' + leftItems.map((f) => f.id).join(','));
  }
  return { assigned, notes };
}

function decodeXmlText(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function parseItemXml(text) {
  const map = new Map();
  const rows = String(text).split('<row>');
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const idm = /<id>\s*([^<]*?)\s*<\/id>/.exec(r);
    if (!idm) continue;
    const id = idm[1].trim();
    if (!id) continue;
    const cell = (tag) => {
      const m = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>').exec(r);
      return m ? decodeXmlText(m[1]) : '';
    };
    map.set(id, {
      name: cell('name'),
      src: cell('src'),
      desc: cell('desc'),
      extraDesc: cell('extraDesc'),
      rewardId: cell('val2')   // 礼包/道具的掉落组 ID
    });
  }
  return map;
}

// ---------- 配置缓存（避免每次导出重复下载几十 MB） ----------
function cfgCacheDir(userData) {
  return path.join(userData, 'cfg-cache');
}

function cacheKey(url) {
  return crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
}

// 命中缓存直接读；否则下载并解压后落盘。返回 { buf, from }
async function loadCached(userData, url, timeoutMs) {
  const dir = cfgCacheDir(userData);
  const file = path.join(dir, cacheKey(url) + '.bin');
  try {
    const buf = fs.readFileSync(file);
    if (buf && buf.length) return { buf, from: 'cache' };
  } catch (e) { /* 未命中 */ }

  const raw = await httpsGetBuffer(url, 'https://game.huoying.qq.com/', timeoutMs || 25000);
  if (!raw || !raw.length) return { buf: null, from: 'fail' };

  const buf = inflateAny(raw) || raw;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, buf);
  } catch (e) { /* 缓存写不进去不影响导出 */ }
  return { buf, from: 'net' };
}

// 依次按候选目录试 <dir>/<relPath>，命中的目录（hint）排最前
async function fetchFromDirs(userData, dirs, relPath, timeoutMs, hint) {
  const order = [];
  const push = (d) => { if (d && order.indexOf(d) < 0) order.push(d); };
  if (hint) push(hint);
  (dirs || []).forEach(push);
  for (const d of order) {
    const r = await loadCached(userData, RES_BASE + d + '/' + relPath, timeoutMs);
    if (r.buf && r.buf.length) return { buf: r.buf, dir: d, from: r.from };
  }
  return { buf: null, dir: '', from: 'fail' };
}

async function loadCommonItems(userData, dirs, hints) {
  const r = await fetchFromDirs(userData, dirs, 'config/bag/conf/CommonItemCFG.xml', 20000,
    hints && hints['config/bag/conf/CommonItemCFG.cfg']);
  if (!r.buf) return { map: new Map(), dir: '', from: 'fail' };
  const text = r.buf.toString('utf8');
  if (text.indexOf('<row>') < 0) return { map: new Map(), dir: '', from: 'fail' };
  const map = parseItemXml(text);
  return { map, dir: r.dir, from: map.size ? r.from : 'fail' };
}

// ---------- 掉落表 ----------
function parseRewards(text) {
  const map = new Map();
  for (const r of String(text).split('<row>').slice(1)) {
    const rid = xmlCell(r, 'rewardId');
    if (!rid) continue;
    const name = xmlCell(r, 'name');
    const num = Number(xmlCell(r, 'num'));
    if (!name || name === '不获得物品' || !num) continue;   // 占位项过滤
    if (!map.has(rid)) map.set(rid, []);
    map.get(rid).push({
      itemId: Number(xmlCell(r, 'itemId')) || 0,
      name,
      num,
      sure: xmlCell(r, 'sure') === '1'
    });
  }
  return map;
}

async function loadRewards(userData, dirs, hints) {
  const r = await fetchFromDirs(userData, dirs, 'config/reward/RewardItemTransferCFG.xml', 20000,
    hints && hints['config/reward/RewardItemTransferCFG.cfg']);
  if (!r.buf) return { map: new Map(), dir: '', from: 'fail' };
  const map = parseRewards(r.buf.toString('utf8'));
  return { map, dir: r.dir, from: map.size ? r.from : 'fail' };
}

function buildDrops(rewardId, rewardMap, commonMap) {
  const key = String(rewardId || '');
  if (!key || key === '0') return null;
  const list = rewardMap.get(key);
  if (!list || !list.length) return null;
  const fixed = [];
  const random = [];
  for (const x of list) {
    // 掉落表的 name 是旧展示名（改名后不同步）；客户端悬浮提示用的是物品表名称，优先取物品表
    const c = commonMap && commonMap.get(String(x.itemId));
    const name = (c && c.name) ? c.name : x.name;
    const entry = { 名称: name, 数量: x.num, 物品ID: x.itemId };
    (x.sure ? fixed : random).push(entry);
  }
  if (!fixed.length && !random.length) return null;
  return { 固定: fixed, 随机: random };
}

// ---------- 忍者技能 ----------
function xmlCell(row, tag) {
  const m = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>').exec(row);
  return m ? decodeXmlText(m[1]) : '';
}

function xmlCells(row, tag) {
  const out = [];
  const re = new RegExp('<' + tag + '>([^<]*)</' + tag + '>', 'g');
  let m;
  while ((m = re.exec(row))) {
    const v = m[1].trim();
    if (v) out.push(v);
  }
  return out;
}

function stripTags(s) {
  return decodeXmlText(String(s)
    .replace(/<!\[CDATA\[/g, '')
    .replace(/\]\]>/g, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------- 高亮标记 ----------
// 配置里只有 <font color="#4dc831">…</font> 一种标记；其余「特殊词」是客户端按状态词表上色的，
// 词表在 SkillExStateCFG.cfg。两边合并成统一标记：正文里的关键词用【】包住。
const FONT_RE = /<font\s+color\s*=\s*"([^"]*)"\s*>([\s\S]*?)<\/font>/gi;
const PH_OPEN = '\u0000';
const PH_CLOSE = '\u0001';

function markStates(text, words) {
  const used = new Array(text.length).fill(false);
  const hits = [];
  for (const w of words) {
    if (!w) continue;
    let from = 0;
    while (true) {
      const i = text.indexOf(w, from);
      if (i < 0) break;
      from = i + 1;
      let free = true;
      for (let k = i; k < i + w.length; k++) {
        if (used[k]) { free = false; break; }
      }
      if (!free) continue;
      for (let k = i; k < i + w.length; k++) used[k] = true;
      hits.push({ i, w });
    }
  }
  hits.sort((a, b) => a.i - b.i);
  let plain = '';
  let marked = '';
  let last = 0;
  for (const h of hits) {
    plain += text.slice(last, h.i) + h.w;
    marked += text.slice(last, h.i) + '【' + h.w + '】';
    last = h.i + h.w.length;
  }
  plain += text.slice(last);
  marked += text.slice(last);
  return { plain, marked, words: hits.map((h) => h.w) };
}

function markHighlights(rawDesc, stateWords) {
  let s = String(rawDesc || '')
    .replace(/<!\[CDATA\[/g, '')
    .replace(/\]\]>/g, '')
    .replace(/<br\s*\/?>/gi, ' ');
  s = decodeXmlText(s);

  const fontWords = [];
  s = s.replace(FONT_RE, (m, color, inner) => {
    const w = String(inner).replace(/<[^>]*>/g, '').trim();
    if (!w) return '';
    fontWords.push(w);
    return PH_OPEN + (fontWords.length - 1) + PH_CLOSE;
  });

  const segRe = new RegExp(PH_OPEN + '(\\d+)' + PH_CLOSE, 'g');
  const segs = [];
  let last = 0;
  let m;
  while ((m = segRe.exec(s))) {
    if (m.index > last) segs.push({ t: 'text', v: s.slice(last, m.index) });
    segs.push({ t: 'hi', v: Number(m[1]) });
    last = m.index + m[0].length;
  }
  if (last < s.length) segs.push({ t: 'text', v: s.slice(last) });

  const words = (stateWords || []).slice().sort((a, b) => b.length - a.length);
  let plain = '';
  let marked = '';
  const highlights = [];
  for (const seg of segs) {
    if (seg.t === 'hi') {
      const w = fontWords[seg.v];
      plain += w;
      marked += '【' + w + '】';
      highlights.push(w);
      continue;
    }
    const r = markStates(seg.v, words);
    plain += r.plain;
    marked += r.marked;
    for (const w of r.words) highlights.push(w);
  }

  const uniq = [];
  for (const w of highlights) if (w && uniq.indexOf(w) < 0) uniq.push(w);
  return {
    plain: plain.replace(/\s+/g, ' ').trim(),
    marked: marked.replace(/\s+/g, ' ').trim(),
    highlights: uniq
  };
}

function parseNinjaSkills(text) {
  const map = new Map();
  for (const r of String(text).split('<row>').slice(1)) {
    const id = xmlCell(r, 'id');
    if (!id) continue;
    map.set(id, {
      normals: xmlCells(r, 'normals'),
      specials: xmlCells(r, 'specials'),
      skills: xmlCells(r, 'skills'),
      binding: xmlCells(r, 'binding')
    });
  }
  return map;
}

async function loadNinjaSkills(userData, dirs, hints) {
  const r = await fetchFromDirs(userData, dirs, 'config/skill/NinjaSkillCFG.xml', 40000,
    hints && hints['config/skill/NinjaSkillCFG.cfg']);
  if (!r.buf) return { map: new Map(), dir: '', from: 'fail' };
  const map = parseNinjaSkills(r.buf.toString('utf8'));
  return { map, dir: r.dir, from: map.size ? r.from : 'fail' };
}

function parseSkills(text, stateWords) {
  const map = new Map();
  for (const r of String(text).split('<row>').slice(1)) {
    const id = xmlCell(r, 'id');
    if (!id) continue;
    const h = markHighlights(xmlCell(r, 'desc'), stateWords);
    map.set(id, {
      name: xmlCell(r, 'name'),
      cd: Number(xmlCell(r, 'cd')) || 0,
      enterCd: Number(xmlCell(r, 'enterCd')) || 0,
      mp: Number(xmlCell(r, 'mp')) || 0,
      displayType: Number(xmlCell(r, 'displayType')) || 0,
      showIcon: Number(xmlCell(r, 'showIcon')) || 0,
      iconId: Number(xmlCell(r, 'iconId')) || 0,
      resId: Number(xmlCell(r, 'resId')) || 0,
      desc: h.plain,          // 纯文本，保持旧语义
      descMarked: h.marked,   // 带【】的版本
      highlights: h.highlights
    });
  }
  return map;
}

async function loadSkills(userData, dirs, stateWords, hints) {
  const r = await fetchFromDirs(userData, dirs, 'config/skill/SkillCFG.xml', 40000,
    hints && hints['config/skill/SkillCFG.cfg']);
  if (!r.buf) return { map: new Map(), dir: '', from: 'fail' };
  const map = parseSkills(r.buf.toString('utf8'), stateWords);
  return { map, dir: r.dir, from: map.size ? r.from : 'fail' };
}

// 状态词表：SkillExStateCFG.cfg 里的中文名（倒地/浮空/中毒/麻痹…），用于给正文里的状态词打标记
function parseStateWords(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const b = buf[i];
    const lead = b >= 0xf0 ? 4 : (b >= 0xe0 ? 3 : (b >= 0xc0 ? 2 : 0));
    if (!lead) { i++; continue; }
    let s = '';
    let j = i;
    while (j < buf.length) {
      const c = buf[j];
      const l = c >= 0xf0 ? 4 : (c >= 0xe0 ? 3 : (c >= 0xc0 ? 2 : 0));
      if (!l) break;
      const chunk = buf.slice(j, j + l).toString('utf8');
      if (chunk.indexOf('\ufffd') >= 0) break;
      s += chunk;
      j += l;
    }
    const cjk = s.replace(/[^\u4e00-\u9fa5]/g, '');
    if (cjk.length >= 2 && out.indexOf(s) < 0) out.push(s);
    i = j > i ? j : i + 1;
  }
  return out.sort((a, b) => b.length - a.length);
}

async function loadSkillStates(userData, dirs, hints) {
  const r = await fetchFromDirs(userData, dirs, 'config/skill/SkillExStateCFG.cfg', 20000,
    hints && hints['config/skill/SkillExStateCFG.cfg']);
  if (!r.buf) return { words: [], from: 'fail' };
  const words = parseStateWords(r.buf);
  return { words, from: words.length ? r.from : 'fail' };
}

// 忍者图鉴：记录头 = 0x11 + 8 位忍者 ID，名称在记录里
async function loadNinjaIndex(userData, dirs, hints) {
  const r = await fetchFromDirs(userData, dirs, 'config/archives/item1.pkg', 40000,
    hints && hints['config/archives/item1.pkg']);
  return { buf: r.buf, dir: r.dir, from: r.from };
}

// 名称 → 忍者 ID 候选（按「离记录头多近」排序）。
// 图鉴里记录头是 0x11 + 8 位数字，忍者 ID 以 11 开头；技能记录是 21 开头，要排除。
// 带形态的忍者（如「宇智波带土[忍界大战]」）有时只存基础名 + 单独的 [形态] 字段，
// 所以同时支持「整名」和「基础名 + 后缀」两种匹配。
function resolveNinjaIds(ninjaBuf, name) {
  if (!ninjaBuf || !name) return [];
  const m = /^(.+?)\[([^\]]+)\]$/.exec(name);
  const base = m ? m[1] : name;
  const suffix = m ? m[2] : '';
  const key = Buffer.from(base, 'utf8');
  const sufBuf = suffix ? Buffer.from('[' + suffix + ']', 'utf8') : null;
  const cands = [];

  let from = 0;
  while (from < ninjaBuf.length) {
    const idx = ninjaBuf.indexOf(key, from);
    if (idx < 0) break;
    from = idx + 1;
    for (let j = idx; j > 0 && j > idx - 900; j--) {
      if (ninjaBuf[j] !== 0x11) continue;
      let id = '';
      let ok = true;
      for (let k = 1; k <= 8; k++) {
        const c = ninjaBuf[j + k];
        if (c < 0x30 || c > 0x39) { ok = false; break; }
        id += String.fromCharCode(c);
      }
      if (!ok) continue;
      // 图鉴里除了忍者（11... / 777... / 181... / 162... 形态），还有技能（20/21）和效果（40）记录；
      // 把非忍者前缀排除，保留非 11 开头的形态记录。
      const prefix = id.slice(0, 2);
      if (prefix === '20' || prefix === '21' || prefix === '40') continue;
      if (sufBuf) {
        const seg = ninjaBuf.slice(j, Math.min(ninjaBuf.length, j + 900));
        if (seg.indexOf(sufBuf) < 0) continue;   // 这条记录不是该形态，继续找更早的记录
      }
      if (!cands.some((c) => c.id === id)) cands.push({ id, dist: idx - j });
      break;
    }
  }
  cands.sort((a, b) => a.dist - b.dist);
  return cands.map((c) => c.id);
}

// 在候选里挑第一个「NinjaSkillCFG 里确实存在」的
function pickNinjaId(ninjaBuf, name, ninjaSkills) {
  for (const id of resolveNinjaIds(ninjaBuf, name)) {
    if (ninjaSkills && ninjaSkills.has(id)) return id;
  }
  return null;
}

// 槽位：displayType 2=奥义 0=普攻 1=追打 4=触发，其余（3/9/11…）=被动
function slotOfDisplayType(dt) {
  if (dt === 2) return '奥义';
  if (dt === 0) return '普攻';
  if (dt === 1) return '追打';
  if (dt === 4) return '触发';
  return '被动';
}

function skillEntry(sid, s, slot) {
  const skillId = Number(sid);
  const out = {
    技能ID: skillId,
    槽位: slot,
    名称: s.name,
    图标ID: s.iconId || skillId   // 图标 ID 来自 SkillCFG.iconId，常与技能 ID 不同
  };
  if (slot === '奥义') {
    out.冷却 = s.cd;
    out.进场冷却 = s.enterCd;
    out.查克拉 = s.mp;
  }
  out.说明 = s.desc;
  out.说明标记 = s.descMarked || s.desc;
  out.高亮 = s.highlights || [];
  return out;
}

// 顺序与游戏一致：奥义 → 普攻 → NinjaSkillCFG.skills 的原始顺序（跳过 showIcon=0、按名去重）
function buildSkillBlocks(ns, skills) {
  if (!ns) return null;
  const list = [];
  const used = new Set();

  const add = (sid, forcedSlot) => {
    const s = skills.get(String(sid));
    if (!s || !s.name || used.has(s.name)) return;
    used.add(s.name);
    list.push(skillEntry(sid, s, forcedSlot || slotOfDisplayType(s.displayType)));
  };

  // 普攻/奥义在 NinjaSkillCFG 里常有一组同名技能：showIcon=0 是基础技能，
  // showIcon=1 才是游戏浮窗展示（以及请求图标）的那条。优先取 showIcon=1。
  const firstVisible = (arr) => {
    const list = (arr || []).filter((id) => {
      const s = skills.get(String(id));
      return s && s.name;
    });
    return list.find((id) => skills.get(String(id)).showIcon === 1) ||
      list.find((id) => skills.get(String(id)).showIcon !== 0) || list[0];
  };
  const mainSkill = firstVisible(ns.specials);
  if (mainSkill) add(mainSkill, '奥义');
  const normalSkill = firstVisible(ns.normals);
  if (normalSkill) add(normalSkill, '普攻');

  for (const sid of (ns.skills || [])) {
    const s = skills.get(String(sid));
    if (!s) continue;
    if (s.showIcon === 0) continue;   // 客户端浮窗里不显示的（多为低阶/分身技能）
    add(sid);
  }

  return list.length ? list : null;
}

// ---------- 通灵兽碎片 ----------
// config/throughTheBeast/SummonBeastFragmentCFG.cfg：记录头 0x11 + 碎片物品ID，
// 内容依次是 [类型int] [名称「通灵兽·梦貘」] [招募所需碎片数] [描述]
function readBeastCells(buf, from, to) {
  const cells = [];
  let p = from;
  // 这张表的 varint 是「大端」的（0x82 0x01 → 257），和别处的小端 LEB128 相反
  const varint = () => {
    let v = 0;
    while (p < to) {
      const x = buf[p++];
      v = v * 128 + (x & 0x7f);
      if (!(x & 0x80)) break;
    }
    return v;
  };
  while (p < to) {
    const b = buf[p];
    if (b === 0x04) { p++; cells.push({ t: 'i', v: varint() }); continue; }
    if (b === 0x06) {
      p++;
      const len = varint() >> 1;
      cells.push({ t: 's', v: buf.slice(p, p + len).toString('utf8') });
      p += len;
      continue;
    }
    p++;
  }
  return cells;
}

function parseBeastFragments(buf) {
  const map = new Map();
  const marks = recordStarts(buf);
  for (let m = 0; m < marks.length; m++) {
    const id = buf.slice(marks[m] + 1, marks[m] + 9).toString('latin1');
    const from = marks[m] + 9;
    const to = (m + 1 < marks.length) ? marks[m + 1] : buf.length;
    const cells = readBeastCells(buf, from, to);
    const strs = cells.filter((c) => c.t === 's' && c.v);
    if (!strs.length) continue;
    const nameCell = strs[0];
    const descCell = strs.reduce((a, b) => (b.v.length > a.v.length ? b : a), strs[0]);
    let need = 0;
    for (let k = cells.indexOf(nameCell) + 1; k < cells.length; k++) {
      if (cells[k].t === 'i' && cells[k].v > 0) { need = cells[k].v; break; }
    }
    // 「通灵兽·梦貘」→「梦貘碎片」（游戏里就是这么显示的）
    let name = nameCell.v.trim();
    if (name.indexOf('·') >= 0) name = name.split('·').pop();
    if (name && name.indexOf('碎片') < 0) name += '碎片';
    map.set(id, { name, desc: descCell.v, need });
  }
  return map;
}

async function loadBeastFragments(userData, dirs, hints) {
  const r = await fetchFromDirs(userData, dirs, 'config/throughTheBeast/SummonBeastFragmentCFG.cfg', 20000,
    hints && hints['config/throughTheBeast/SummonBeastFragmentCFG.cfg']);
  if (!r.buf) return { map: new Map(), from: 'fail' };
  const map = parseBeastFragments(r.buf);
  return { map, from: map.size ? r.from : 'fail' };
}

// ---------- 时装碎片（239xxxxx） ----------
// FashionItemCFG.cfg 是私有二进制：行以 0x0A 分隔，字符串直接 UTF-8。
// gainDesc 字段在不同类型下可能是空串或二进制，不做完整结构解析，只按稳定特征取：
//   行末 8 位 ID / “XXX”碎片 / 集齐N个碎片可合成…）说明
// 注意：字段顺序是 type→name→…→id，序列化后某行的行末 ID 对应的是**下一行**的名称，
// 必须缓存 ID 再与下一行配对；同行直接配对会整体错位一条。禁止用「时装 ID + 400」推算。
const FASHION_ITEM_REL = 'config/bag/conf/FashionItemCFG.cfg';

function parseFashionItems(buf) {
  const map = new Map();
  if (!buf || !buf.length) return map;
  const text = buf.toString('utf8');
  // FashionItemCFG 的记录布局是「ID 在上一行行末，名称/说明在下一行」：
  // 行末 8 位 ID 对应的是**下一行**的“…”碎片名称。不能把同一行的 ID 和名称直接配对。
  let pendingId = null;
  for (const row of text.split('\n')) {
    const nm = /[\u201c]([^\u201d]{1,30})[\u201d]\s*碎片/.exec(row);
    const dm = /集齐\d+个碎片可合成[\s\S]*?）/.exec(row);
    if (pendingId && (nm || dm)) {
      map.set(pendingId, {
        name: nm ? '\u201c' + nm[1] + '\u201d碎片' : '',
        desc: dm ? dm[0] : ''
      });
    }
    const idm = /(\d{8})\s*$/.exec(row);
    if (idm && idm[1].indexOf('239') === 0) pendingId = idm[1];
  }
  return map;
}

async function loadFashionItems(userData, dirs, hints) {
  const r = await fetchFromDirs(userData, dirs, FASHION_ITEM_REL, 20000,
    hints && hints[FASHION_ITEM_REL]);
  if (!r.buf) return { map: new Map(), from: 'fail' };
  const map = parseFashionItems(r.buf);
  return { map, from: map.size ? r.from : 'fail' };
}

// ---------- 勾玉 / 符石（407xxxxx / 440xxxxx） ----------
// 名称与属性在 config/archives/item3.pkg：记录头 0x11 + 8 位 ID + 0x0A，
// 记录内是「属性串」和「N级XX勾玉/符石」两段中文。
const PROP_ITEM_REL = 'config/archives/item3.pkg';

function parsePropItems(buf) {
  const map = new Map();
  if (!buf || !buf.length) return map;
  const marks = recordStarts(buf);
  for (let i = 0; i < marks.length; i++) {
    const at = marks[i];
    let id = '';
    for (let k = 1; k <= 8; k++) id += String.fromCharCode(buf[at + k]);
    if (id.indexOf('407') !== 0 && id.indexOf('440') !== 0) continue;
    const to = i + 1 < marks.length ? marks[i + 1] : Math.min(buf.length, at + 2000);
    const raw = buf.slice(at + 9, to).toString('utf8');
    // 名称以数字开头（如「6级虹之勾玉」），cjkStrings 会丢掉开头的 ASCII 数字，所以直接对原文匹配
    const nameM = /(\d+)级[\u4e00-\u9fa5A-Za-z·]+?(?:勾玉|符石)/.exec(raw);
    const descM = /(?:生命|攻击|防御|忍术|抗性|先攻|暴伤|连击)\+\d+(?:[，,](?:生命|攻击|防御|忍术|抗性|先攻|暴伤|连击)\+\d+)*/.exec(raw);
    const name = nameM ? nameM[0] : '';
    const desc = descM ? descM[0] : '';
    if (name || desc) map.set(id, { name, desc });
  }
  return map;
}

async function loadPropItems(userData, dirs, hints) {
  const r = await fetchFromDirs(userData, dirs, PROP_ITEM_REL, 40000,
    hints && hints[PROP_ITEM_REL]);
  if (!r.buf) return { map: new Map(), from: 'fail' };
  const map = parsePropItems(r.buf);
  return { map, from: map.size ? r.from : 'fail' };
}

// 上阵属性加成：SummonMonsterCFG.cfg，记录键 = 碎片ID - 2410000（22410037 → 20000037）
// 字段布局（表头顺序）：achievedWay, baseDefense, keyWord2, skillName, keyWord1, …, name, baseLife, baseNinjaAttack, …
// 取法：记录头后第一个 int = 防御；短名后面两个 int = 生命/忍术；记录里最后一个 int = 攻击
function intAfter(rec, p) {
  while (p + 1 < rec.length) {
    if (rec[p] === 0x04 && rec[p + 1] < 0x80) return { v: rec[p + 1], next: p + 2 };
    if (rec[p] === 0x06) { const len = rec[p + 1] >> 1; p = p + 2 + len; continue; }
    p++;
  }
  return { v: null, next: p };
}

function parseMonsterAttr(buf, key, shortName) {
  if (!buf || !shortName) return null;
  const marks = recordStarts(buf);
  let rec = null;
  for (let m = 0; m < marks.length; m++) {
    if (buf.slice(marks[m] + 1, marks[m] + 9).toString('latin1') !== key) continue;
    rec = buf.slice(marks[m], (m + 1 < marks.length) ? marks[m + 1] : buf.length);
    break;
  }
  if (!rec) return null;
  let def = null;
  for (let i = 10; i + 1 < rec.length && i < 40; i++) {
    if (rec[i] === 0x04 && rec[i + 1] < 0x80) { def = rec[i + 1]; break; }
  }
  const nameBuf = Buffer.from(shortName, 'utf8');
  const sIdx = rec.lastIndexOf(nameBuf);
  if (sIdx < 0) return null;
  const a1 = intAfter(rec, sIdx + nameBuf.length);
  const a2 = intAfter(rec, a1.next);
  let atk = null;
  for (let i = 0; i + 1 < rec.length; i++) {
    if (rec[i] === 0x04 && rec[i + 1] < 0x80) atk = rec[i + 1];
  }
  if (a1.v == null && a2.v == null && atk == null) return null;
  return { 生命: a1.v, 攻击: atk, 防御: def, 忍术: a2.v };
}

async function loadMonsterCfg(userData, dirs, hints) {
  const r = await fetchFromDirs(userData, dirs, 'config/throughTheBeast/SummonMonsterCFG.cfg', 20000,
    hints && hints['config/throughTheBeast/SummonMonsterCFG.cfg']);
  return { buf: r.buf, from: r.buf ? r.from : 'fail' };
}

// 记录边界：0x11 + 8 位数字 ID，到下一条同形态为止
function recordStarts(buf) {
  const marks = [];
  for (let i = 0; i + 9 <= buf.length; i++) {
    if (buf[i] !== 0x11) continue;
    let ok = true;
    for (let k = 1; k <= 8; k++) {
      const c = buf[i + k];
      if (c < 0x30 || c > 0x39) { ok = false; break; }
    }
    if (ok) marks.push(i);
  }
  return marks;
}

// 记录内的 UTF-8 中文串（允许夹带 ASCII），长度 >= 4 才算
function cjkStrings(win) {
  const out = [];
  let i = 0;
  while (i < win.length) {
    const b = win[i];
    const lead = b >= 0xf0 ? 4 : (b >= 0xe0 ? 3 : (b >= 0xc0 ? 2 : 0));
    if (!lead) { i++; continue; }
    let s = '';
    let j = i;
    while (j < win.length) {
      const c = win[j];
      const l = c >= 0xf0 ? 4 : (c >= 0xe0 ? 3 : (c >= 0xc0 ? 2 : 0));
      if (l) {
        const chunk = win.slice(j, j + l).toString('utf8');
        if (chunk.indexOf('\ufffd') >= 0) break;
        s += chunk;
        j += l;
        continue;
      }
      if (c >= 0x20 && c < 0x7f) { s += String.fromCharCode(c); j++; continue; }
      break;
    }
    if (s.replace(/[\x20-\x7e]/g, '').length >= 4) out.push(s);
    i = j > i ? j : i + 1;
  }
  return out;
}

const FRAGMENT_DESC_RE = /招募，升星(.+?)所需材料/;

function mergeArchive(buf, want, out) {
  const marks = recordStarts(buf);
  for (let m = 0; m < marks.length; m++) {
    const id = buf.slice(marks[m] + 1, marks[m] + 9).toString('latin1');
    if (!want.has(id) || out.has(id)) continue;
    const from = marks[m] + 9;
    const to = (m + 1 < marks.length) ? marks[m + 1] : Math.min(buf.length, from + 4096);
    if (to <= from) continue;
    for (const t of cjkStrings(buf.slice(from, to))) {
      const hit = FRAGMENT_DESC_RE.exec(t);
      if (!hit) continue;
      out.set(id, { name: hit[1].trim(), desc: t.trim() });
      break;
    }
  }
}

async function fetchArchives(userData, dirs, want) {
  const out = new Map();
  if (!want.size) return out;
  for (const d of dirs) {
    for (const n of ['item1.pkg', 'item2.pkg', 'item3.pkg']) {
      const r = await loadCached(userData, RES_BASE + d + '/config/archives/' + n, 40000);
      if (!r.buf || !r.buf.length) continue;
      mergeArchive(r.buf, want, out);
    }
    if (out.size) return out;
  }
  return out;
}

// 只跟踪目标图片；body 只在已知 (label,id) 下保留，不缓存无身份的响应体。
// req 的官方 URL 决定资源身份，重定向 res 只提供状态/MIME。历史 res-only
// 官方记录允许在流结束时使用，但后到的 req 始终优先。
function collectImageResponses(jsonlPath, idSet, skill) {
  return new Promise((resolve) => {
    const ids = new Set([...idSet].map(String)), found = new Map(), requests = new Map();
    const builds = new Set(), dirs = new Set();
    const maxRequests = Math.min(4096, Math.max(64, ids.size * 16));
    const maxBody = 4 * 1024 * 1024, maxPending = 16 * 1024 * 1024;
    let pendingBytes = 0, input, rl, done = false;
    const dropBody = (state) => {
      if (state.buf) pendingBytes -= state.buf.length;
      state.buf = null;
    };
    const successful = (state) => state.status >= 200 && state.status < 300 &&
      (!state.mime || /^image\//i.test(state.mime) || /^application\/octet-stream(?:;|$)/i.test(state.mime));
    const fallback = (state) => {
      if (!found.has(state.info.id)) found.set(state.info.id, {
        buf: null, ext: state.info.ext, url: state.info.url
      });
    };
    const accept = (state, final) => {
      if (!state.requested && !final) return;
      fallback(state);
      if (!state.buf || !successful(state)) return;
      const previous = found.get(state.info.id);
      if (!previous.buf) found.set(state.info.id, {
        buf: state.buf, ext: state.ext, url: state.info.url
      });
      dropBody(state);
    };
    const finish = () => {
      if (done) return;
      done = true;
      for (const state of requests.values()) accept(state, true);
      requests.clear(); pendingBytes = 0;
      if (rl) rl.close();
      if (input) input.destroy();
      const result = { found, missing: [...ids].filter(id => !found.has(id) || !found.get(id).buf) };
      if (skill) { result.builds = [...builds]; result.dirs = [...dirs]; }
      resolve(result);
    };
    const identity = (url) => {
      let parsed;
      try { parsed = new URL(url); } catch (e) { return null; }
      if (!/^https?:$/.test(parsed.protocol) || parsed.hostname !== 'res.huoying.qq.com') return null;
      const m = (skill ? SKILL_ICON_RE : ICON_RE).exec(skill ? parsed.origin + parsed.pathname : parsed.pathname);
      if (!m || !/\.(png|jpg|jpeg|gif|webp)$/i.test(parsed.pathname)) return null;
      const id = skill ? m[3] : m[1];
      if (!ids.has(id)) return null;
      return { id, ext: (skill ? m[4] : m[2]).toLowerCase(), url,
        build: skill ? m[1] : '', dir: skill ? m[2] : '' };
    };
    if (!ids.size || !jsonlPath || !fs.existsSync(jsonlPath)) return finish();
    try {
      input = fs.createReadStream(jsonlPath, 'utf8');
      input.on('error', finish);
      rl = readline.createInterface({ input });
    } catch (e) { return finish(); }
    rl.on('line', (line) => {
      if (done || !line) return;
      let o;
      try { o = JSON.parse(line); } catch (e) { return; }
      if (!o || (typeof o.id !== 'string' && typeof o.id !== 'number') ||
          o.id === '' || (typeof o.id === 'number' && !Number.isFinite(o.id)) ||
          (o.label != null && typeof o.label !== 'string')) return;
      const key = JSON.stringify([o.label || '', String(o.id)]);
      let state = requests.get(key);
      if (o.type === 'req' || o.type === 'res') {
        const info = identity(o.url);
        if (o.type === 'req' && !info) {
          // CDP may emit a second requestWillBeSent for a resource-cache redirect.
          // It is transport continuation, not a new image identity.
          let local;
          try { local = new URL(o.url); } catch (e) { /* not a URL */ }
          if (state && local && /^https?:$/.test(local.protocol) &&
              ['127.0.0.1', 'localhost', '[::1]'].includes(local.hostname)) return;
          // A reused request id now belongs to another resource.
          if (state) { dropBody(state); requests.delete(key); }
          return;
        }
        if (!state && !info) return;
        const replace = !state || (o.type === 'req' && (state.info.url !== info.url ||
          (state.requested && state.status != null && !successful(state))));
        if (replace) {
          if (state) dropBody(state);
          else if (requests.size >= maxRequests) {
            const oldest = requests.keys().next().value;
            dropBody(requests.get(oldest)); requests.delete(oldest);
          }
          state = { info, requested: false, status: null, mime: '', buf: null, ext: '' };
          requests.set(key, state);
        }
        if (o.type === 'req') {
          state.info = info; state.requested = true; fallback(state);
        } else {
          // Same-key localhost res is valid transport metadata, not a resource ID.
          state.status = typeof o.status === 'number' ? o.status : null;
          state.mime = typeof o.mime === 'string' ? o.mime.trim() : '';
          if (!successful(state)) dropBody(state);
        }
        const resource = state.info;
        if (skill) {
          if (builds.size < 64) builds.add(resource.build);
          if (dirs.size < 64) dirs.add(resource.dir);
        }
        accept(state, false);
      } else if (o.type === 'body' && state) {
        if (state.status != null && !successful(state)) return;
        if (typeof o.body !== 'string' || !o.body.length || o.body.length > Math.ceil(maxBody * 4 / 3) + 4) return;
        let buf;
        try {
          if (o.base64 && !/^[A-Za-z0-9+/]*={0,2}$/.test(o.body)) return;
          buf = Buffer.from(o.body, o.base64 ? 'base64' : 'latin1');
        } catch (e) { return; }
        const ext = imageExtOf(buf);
        if (!ext || buf.length > maxBody ||
            (ext === 'png' && !buf.slice(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) ||
            (ext === 'gif' && !/^GIF8[79]a$/.test(buf.slice(0, 6).toString('latin1'))) ||
            (ext === 'jpg' && buf[2] !== 0xFF)) return;
        dropBody(state);
        if (pendingBytes + buf.length > maxPending) return;
        state.buf = buf; state.ext = ext; pendingBytes += buf.length;
        accept(state, false);
      }
    });
    rl.on('close', finish);
    rl.on('error', finish);
  });
}

// 从 CDP jsonl 取商品图标，未拿到有效响应体的 found 条目仍带 URL，供补下载。
function collectIcons(jsonlPath, idSet) {
  return collectImageResponses(jsonlPath, idSet, false);
}

// idSet 是 SkillCFG.iconId（不一定是技能 ID）；保留 builds/dirs 补图接口。
function collectSkillIcons(jsonlPath, idSet) {
  return collectImageResponses(jsonlPath, idSet, true);
}

// 技能图标兜底：客户端可能从旧资源版本的缓存里取图标，本次抓包不会发出请求。
// 这时按「资源版本 + assets/skill/<目录>/<iconId>.png」逐个探测，命中后记住 URL，
// 下次导出直接复用（userData/shop-skill-icon-builds.json）。
const SKILL_ICON_CACHE_FILE = 'shop-skill-icon-builds.json';

function imageExtOf(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xFF && buf[1] === 0xD8) return 'jpg';
  if (buf.slice(0, 3).toString('latin1') === 'GIF') return 'gif';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return '';
}

function readJsonSafe(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

function buildRank(build) {
  const m = /NarutoBeta(\d+)\.(\d+)Build(\d+)/.exec(build || '');
  return m ? (Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3])) : 0;
}

const SKILL_ICON_FAILURE_TTL = 30000;
const skillIconFailures = new Map();  // 完整 URL 包含 build；临时失败不能永久屏蔽该版本。

function trySkillIconUrl(url) {
  const now = Date.now();
  for (const [key, until] of skillIconFailures) if (until <= now) skillIconFailures.delete(key);
  if (skillIconFailures.has(url)) {
    const skipped = Promise.resolve(null);
    skipped.cancel = () => {};
    return skipped;
  }
  let cancelled = false, settled = false;
  const request = httpsGetBuffer(url, 'https://game.huoying.qq.com/', 6000);
  // socket timeout 会被持续到达的数据重置；补图另加绝对请求时限。
  const timer = setTimeout(() => request.cancel(), 6000);
  const pending = request.then((buf) => {
    settled = true;
    clearTimeout(timer);
    const ext = cancelled ? '' : imageExtOf(buf);
    if (!ext && !cancelled) {
      if (skillIconFailures.size >= 1024) skillIconFailures.delete(skillIconFailures.keys().next().value);
      skillIconFailures.set(url, Date.now() + SKILL_ICON_FAILURE_TTL);
    }
    return ext ? { buf, ext, url } : null;
  });
  pending.cancel = () => {
    if (settled) return;
    cancelled = true;
    clearTimeout(timer);
    request.cancel();
  };
  return pending;
}

// 从本地资源缓存里收集出现过的资源版本目录（不含网络请求，只是读 meta）
function collectResCacheBuilds(userData, deadline) {
  const dir = path.join(userData, 'res-cache');
  const out = new Set();
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { return []; }
  for (const f of files) {
    if (deadline && Date.now() >= deadline) break;
    if (!/\.json$/.test(f)) continue;
    const m = readJsonSafe(path.join(dir, f), null);
    if (m && m.build) out.add(m.build);
  }
  return [...out];
}

// 本地技能图标索引：res-cache 元数据里已经出现过的 assets/skill/<dir>/<id>.<ext>
// 客户端常常直接从自己的 Flash 侧缓存取图标（不发 HTTP 请求），但启动器的资源缓存里可能早就存了，
// 这时直接读本地文件即可，不用联网猜资源版本。
function buildLocalSkillIconIndex(userData, idSet) {
  const dir = path.join(userData, 'res-cache');
  const index = new Map();          // 图标ID → { url, key, ext }
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { return index; }
  const ids = new Set([...(idSet || [])].map(String));
  for (const f of files) {
    if (!/\.json$/.test(f)) continue;
    const meta = readJsonSafe(path.join(dir, f), null);
    const url = meta && typeof meta.url === 'string' ? meta.url : '';
    if (!url) continue;
    const m = /res\.huoying\.qq\.com\/[^/]+\/assets\/skill\/([^/]*)\/(\d+)\.(png|jpg|jpeg|gif|webp)/i.exec(url);
    if (!m) continue;
    const id = m[2];
    if (ids.size && !ids.has(id)) continue;
    if (index.has(id)) continue;
    index.set(id, { url: url, key: f.replace(/\.json$/, ''), ext: m[3].toLowerCase() });
  }
  return index;
}

// 从本地缓存读技能图标：res-cache 优先，其次 cfg-cache（两者 key 算法相同）
function readLocalSkillIcon(userData, entry) {
  if (!entry || !entry.key) return null;
  for (const dirName of ['res-cache', 'cfg-cache']) {
    try {
      const buf = fs.readFileSync(path.join(userData, dirName, entry.key + '.bin'));
      const ext = imageExtOf(buf);
      if (ext) return { buf: buf, ext: ext, url: entry.url };
    } catch (e) { /* 换下一个目录 */ }
  }
  return null;
}

// 资源版本邻域：资源是按「每个小版本一个目录」发布的，缺的图标常常就在已知版本的相邻号段里
// （实测纲手[和服] 在 8.43Build301、自来也[蛤蟆临唱] 在 8.41Build301，而抓包里完全没有 8.4x）
function buildVariants(build) {
  const m = /^(NarutoBeta)(\d+)\.(\d+)Build(\d+)$/.exec(String(build || ''));
  if (!m) return [];
  const major = Number(m[2]);
  const minor = Number(m[3]);
  const buildNo = Number(m[4]);
  const out = [];
  for (let dm = -3; dm <= 3; dm++) {
    const mm = minor + dm;
    if (mm < 1) continue;
    for (const db of [0, -1, 1]) {
      const bb = buildNo + db;
      if (bb < 1) continue;
      const v = m[1] + major + '.' + String(mm).padStart(2, '0') + 'Build' + bb;
      if (out.indexOf(v) < 0) out.push(v);
    }
  }
  return out;
}

// 最后兜底：按大版本号段粗扫（只在前面都没命中且还有时间预算时使用）
function buildCoarseGrid() {
  const out = [];
  for (let major = 6; major <= 12; major++) {
    for (let minor = 1; minor <= 50; minor++) {
      for (const buildNo of [300, 301]) {
        out.push('NarutoBeta' + major + '.' + String(minor).padStart(2, '0') + 'Build' + buildNo);
      }
    }
  }
  return out;
}


async function fillMissingSkillIcons(userData, found, missingIds, capturedBuilds, capturedDirs, buildDirs, notes, capturedIcons) {
  if (!missingIds.length) return found;
  const deadline = Date.now() + 60000;
  const cacheFile = path.join(userData, SKILL_ICON_CACHE_FILE);
  const cache = readJsonSafe(cacheFile, {});
  let dirty = false;
  const dirs = [];
  for (const d of [...(capturedDirs || []), '40']) {
    if (d && dirs.indexOf(d) < 0) dirs.push(d);
  }

  const wanted = [...new Set(missingIds.map(String))].filter((id) => !found.has(id));

  // ① 本地资源缓存索引：命中即用，零网络（客户端从自己缓存取图时，启动器这边往往也存过）
  const localIndex = buildLocalSkillIconIndex(userData, wanted);
  let localHits = 0;
  for (const id of wanted) {
    const entry = localIndex.get(id);
    if (!entry) continue;
    const info = readLocalSkillIcon(userData, entry);
    if (!info) continue;
    found.set(id, info);
    cache[id] = info.url;
    dirty = true;
    localHits++;
  }

  const remaining = wanted.filter((id) => !found.has(id));
  if (!remaining.length) {
    if (dirty) { try { fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2), 'utf8'); } catch (e) { /* ignore */ } }
    if (notes) notes.push('技能图标本地缓存命中 ' + localHits + '/' + wanted.length + '（无需联网）');
    return found;
  }

  const current = (capturedBuilds && capturedBuilds[0]) || '';
  const curRank = buildRank(current);
  const captured = [...new Set(capturedBuilds || [])].filter(Boolean);

  // ② 候选 build：本地索引里出现过的 build（最可信）→ 抓包 build → res-cache 全部 build（按与当前版本的距离）
  //    → netlog 发现的目录 → 邻域扩展（±1~3 个小版本）。不再截断成 8 个，实测截断会把正确的 8.43/8.41 挤掉。
  const known = [];
  const addBuild = (b) => { if (b && known.indexOf(b) < 0) known.push(b); };
  for (const entry of localIndex.values()) {
    const m = SKILL_ICON_RE.exec(entry.url);
    if (m) addBuild(m[1]);
  }
  captured.forEach(addBuild);
  collectResCacheBuilds(userData, deadline)
    .sort((a, b) => Math.abs(buildRank(a) - curRank) - Math.abs(buildRank(b) - curRank))
    .forEach(addBuild);
  (buildDirs || []).forEach(addBuild);

  const buildList = known.slice(0, 64);
  for (const b of known.slice(0, 16)) {
    for (const v of buildVariants(b)) {
      if (buildList.indexOf(v) < 0) buildList.push(v);
    }
  }

  let preferred = '';
  let netTried = 0;
  const states = [];
  for (const id of remaining) {
    if (Date.now() >= deadline) break;
    if (found.has(id)) continue;
    const capturedInfo = capturedIcons && capturedIcons.get(id);
    // 缺响应体的捕获 URL 也纳入同一预算；磁盘缓存只读，绝不先串行联网。
    if (capturedInfo && capturedInfo.url) {
      try {
        const buf = fs.readFileSync(path.join(cfgCacheDir(userData), cacheKey(capturedInfo.url) + '.bin'));
        const ext = imageExtOf(buf);
        if (ext) { found.set(id, { buf: buf, ext: ext, url: capturedInfo.url }); continue; }
      } catch (e) { /* cache miss */ }
    }
    const priority = [];
    const add = (url) => { if (url && priority.indexOf(url) < 0) priority.push(url); };
    if (capturedInfo && capturedInfo.url) add(capturedInfo.url);
    if (typeof cache[id] === 'string') add(cache[id]);
    for (const b of captured) for (const d of dirs) add(RES_BASE + b + '/assets/skill/' + d + '/' + id + '.png');
    states.push({ id: id, priority: priority, history: null, grid: null, tried: new Set(), active: 0, done: false });
  }
  let expired = false;
  await new Promise((resolve) => {
    const active = new Set();
    let finished = false, cursor = 0;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      for (const task of active) task.pending.cancel();
      resolve();
    };
    const timer = setTimeout(() => { expired = true; finish(); }, Math.max(0, deadline - Date.now()));
    const nextUrl = (state) => {
      if (state.done) return '';
      // 优先 URL 串行，保证已有成功 URL/捕获版本优先于猜测。
      if (state.priority.length) return state.active ? '' : state.priority.shift();
      if (!state.history) {
        if (state.active) return '';
        const order = preferred && buildList.indexOf(preferred) >= 0
          ? [preferred].concat(buildList.filter((b) => b !== preferred)) : buildList;
        state.history = [];
        for (const b of order) for (const d of dirs) {
          const url = RES_BASE + b + '/assets/skill/' + d + '/' + state.id + '.png';
          if (!state.tried.has(url)) state.history.push(url);
        }
      }
      if (state.history.length) {
        const preferredIndex = preferred ? state.history.findIndex((url) => url.startsWith(RES_BASE + preferred + '/')) : -1;
        return preferredIndex >= 0 ? state.history.splice(preferredIndex, 1)[0] : state.history.shift();
      }
      // ③ 候选耗尽且仍有预算：按大版本号段粗扫（每图标约 700 个 URL，404 很快）
      if (!state.grid) {
        if (state.active) return '';
        state.grid = [];
        for (const b of buildCoarseGrid()) for (const d of dirs) {
          const url = RES_BASE + b + '/assets/skill/' + d + '/' + state.id + '.png';
          if (!state.tried.has(url)) state.grid.push(url);
        }
      }
      return state.grid.shift() || '';
    };
    const pump = () => {
      if (finished) return;
      if (Date.now() >= deadline) { expired = true; finish(); return; }
      while (active.size < 3) {
        let state, url = '';
        for (let i = 0; i < states.length; i++) {
          const candidate = states[cursor++ % states.length];
          url = nextUrl(candidate);
          if (url) { state = candidate; break; }
        }
        if (!url) break;
        state.tried.add(url);
        state.active++;
        netTried++;
        const task = { state: state, pending: trySkillIconUrl(url) };
        active.add(task);
        task.pending.then((info) => {
          active.delete(task);
          state.active--;
          if (finished) return;
          if (state.done) { pump(); return; }
          if (info) {
            state.done = true;
            found.set(state.id, info);
            cache[state.id] = info.url;
            dirty = true;
            const m = SKILL_ICON_RE.exec(info.url);
            if (m) preferred = m[1];
            // 只取消该图标尚未命中的请求，不取消其它图标或已完成的赢家。
            for (const loser of active) if (loser.state === state) loser.pending.cancel();
          }
          pump();
        });
      }
      if (!active.size) finish();
    };
    pump();
  });
  if (dirty) {
    try { fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2), 'utf8'); } catch (e) { /* ignore */ }
  }
  const missing = missingIds.map(String).filter((id) => !found.has(id));
  if (notes) {
    notes.push('技能图标补图：本地命中' + localHits + '，联网探测' + netTried + '次，候选目录' +
      buildList.length + '个' + (preferred ? '（命中版本 ' + preferred + '）' : ''));
  }
  if (missing.length && notes) {
    notes.push('技能图标依旧缺失：' + [...new Set(missing)].join(',') +
      '（官方资源里也没找到，可重新抓包时进游戏把该忍者卡片悬停一次）');
  }
  return found;
}


// ---------- 文本宽度（中文按 2 列） ----------
function dispWidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    w += (c > 0x2e80 && c < 0xfe4f) ? 2 : 1;
  }
  return w;
}

function padW(s, w, right) {
  const d = w - dispWidth(s);
  if (d <= 0) return String(s);
  return right ? ' '.repeat(d) + s : String(s) + ' '.repeat(d);
}

// ---------- 导出 ----------
function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

// 碎片物品（204xxxxx）在游戏里显示为「XXX碎片」；图鉴里的名字不带这两个字，这里补上
function displayName(itemId, rawName) {
  const name = String(rawName || '').trim();
  if (!name) return '';
  if (String(itemId).indexOf('204') === 0 && name.indexOf('碎片') < 0) return name + '碎片';
  return name;
}

function buildOutput(ctx) {
  const { activity, range, items, names, resolved, meta, nowSec, rewardMap, ninjaOf, common } = ctx;
  const actStart = range ? range.start : (activity ? activity.start : null);
  const actEnd = range ? range.end : (activity ? activity.end : null);

  const dayStart = items.find((x) => isNum(x.start))?.start ?? actStart;
  const dayEnd = items.find((x) => isNum(x.end))?.end ?? actEnd;

  return {
    抓取时间: fmtTimeW(nowSec),
    活动: {
      活动ID: SHOP_ACTIVITY_ID,
      活动名称: (activity && activity.name) || SHOP_ACTIVITY_NAME,
      商店ID: SHOP_ACTIVITY_ID * 2,
      开始: fmtTime(actStart),
      开始星期: weekdayOf(actStart),
      结束: fmtTime(actEnd),
      结束星期: weekdayOf(actEnd),
      持续天数: daysBetween(actStart, actEnd)
    },
    当日窗口: {
      开始: fmtTime(dayStart),
      结束: fmtTime(dayEnd),
      开始星期: weekdayOf(dayStart),
      结束星期: weekdayOf(dayEnd)
    },
    商品: items.map((x) => {
      const key = String(x.itemId);
      const m = meta.get(key) || {};
      const name = displayName(x.itemId, m.name || names[key] || m.archiveName || '');
      const iconId = m.src ? Number(m.src) : x.itemId;
      const icon = resolved.get(key);
      const node = {
        槽位: x.slot,
        物品ID: x.itemId,
        名称: name,
        说明: m.desc || '',
        图标ID: iconId,
        折扣价: x.price,
        货币: CURRENCY[x.currency] || (isNum(x.currency) ? '货币' + x.currency : ''),
        每日限购: x.dailyLimit,
        已购: x.bought,
        剩余: remainingOf(x),
        开始: fmtTime(x.start),
        结束: fmtTime(x.end),
        星期: weekdayOf(x.start),
        图片: icon ? 'images/' + x.itemId + '.' + icon.ext : ''
      };
      const drops = buildDrops(m.rewardId, rewardMap, common);
      if (drops) node.掉落 = drops;
      if (m.need) node.需求碎片 = m.need;
      if (m.attrs) node.属性加成 = m.attrs;
      if (m.descMarked && m.descMarked !== m.desc) node.说明标记 = m.descMarked;
      const nj = ninjaOf && ninjaOf.get(key);
      if (nj) node.忍者 = nj;
      return node;
    })
  };
}

function buildText(ctx, out) {
  const L = [];
  const act = out.活动;
  const win = out.当日窗口;

  L.push('火影忍者Online · 商城特惠');
  L.push('抓取时间：' + (out.抓取时间 || '（未知）'));
  L.push('');
  L.push('活动时间：' + (act.开始 ? act.开始 + '（' + act.开始星期 + '）' : '（未取到）') +
    ' ~ ' + (act.结束 ? act.结束 + '（' + act.结束星期 + '）' : '（未取到）') +
    (act.持续天数 ? '，共 ' + act.持续天数 + ' 天' : ''));
  L.push('当日窗口：' + (win.开始 ? win.开始 + '（' + win.开始星期 + '）' : '（未取到）') +
    ' ~ ' + (win.结束 ? win.结束 + '（' + win.结束星期 + '）' : '（未取到）'));
  L.push('（忍者碎片的技能图标见 images/技能_<图标ID>.png）');
  L.push('');

  const head = ['序号', '物品ID', '名称', '折扣价', '每日限购', '已购', '图片'];
  const rows = [head];
  out.商品.forEach((x, i) => {
    rows.push([
      String(i + 1),
      String(x.物品ID),
      x.名称 || '（待补）',
      x.折扣价 == null ? '' : String(x.折扣价),
      x.每日限购 == null ? '' : (x.剩余 == null ? String(x.每日限购) : x.剩余 + '/' + x.每日限购),
      String(x.已购 == null ? '' : x.已购),
      x.图片 ? String(x.物品ID) + '.' + path.extname(x.图片).slice(1) : '（缺）'
    ]);
  });

  const widths = [];
  for (let c = 0; c < head.length; c++) {
    widths[c] = Math.max.apply(null, rows.map((r) => dispWidth(r[c])));
  }
  for (const r of rows) {
    L.push(r.map((v, c) => padW(v, widths[c], c < 2) + (c === 2 ? '  ' : ' ')).join(''));
  }

  const withImg = out.商品.filter((x) => x.图片).length;
  L.push('');
  L.push('共 ' + out.商品.length + ' 件；图片 ' + withImg + '/' + out.商品.length);

  const detail = out.商品.filter((x) => x.说明 || x.掉落 || x.忍者);
  if (detail.length) {
    L.push('');
    L.push('物品明细');
    L.push('（【】= 游戏内高亮词）');
    out.商品.forEach((x, i) => {
      if (!x.说明 && !x.掉落 && !x.忍者) return;
      L.push('');
      L.push(padW(String(i + 1), 3, true) + ' ' + (x.名称 || String(x.物品ID)) + '  [' + x.物品ID + ']');
      if (x.说明) L.push('     说明：' + (x.说明标记 || x.说明));
      if (x.需求碎片) L.push('     招募所需：' + x.需求碎片 + ' 个碎片');
      if (x.属性加成) {
        const a = x.属性加成;
        L.push('     上阵属性加成：生命 ' + a.生命 + ' / 攻击 ' + a.攻击 + ' / 防御 ' + a.防御 + ' / 忍术 ' + a.忍术);
      }
      if (x.掉落) {
        const fmt = (l) => l.map((d) => d.名称 + '×' + d.数量).join('、');
        if (x.掉落.固定 && x.掉落.固定.length) L.push('     固定掉落：' + fmt(x.掉落.固定));
        if (x.掉落.随机 && x.掉落.随机.length) L.push('     随机掉落：' + fmt(x.掉落.随机));
      }
      if (x.忍者) {
        const n = x.忍者;
        const txt = (s) => s && (s.说明标记 || s.说明);
        for (const s of (n.技能列表 || [])) {
          const extra = (s.槽位 === '奥义' && s.冷却 != null)
            ? '（冷却 ' + s.冷却 + ' / 进场 ' + s.进场冷却 + ' / 查克拉 ' + s.查克拉 + '）'
            : '';
          L.push('     ' + s.槽位 + '：' + s.名称 + extra +
            (s.图标 ? '（图标：' + s.图标 + '）' : ''));
          if (txt(s)) L.push('           ' + txt(s));
        }
      }
    });
  }


  const missing = out.商品.filter((x) => !x.图片).map((x) => String(x.物品ID));
  if (missing.length) {
    L.push('');
    L.push('缺少图片的物品 ID：' + missing.join(', '));
    L.push('（图片只能来自游戏真实请求。重新抓一次，把商城特惠的商品卡片上下滚动一遍再退出，即可补齐。）');
  }

  const noName = out.商品.filter((x) => !x.名称).map((x) => String(x.物品ID));
  if (noName.length) {
    L.push('');
    L.push('待补名称的物品 ID：' + noName.join(', '));
    L.push('（协议里没有物品名。把名称补进 %APPDATA%\\naruto-online-launcher\\shop-item-names.json 的对应键即可长期生效。）');
  }

  return L.join('\r\n');
}

async function runShopExport(opts) {
  const { app, shell } = require('electron');
  const userData = app.getPath('userData');

  let out = null;
  let error = '';
  let netlog = null;
  let stats = null;
  let icons = new Map();          // 会话里抓到的所有图标（物品 ID 与 src ID 都可能在里面）
  let resolved = new Map();       // 物品ID → { buf, ext }（按 src 兜底解析后的结果）
  let meta = new Map();           // 物品ID → { name, archiveName, src, desc, rewardId }
  let rewardMap = new Map();      // rewardId → [{itemId,name,num,sure}]
  let ninjaOf = new Map();        // 物品ID → { 忍者ID, 奥义, 普攻, 追打, 被动[] }
  let skillIcons = new Map();     // 技能图标ID → { buf, ext, url }
  let skillIconTotal = 0;
  let missingIcons = [];
  let responseCount = 0;
  let jsonl = null;
  let cfgNote = '';
  let buildDirs = [];
  let hoverNotes = [];

  try {
    netlog = (opts && opts.netlog) || await waitForNetlog(userData, opts && opts.mainPid);
    const stream = extractGameStream(netlog, [CMD_SHOP, CMD_ACTIVITY]);
    stats = stream.stats || null;

    const shop = parseShop(stream.rx);
    if (!shop) throw new Error('抓包里没有商城商品数据（1048608 响应为空）。可能没打开商城特惠，或抓到的是旧模式下的 net-log。');

    responseCount = shop.responses.length;
    const activity = parseActivity(stream.rx);
    const names = loadNames(userData);
    const items = shop.items;
    const itemIds = items.map((x) => String(x.itemId));
    const idSet = new Set(itemIds);

    jsonl = (opts && opts.jsonl) || findSessionJsonl(userData, netlog);

    // ---------- 配置表：名称 / 说明 / 图标 ID / 掉落组 ----------
    buildDirs = await resolveBuildDirs(jsonl);
    const dirHints = await resolveDirHints(jsonl);
    let common = new Map();
    let archive = new Map();
    let fashion = new Map();
    let propItems = new Map();
    const cfgLog = [];
    cfgLog.push('商城响应=' + responseCount + '条/合并' + items.length + '件');
    try {
      const got = await loadCommonItems(userData, buildDirs, dirHints);
      common = got.map;
      cfgLog.push('物品表=' + (common.size ? common.size + '条/' + got.from : '未取到'));
    } catch (e) {
      cfgLog.push('物品表失败:' + ((e && e.message) || String(e)));
    }

    // 时装碎片（239xxxxx）：物品表和图鉴里都没有，单独一张表
    const fashionCands = itemIds.filter((id) => id.indexOf('239') === 0 && !common.has(id));
    if (fashionCands.length) {
      try {
        const got = await loadFashionItems(userData, buildDirs, dirHints);
        fashion = got.map;
        cfgLog.push('时装碎片=' + (fashion.size ? fashion.size + '条/' + got.from : '未取到'));
      } catch (e) {
        cfgLog.push('时装碎片失败:' + ((e && e.message) || String(e)));
      }
    }

    // 勾玉 / 符石（407 / 440）：物品表和图鉴里都没有，名称/属性在 item3.pkg
    const propCands = itemIds.filter((id) => (id.indexOf('407') === 0 || id.indexOf('440') === 0) && !common.has(id));
    if (propCands.length) {
      try {
        const got = await loadPropItems(userData, buildDirs, dirHints);
        propItems = got.map;
        cfgLog.push('勾玉/符石=' + (propItems.size ? propItems.size + '条/' + got.from : '未取到'));
      } catch (e) {
        cfgLog.push('勾玉/符石失败:' + ((e && e.message) || String(e)));
      }
    }

    // 只在配置表里查不到的（例如忍者碎片）才去图鉴包里找
    const lacking = new Set(itemIds.filter((id) => !common.has(id)));
    if (lacking.size) {
      try {
        archive = await fetchArchives(userData, buildDirs, lacking);
        cfgLog.push('图鉴=' + archive.size + '/' + lacking.size);
      } catch (e) {
        cfgLog.push('图鉴失败:' + ((e && e.message) || String(e)));
      }
    }

    // 掉落表（只要有一件带 rewardId 就加载）
    const hasReward = itemIds.some((id) => {
      const c = common.get(id);
      return c && c.rewardId && c.rewardId !== '0';
    });
    if (hasReward) {
      try {
        const got = await loadRewards(userData, buildDirs, dirHints);
        rewardMap = got.map;
        cfgLog.push('掉落表=' + (rewardMap.size ? rewardMap.size + '组/' + got.from : '未取到'));
      } catch (e) {
        cfgLog.push('掉落表失败:' + ((e && e.message) || String(e)));
      }
    }

    // 通灵兽碎片（224xxxxx）：物品表和图鉴里都没有，单独一张表
    let beast = new Map();
    let beastStates = [];
    const beastCands = itemIds.filter((id) => id.indexOf('224') === 0 && !common.has(id));
    if (beastCands.length) {
      try {
        const got = await loadBeastFragments(userData, buildDirs, dirHints);
        beast = got.map;
        cfgLog.push('通灵兽碎片=' + (beast.size ? beast.size + '条/' + got.from : '未取到'));
        const st = await loadSkillStates(userData, buildDirs, dirHints);
        beastStates = st.words;
        // 上阵属性加成
        try {
          const mon = await loadMonsterCfg(userData, buildDirs, dirHints);
          if (mon.buf) {
            let n = 0;
            for (const id of beastCands) {
              const b = beast.get(id);
              if (!b) continue;
              const attrs = parseMonsterAttr(mon.buf, String(Number(id) - 2410000), String(b.name).replace(/碎片$/, ''));
              if (attrs) { b.attrs = attrs; n++; }
            }
            cfgLog.push('通灵兽属性=' + n + '/' + beastCands.length + '/' + mon.from);
          }
        } catch (e) {
          cfgLog.push('通灵兽属性失败:' + ((e && e.message) || String(e)));
        }
      } catch (e) {
        cfgLog.push('通灵兽碎片失败:' + ((e && e.message) || String(e)));
      }
    }

    for (const id of itemIds) {
      const c = common.get(id);
      const a = archive.get(id);
      const b = beast.get(id);
      const f = fashion.get(id);
      const p = propItems.get(id);
      let desc = c && c.desc
        ? (c.extraDesc ? c.desc + ' ' + c.extraDesc : c.desc)
        : ((a && a.desc) || (f && f.desc) || '');
      let descMarked = '';
      if (!desc && b) {
        const h = markHighlights(b.desc || '', beastStates);
        desc = h.plain;
        descMarked = h.marked;
      }
      if (!desc && p) desc = p.desc || '';
      meta.set(id, {
        // XML 的 name 是配置里的正名；碎片在图鉴里只有「蝎[绯流琥]」，商城显示的是「蝎[绯流琥]碎片」，
        // 所以图鉴名排在人工核对过的缓存之后
        name: (c && c.name) || (f && f.name) || (b && b.name) || (p && p.name) || '',
        archiveName: (a && a.name) || '',
        src: (c && c.src) || '',
        desc: desc || '',
        descMarked: descMarked || '',
        rewardId: (c && c.rewardId) || '',
        need: (b && b.need) || 0,
        attrs: (b && b.attrs) || null
      });
    }

    // ---------- 忍者技能（商品里有碎片才加载，省 30 MB） ----------
    const fragIds = itemIds.filter((id) => id.indexOf('204') === 0);
    if (fragIds.length) {
      try {
        const idx = await loadNinjaIndex(userData, buildDirs, dirHints);
        const nsGot = await loadNinjaSkills(userData, buildDirs, dirHints);
        const stGot = await loadSkillStates(userData, buildDirs, dirHints);
        const skGot = await loadSkills(userData, buildDirs, stGot.words, dirHints);
        cfgLog.push('图鉴索引=' + (idx.buf ? idx.from : '未取到'));
        cfgLog.push('忍者技能=' + (nsGot.map.size ? nsGot.map.size + '条/' + nsGot.from : '未取到'));
        cfgLog.push('状态词表=' + (stGot.words.length ? stGot.words.length + '个/' + stGot.from : '未取到'));
        cfgLog.push('技能表=' + (skGot.map.size ? skGot.map.size + '条/' + skGot.from : '未取到'));

        const ninjaMap = loadNinjaMap(userData);
        let mapDirty = false;
        const reliableIds = new Set();
        const unresolved = [];
        // 抓包里悬停卡片时请求过的忍者头像 ID（顺序不可靠，但集合可信）：
        // 图鉴同名多形态时，用它优先选中卡片实际对应的那个形态。
        let headIds = [];
        try { headIds = await collectHeadNinjas(jsonl); } catch (e) { /* ignore */ }
        for (const id of fragIds) {
          const desc = meta.get(id).desc || '';
          const m = FRAGMENT_DESC_RE.exec(desc);
          // 先用手工/截图核对过的种子映射；图鉴同形态经常缺名或后缀不一致，不能让它抢先
          let ninjaId = null;
          if (ninjaMap[id] && nsGot.map.has(String(ninjaMap[id]))) ninjaId = String(ninjaMap[id]);
          if (!ninjaId && m) {
            const cands = resolveNinjaIds(idx.buf, m[1].trim());
            // 优先选「抓包头像集合里出现过、且有技能数据」的候选
            for (const c of cands) {
              if (headIds.indexOf(c) >= 0 && nsGot.map.has(c)) { ninjaId = c; break; }
            }
            if (!ninjaId) ninjaId = pickNinjaId(idx.buf, m[1].trim(), nsGot.map);
          }
          if (!ninjaId) {
            unresolved.push({ id, name: (m && m[1].trim()) || meta.get(id).name || '' });
            continue;
          }
          if (ninjaMap[id] !== Number(ninjaId) && ninjaMap[id] !== ninjaId) { ninjaMap[id] = Number(ninjaId); mapDirty = true; }
          const blocks = buildSkillBlocks(nsGot.map.get(ninjaId), skGot.map);
          if (blocks) {
            ninjaOf.set(id, { 忍者ID: Number(ninjaId), 技能列表: blocks });
            reliableIds.add(id);
          }
        }

        // 图鉴里查不到的（或候选里没有头像集合命中的），用技能描述打分兜底；不再做 1:1 排除
        const still = unresolved.filter((f) => !ninjaOf.has(f.id));
        if (still.length) {
          try {
            const usedIds = new Set([...ninjaOf.values()].map((x) => String(x.忍者ID)));
            const freeHeads = headIds.filter((h) => !usedIds.has(h));
            const got = autoResolveNinjas(still, freeHeads, nsGot.map, skGot.map);
            for (const [itemId, nid] of got.assigned) {
              const blocks = buildSkillBlocks(nsGot.map.get(String(nid)), skGot.map);
              if (!blocks) continue;
              ninjaOf.set(itemId, { 忍者ID: Number(nid), 技能列表: blocks });
              // 自动推断只用于本次导出，不写入 shop-ninja-map.json：避免一次猜错长期生效
            }
            if (got.notes.length) cfgLog.push('自动推断：' + got.notes.join('；'));
          } catch (e) {
            cfgLog.push('头像反推失败:' + ((e && e.message) || String(e)));
          }
        }
        if (mapDirty) saveNinjaMap(userData, ninjaMap);
        // 保留映射/图鉴/名称评分优先；只返回仍缺信息项，绝不进入 mapDirty。
        const hover = resolveNinjasByHover({ fragIds, ninjaOf, reliableIds,
          capture: await collectHoverSegments(jsonl), ninjaSkills: nsGot.map, skills: skGot.map });
        hoverNotes = hover.notes;
        for (const [id, info] of hover.assigned) ninjaOf.set(id, info);
        if (hoverNotes.length) cfgLog.push(hoverNotes.join('；'));
        const noSkill = fragIds.filter((id) => !ninjaOf.has(id));
        if (noSkill.length) cfgLog.push('技能未解析：' + noSkill.join(','));
      } catch (e) {
        cfgLog.push('技能加载失败:' + ((e && e.message) || String(e)));
      }
    }

    // ---------- 忍者技能图标 ----------
    // 悬停忍者碎片时客户端会请求 assets/skill/<目录>/<SkillCFG.iconId>.png；
    // 没有响应体的按真实 URL 补下载，保存为 images/技能_<图标ID>.png。
    if (ninjaOf.size) {
      const skillIconIds = new Set();
      for (const info of ninjaOf.values()) {
        for (const s of (info.技能列表 || [])) if (s.图标ID) skillIconIds.add(String(s.图标ID));
      }
      skillIconTotal = skillIconIds.size;
      if (skillIconTotal) {
        try {
          const gotSkillIcons = await collectSkillIcons(jsonl, skillIconIds);
          for (const [id, info] of gotSkillIcons.found) {
            if (info.buf) skillIcons.set(String(id), info);
          }
          // 抓包里没有请求的（常见于客户端走了旧资源版本缓存）再按资源版本兜底探测
          let missingSkills = [...skillIconIds].filter((id) => !skillIcons.has(id));
          if (missingSkills.length) {
            try {
              await fillMissingSkillIcons(userData, skillIcons, missingSkills,
                gotSkillIcons.builds, gotSkillIcons.dirs, buildDirs, cfgLog, gotSkillIcons.found);
            } catch (e) {
              cfgLog.push('技能图标兜底失败:' + ((e && e.message) || String(e)));
            }
            missingSkills = [...skillIconIds].filter((id) => !skillIcons.has(id));
          }
          if (missingSkills.length) cfgLog.push('技能图标缺失=' + missingSkills.length + '/' + skillIconTotal);
          else cfgLog.push('技能图标=' + skillIcons.size + '/' + skillIconTotal);
          for (const info of ninjaOf.values()) {
            for (const s of (info.技能列表 || [])) {
              const icon = skillIcons.get(String(s.图标ID));
              if (icon) s.图标 = 'images/技能_' + s.图标ID + '.' + icon.ext;
            }
          }
        } catch (e) {
          cfgLog.push('技能图标提取失败:' + ((e && e.message) || String(e)));
        }
      }
    }

    cfgNote = cfgLog.join('；');

    // ---------- 图标：先按物品 ID，再按 src（礼包共用通用图标） ----------
    const iconIds = new Set(idSet);
    for (const id of itemIds) {
      const src = meta.get(id).src;
      if (src) iconIds.add(String(src));
    }

    let iconMap = { found: new Map(), missing: [...iconIds] };
    try {
      iconMap = await collectIcons(jsonl, iconIds);
    } catch (e) {
      error = '图标提取失败：' + ((e && e.message) || String(e));
    }

    // 只有 URL 没有响应体的，按真实 URL 补下载（走同一层缓存，第二次导出可离线）
    for (const [, info] of iconMap.found) {
      if (info.buf || !info.url) continue;
      const got = await loadCached(userData, info.url, 8000);
      if (got.buf && got.buf.length) info.buf = got.buf;
    }

    icons = new Map();
    for (const [id, info] of iconMap.found) if (info.buf) icons.set(String(id), info);

    resolved = new Map();
    // 图标以物品表 <src> 为准（客户端加载 src.png）；物品自身 ID 只作 src 缺失/取不到时的兜底。
    for (const id of itemIds) {
      const src = meta.get(id).src;
      const info = (src ? icons.get(String(src)) : null) || icons.get(id);
      if (info) resolved.set(id, info);
    }
    missingIcons = itemIds.filter((id) => !resolved.has(id));

    const nowSec = (activity && activity.serverNow) || Math.floor(Date.now() / 1000);
    out = buildOutput({ activity, range: shop.last.range, items, names, resolved, meta, nowSec, rewardMap, ninjaOf, common });

    // 名称缓存：新出现的 ID 留空占位，方便用户补
    let dirty = false;
    for (const x of items) {
      const k = String(x.itemId);
      const nm = displayName(k, meta.get(k).name || meta.get(k).archiveName || '');
      if (!(k in names)) { names[k] = nm; dirty = true; }
      else if (!names[k] && nm) { names[k] = nm; dirty = true; }
      else if (nm && k.indexOf('239') === 0 && names[k] !== nm) { names[k] = nm; dirty = true; }
      else if (names[k] && k.indexOf('204') === 0 && names[k].indexOf('碎片') < 0) { names[k] = names[k] + '碎片'; dirty = true; }
    }
    if (dirty) saveNames(userData, names);
  } catch (e) {
    error = (e && e.message) || String(e);
  }

  let dir = (opts && opts.outDir) || path.join(app.getPath('desktop'), '火影商城特惠', '商城特惠_' + timestamp());
  let dirNote = '';
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    dir = path.join(userData, '火影商城特惠', '商城特惠_' + timestamp());
    fs.mkdirSync(dir, { recursive: true });
    dirNote = '桌面不可写，已改为输出到：' + dir;
  }

  const files = { json: '', txt: '', diag: '', images: 0 };
  let skillImages = 0;
  const imageWriteNotes = [], writtenItems = new Map(), writtenSkills = new Map();
  const skillFailure = new Map();
  const hasNinja = item => item.忍者 && Number.isSafeInteger(Number(item.忍者.忍者ID)) && Number(item.忍者.忍者ID) > 0;

  if (out) {
    // 图标引用先前由解析阶段生成，此处只以实际写入并读回验证的文件为准。
    // 分母只来自已识别忍者的真实图标 ID；未知忍者不补造五项技能。
    const expectedSkills = new Set();
    for (const item of out.商品) {
      if (!hasNinja(item)) continue;
      for (const skill of (item.忍者 && Array.isArray(item.忍者.技能列表) ? item.忍者.技能列表 : [])) {
        if (Number.isSafeInteger(Number(skill.图标ID)) && Number(skill.图标ID) > 0) expectedSkills.add(String(skill.图标ID));
      }
    }
    skillIconTotal = expectedSkills.size;
    let imageDirReady = false;
    try {
      fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
      imageDirReady = true;
    } catch (e) {
      imageWriteNotes.push('图片目录创建失败；所有图片引用已清除');
    }
    const writeImage = (name, info) => {
      if (!imageDirReady) return { reason: '图片目录创建失败' };
      const buf = info && info.buf;
      const ext = Buffer.isBuffer(buf) && imageExtOf(buf);
      if (!ext ||
          (ext === 'png' && !buf.slice(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) ||
          (ext === 'gif' && !/^GIF8[79]a$/.test(buf.slice(0, 6).toString('latin1'))) ||
          (ext === 'jpg' && buf[2] !== 0xFF)) {
        return { reason: '无效图片或响应体缺失' };
      }
      const ref = 'images/' + name + '.' + ext, file = path.join(dir, ref);
      let existed = false, wrote = false;
      try {
        existed = fs.existsSync(file);
        fs.writeFileSync(file, buf);
        wrote = true;
        const saved = fs.readFileSync(file);
        if (!saved.equals(buf)) throw new Error('image verification');
        return { ref };
      } catch (e) {
        // 仅清理由本次输出新建或写坏的单个文件，不扫描/清理其它目录。
        try { if ((!existed || wrote) && fs.existsSync(file)) fs.unlinkSync(file); } catch (cleanupError) { /* 引用仍清除 */ }
        return { reason: wrote ? '图片写入校验失败' : '图片写入失败' };
      }
    };
    for (const item of out.商品) {
      const id = String(item.物品ID);
      const saved = writeImage(id, resolved.get(id));
      item.图片 = saved.ref || '';
      if (saved.ref) writtenItems.set(id, saved.ref);
      else imageWriteNotes.push('商品图片 ' + id + '：' + saved.reason);
    }
    for (const id of expectedSkills) {
      const saved = writeImage('技能_' + id, skillIcons.get(id));
      if (saved.ref) writtenSkills.set(id, saved.ref);
      else {
        skillFailure.set(id, saved.reason);
        imageWriteNotes.push('技能图片 ' + id + '：' + saved.reason);
      }
    }
    for (const item of out.商品) {
      for (const skill of (item.忍者 && Array.isArray(item.忍者.技能列表) ? item.忍者.技能列表 : [])) {
        const ref = hasNinja(item) && writtenSkills.get(String(skill.图标ID));
        if (ref) skill.图标 = ref;
        else delete skill.图标;
      }
    }
    files.images = writtenItems.size;
    skillImages = writtenSkills.size;
    missingIcons = out.商品.filter(item => !item.图片).map(item => String(item.物品ID));

    const ctx = {};
    files.json = path.join(dir, '商城特惠.json');
    fs.writeFileSync(files.json, JSON.stringify(out, null, 2), 'utf8');

    files.txt = path.join(dir, '商城特惠.txt');
    fs.writeFileSync(files.txt, buildText(ctx, out), 'utf8');
  }

  const fragments = out ? out.商品.filter(item => String(item.物品ID).indexOf('204') === 0) : [];
  const parsedNinjas = fragments.filter(hasNinja);
  const fragNoNinja = fragments.filter(item => parsedNinjas.indexOf(item) < 0);
  const emptySkills = parsedNinjas.filter(item => !Array.isArray(item.忍者.技能列表) || !item.忍者.技能列表.length);
  const missingSkillDetails = [];
  for (const item of parsedNinjas) {
    for (const skill of (Array.isArray(item.忍者.技能列表) ? item.忍者.技能列表 : [])) {
      if (!skill.图标) missingSkillDetails.push(String(item.物品ID) + ' ' + item.名称 + '；技能 ' +
        (skill.名称 || '（未命名）') + '；图标 ' + (skill.图标ID || '（无）') + '；原因：' +
        (skill.图标ID ? (skillFailure.get(String(skill.图标ID)) || '图标响应体缺失或无效图片') : '图标标识缺失或无效'));
    }
  }
  const needDiag = !!error || !out || missingIcons.length || (skillImages < skillIconTotal) ||
    fragNoNinja.length || emptySkills.length || missingSkillDetails.length || imageWriteNotes.length || hoverNotes.length ||
    (out && out.商品.some((x) => !x.说明));
  if (needDiag) {
    const L = [];
    L.push('商城特惠导出诊断');
    L.push('时间：' + new Date().toLocaleString());
    L.push('netlog：' + (netlog || '（未找到）'));
    L.push('http jsonl：' + (jsonl || '（未找到）'));
    L.push('商品数：' + (out ? out.商品.length : 0));
    L.push('忍者碎片数：' + fragments.length);
    L.push('已解析忍者：' + parsedNinjas.length + '/' + fragments.length);
    L.push('商品响应条数：' + responseCount + (responseCount > 1 ? '（采用最后一条）' : ''));
    L.push('图片：' + files.images + '/' + (out ? out.商品.length : 0));
    L.push('有效技能图标：' + skillImages + '/' + skillIconTotal + '（仅已识别技能的实际图标，不为未知忍者虚构分母）');
    if (buildDirs.length) L.push('候选资源目录：' + buildDirs.join(', '));
    if (cfgNote) L.push('配置表（写入前的读取统计）：' + cfgNote);
    for (const item of fragNoNinja) L.push('未识别忍者：' + item.物品ID + ' ' + item.名称 +
      '；原因：映射/图鉴/名称证据未解析到忍者，悬停条件未通过或配置缺失');
    for (const item of emptySkills) L.push('空技能列表：' + item.物品ID + ' ' + item.名称 +
      '；忍者 ' + item.忍者.忍者ID + '；原因：技能列表为空，未取得有效可见技能配置');
    for (const detail of missingSkillDetails) L.push('缺失技能图标：' + detail);
    for (const note of imageWriteNotes) L.push('图片输出：' + note);
    if (hoverNotes.length) {
      L.push('悬停补全条件证据（非 HTTP 直接商品关系，不持久化推断）：');
      for (const note of hoverNotes) L.push('  ' + note);
    }
    if (out) {
      const noDesc = out.商品.filter((x) => !x.说明).map((x) => String(x.物品ID));
      if (noDesc.length) L.push('没有说明的物品 ID：' + noDesc.join(', '));
      const noName = out.商品.filter((x) => !x.名称).map((x) => String(x.物品ID));
      if (noName.length) L.push('没有名称的物品 ID：' + noName.join(', '));
      if (fragNoNinja.length) L.push('没查到忍者技能的物品 ID：' + fragNoNinja.map(item => item.物品ID).join(', '));
      const noDrop = out.商品.filter((x) => !x.掉落 && String(x.物品ID).indexOf('204') !== 0).map((x) => String(x.物品ID));
      if (noDrop.length) L.push('没有掉落数据的物品 ID：' + noDrop.join(', '));
    }
    if (missingIcons.length) L.push('缺失图片的物品 ID：' + missingIcons.join(', '));
    if (error) L.push('错误：' + error);
    if (dirNote) L.push(dirNote);
    if (stats && stats.length) {
      L.push('');
      L.push('socket 统计（按商城命令命中、帧数排序）：');
      for (const s of stats) {
        L.push('  sock ' + s.id + ' ' + (s.addr || '') + '  帧=' + s.frames + '  命中=' + s.hits + '  rx=' + s.rxLen);
      }
    }
    try {
      const diagPath = path.join(dir, '导出诊断.txt');
      fs.writeFileSync(diagPath, L.join('\r\n'), 'utf8');
      files.diag = diagPath;
    } catch (e) {
      error = (error ? error + '；' : '') + '诊断文件写入失败';
    }
  }

  try {
    shell.showItemInFolder(files.json || dir);
  } catch (e) { /* ignore */ }

  return { dir, files, count: out ? out.商品.length : 0, images: files.images, skillImages, error, hoverNotes };
}

module.exports = {
  runShopExport,
  parseShop,
  parseActivity,
  parseItem,
  decodeFrame,
  fmtTime,
  weekdayOf,
  fmtTimeW,
  collectIcons,
  collectSkillIcons,
  fillMissingSkillIcons,
  findSessionJsonl,
  resolveBuildDirs,
  resolveFallbackBuildDirs,
  loadLocalItemIcons,
  resolveDirHints,
  collectHeadNinjas,
  collectHoverSegments,
  resolveNinjasByHover,
  autoResolveNinjas,
  parseItemXml,
  loadCommonItems,
  loadRewards,
  loadNinjaIndex,
  loadNinjaSkills,
  loadSkills,
  loadSkillStates,
  parseStateWords,
  markHighlights,
  markStates,
  parseRewards,
  parseNinjaSkills,
  parseSkills,
  buildText,
  buildOutput,
  loadBeastFragments,
  parseBeastFragments,
  loadFashionItems,
  parseFashionItems,
  loadPropItems,
  parsePropItems,
  loadMonsterCfg,
  parseMonsterAttr,
  resolveNinjaIds,
  pickNinjaId,
  buildSkillBlocks,
  displayName,
  slotOfDisplayType,
  buildDrops,
  loadCached,
  fetchArchives,
  inflateAny,
  cjkStrings,
  loadNames,
  saveNames,
  loadNinjaMap,
  saveNinjaMap,
  NINJA_ID_SEED,
  remainingOf,
  NAME_SEED
};
