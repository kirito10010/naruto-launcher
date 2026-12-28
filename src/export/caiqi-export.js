// caiqi-export.js —— 「彩旗献礼」纪念商店抓包导出（独立模块）
//
// 数据来源与商城特惠一致：
//   · net-log 的 1048608 响应：商品列表（槽位 / 物品ID / 限购 / 价格 / 货币 / 当日窗口）
//   · net-log 的 199458 响应：活动 800252 = 彩旗献礼（名称 / 起止时间 / 服务器时间）
//   · 本地配置（CommonItemCFG / 图鉴 / 掉落表 / 忍者技能 / 通灵兽）补名称、说明、掉落、属性
//   · 会话 http-*.jsonl 里的 bag/item 图标与 head_176_68 头像，用于图片和忍者 ID 校正
//
// 与商城特惠的差异：
//   1. 活动固定为 800252，商店 ID = 1600504；
//   2. 忍者 ID 优先用「悬停头像顺序」校正，避免图鉴同名形态配错；
//   3. 输出按「忍者碎片 / 通灵兽碎片 / 礼包 / 技能书 / 材料 / 勾玉」分组。
//
// 不修改 shop-export.js 的现有逻辑；本模块只复用其导出的解析/配置/图标函数。
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const shop = require('./shop-export');
const { extractGameStream, waitForNetlog, frames, pb } = require('./export');

const ACTIVITY_CMD = 199458;
const SHOP_CMD = 1048608;
const ACTIVITY_ID = 800252;
const ACTIVITY_NAME = '彩旗献礼';
const SHOP_ID = ACTIVITY_ID * 2;

// f9：0=元宝，1=点券。
// 彩旗献礼里 f9=1 的商品同时接受等额元宝（游戏内显示「元宝250 或 点券250」）；
// f9=0 的商品只能用元宝（如「大蛇丸[忍界大战]碎片 30 元宝」）。
const CURRENCY = { 0: '元宝', 1: '点券' };
const CURRENCY_ITEM_ID = { 元宝: '11300003', 点券: '11100002' };

const CAT_ORDER = ['忍者碎片', '通灵兽碎片', '礼包', '技能书', '材料', '勾玉/符石', '时装碎片', '其他'];
const FRAGMENT_DESC_RE = /招募，升星(.+?)所需材料/;

const g = (f, n) => { for (const [fn, v] of f) if (fn === n) return v; return undefined; };
const ga = (f, n) => f.filter(([fn]) => fn === n).map(([, v]) => v);
const isNum = (v) => typeof v === 'number';

function daysBetween(a, b) {
  if (!isNum(a) || !isNum(b) || b <= a) return null;
  return Math.round((b - a + 1) / 86400);
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function categoryOf(itemId) {
  const id = String(itemId);
  if (id.indexOf('204') === 0) return '忍者碎片';
  if (id.indexOf('224') === 0) return '通灵兽碎片';
  if (id.indexOf('239') === 0) return '时装碎片';
  if (id.indexOf('407') === 0 || id.indexOf('440') === 0) return '勾玉/符石';
  if (id.indexOf('1062') === 0 || id.indexOf('1060') === 0) return '技能书';
  if (id === '10190675' || id === '10190676' || id.indexOf('108') === 0) return '材料';
  if (id.indexOf('1019') === 0) return '礼包';
  return '其他';
}

function currencyIconPath(name) {
  return 'images/货币_' + name + '.png';
}

// 价格选项：元宝在前、点券在后，与游戏内「元宝X 或 点券X」一致。
function priceOptionsOf(item) {
  const price = item.price;
  if (!isNum(price)) return [];
  if (item.currency === 0) {
    return [{ 货币: '元宝', 价格: price, 图标: currencyIconPath('元宝') }];
  }
  if (item.currency === 1) {
    return [
      { 货币: '元宝', 价格: price, 图标: currencyIconPath('元宝') },
      { 货币: '点券', 价格: price, 图标: currencyIconPath('点券') }
    ];
  }
  return [{ 货币: CURRENCY[item.currency] || ('货币' + item.currency), 价格: price, 图标: '' }];
}

// ---------- 活动 ----------
function findActivity(rx) {
  for (const [cmd, payload] of frames(rx)) {
    if (cmd !== ACTIVITY_CMD) continue;
    const d = shop.decodeFrame(payload);
    if (!d || !d.fields) continue;
    for (const v of ga(d.fields, 2)) {
      let f;
      try { f = pb(v); } catch (e) { continue; }
      if (!f || g(f, 1) !== ACTIVITY_ID) continue;
      const name = g(f, 2);
      return {
        id: ACTIVITY_ID,
        name: Buffer.isBuffer(name) ? name.toString('utf8').trim() : '',
        start: isNum(g(f, 3)) ? g(f, 3) : null,
        end: isNum(g(f, 4)) ? g(f, 4) : null,
        serverNow: isNum(g(f, 12)) ? g(f, 12) : null
      };
    }
  }
  return null;
}

// ---------- 商品列表 ----------
// 只保留时间范围与 800252 一致的 1048608 响应；多条响应按槽位合并（后到覆盖先到）。
function parseCaiqiShop(rx, activity) {
  const all = shop.parseShop(rx);
  if (!all || !all.responses.length) return null;

  let responses = all.responses;
  if (activity && isNum(activity.start) && isNum(activity.end)) {
    const exact = responses.filter((r) => r.range &&
      r.range.start === activity.start && r.range.end === activity.end);
    if (exact.length) responses = exact;
    else responses = [];
  }
  if (!responses.length) return null;

  const merged = new Map();
  for (const r of responses) {
    for (const it of r.items) {
      const key = isNum(it.slot) ? 's' + it.slot : 'i' + it.itemId;
      merged.set(key, it);
    }
  }
  const items = [...merged.values()].sort((a, b) => (a.slot || 0) - (b.slot || 0));
  if (!items.length) return null;
  return { responses, last: responses[responses.length - 1], items };
}

// ---------- 悬停头像 ----------
// 客户端按商品卡片顺序请求 head_176_68/<忍者ID>.png；保留顺序（相邻去重）。
function collectHeadSequence(jsonlPath) {
  return new Promise((resolve) => {
    const reqSeq = [];
    const resSeq = [];
    let lastReq = null;
    let lastRes = null;
    if (!jsonlPath || !fs.existsSync(jsonlPath)) return resolve(reqSeq);

    const rl = readline.createInterface({ input: fs.createReadStream(jsonlPath, 'utf8') });
    rl.on('line', (line) => {
      if (!line || line.indexOf('head_176_68') < 0) return;
      let o;
      try { o = JSON.parse(line); } catch (e) { return; }
      if (o.type !== 'req' && o.type !== 'res') return;
      const m = /head_176_68\/(\d+)\.png/.exec(o.url || '');
      if (!m) return;
      if (o.type === 'req') {
        if (m[1] !== lastReq) { reqSeq.push(m[1]); lastReq = m[1]; }
      } else {
        if (m[1] !== lastRes) { resSeq.push(m[1]); lastRes = m[1]; }
      }
    });
    rl.on('close', () => resolve(reqSeq.length ? reqSeq : resSeq));
    rl.on('error', () => resolve(reqSeq.length ? reqSeq : resSeq));
  });
}

function skillTextOf(ninjaId, ninjaSkills, skills) {
  const nb = ninjaSkills.get(String(ninjaId));
  if (!nb) return '';
  let text = '';
  for (const sid of [].concat(nb.normals || [], nb.specials || [], nb.skills || [])) {
    const s = skills.get(String(sid));
    if (s && s.desc) text += s.desc;
  }
  return text;
}

// 悬停一个忍者卡片时，客户端按「头像 → 技能图标 × N」的顺序发请求。
// 这里把请求切成「每个忍者一段」，段的顺序就是商品卡片顺序，段内技能图标顺序就是浮窗顺序。
function collectSkillSegments(jsonlPath) {
  return new Promise((resolve) => {
    const segs = [];
    let cur = null;
    if (!jsonlPath || !fs.existsSync(jsonlPath)) return resolve(segs);
    const rl = readline.createInterface({ input: fs.createReadStream(jsonlPath, 'utf8') });
    rl.on('line', (line) => {
      if (!line || (line.indexOf('head_176_68') < 0 && line.indexOf('/assets/skill/') < 0)) return;
      let o;
      try { o = JSON.parse(line); } catch (e) { return; }
      if (o.type !== 'req') return;
      const url = o.url || '';
      let m = /head_176_68\/(\d+)\.png/.exec(url);
      if (m) {
        cur = { ninja: m[1], skillIds: [] };
        segs.push(cur);
        return;
      }
      m = /\/assets\/skill\/[^/]*\/(\d+)\.(png|jpg|jpeg|gif|webp)/i.exec(url);
      if (m && cur) cur.skillIds.push(m[1]);
    });
    rl.on('close', () => resolve(segs));
    rl.on('error', () => resolve(segs));
  });
}

function countOccurrences(text, word) {
  if (!text || !word) return 0;
  let n = 0;
  let from = 0;
  while ((from = text.indexOf(word, from)) >= 0) { n++; from += 1; }
  return n;
}

// 共享实现已保留技能 ID / SkillCFG.iconId 与浮窗显示语义。
function buildSkillBlocksWithId(ns, skills) {
  return shop.buildSkillBlocks(ns, skills);
}

function applySkillSegment(blocks, seg, definitions) {
  if (!seg || !blocks.length) return;
  const ids = seg.skillIds || [];
  // 完整的同一头像请求段才可按浮窗顺序覆盖；缓存命中导致缺图时不能挪位。
  if (ids.length === blocks.length && ids.every((id) => /^\d+$/.test(id) && Number(id) > 0)) {
    blocks.forEach((s, i) => { s.图标ID = Number(ids[i]); });
    return;
  }
  // 不完整段只接受唯一同名证据。图标 ID 不是技能 ID，要同时查 iconId。
  for (const s of blocks) {
    const matches = [...new Set(ids)].filter((id) => {
      const names = new Set();
      const direct = definitions.get(String(id));
      if (direct && direct.name) names.add(direct.name);
      for (const [sid, def] of definitions) {
        if (String(def.iconId || sid) === String(id) && def.name) names.add(def.name);
      }
      return names.size === 1 && names.has(s.名称);
    });
    if (matches.length === 1) s.图标ID = Number(matches[0]);
  }
}

// 技能图标：悬停忍者卡片时客户端会请求 assets/skill/<目录>/<技能ID>.png。
// 与商品图一样优先用 CDP 会话里的响应体，缺体时按真实 URL 补下载。
function collectSkillIcons(jsonlPath, idSet) {
  return shop.collectSkillIcons(jsonlPath, idSet);
}

// 忍者 ID 解析：悬停头像优先 → 图鉴/种子兜底
// 头像数量与碎片数量一致时按槽位顺序 1:1（用户逐张悬停的常见情况）；
// 不一致时用「基础名末尾 2 字」在头像技能描述里计分，最高且明显领先才采用。
function resolveNinjaByHeads(ctx) {
  const { fragIds, meta, idxBuf, ninjaSkills, skills, heads, ninjaMap } = ctx;
  const out = new Map();
  const notes = [];
  const used = new Set();
  const fallbackOf = new Map();
  const baseOf = new Map();

  for (const id of fragIds) {
    const desc = (meta.get(id) || {}).desc || '';
    const m = FRAGMENT_DESC_RE.exec(desc);
    const full = m ? m[1].trim() : '';
    baseOf.set(id, full ? ((/^(.+?)\[/.exec(full) || [])[1] || full) : '');
    let nid = null;
    if (full) nid = shop.pickNinjaId(idxBuf, full, ninjaSkills);
    if (!nid && ninjaMap[id] && ninjaSkills.has(String(ninjaMap[id]))) nid = String(ninjaMap[id]);
    if (nid) fallbackOf.set(id, nid);
  }

  if (heads.length === fragIds.length) {
    fragIds.forEach((id, i) => {
      const h = heads[i];
      let nid = null;
      let source = '悬停头像';
      if (ninjaSkills.has(String(h))) nid = String(h);
      else if (fallbackOf.has(id)) { nid = fallbackOf.get(id); source = '悬停头像不在技能表，回退图鉴'; }
      if (nid) { used.add(nid); out.set(id, { 忍者ID: Number(nid), 来源: source, 头像ID: Number(h) }); }
      else notes.push('未解析：' + id);
    });
  } else {
    for (const id of fragIds) {
      const nid = fallbackOf.get(id);
      if (nid && !used.has(nid)) { used.add(nid); out.set(id, { 忍者ID: Number(nid), 来源: '图鉴/种子' }); }
    }
    for (const id of fragIds) {
      if (out.has(id)) continue;
      const base = baseOf.get(id) || '';
      const key = base.length > 2 ? base.slice(-2) : base;
      if (!key) { notes.push('未解析：' + id); continue; }
      const cands = heads.filter((h) => !used.has(h) && ninjaSkills.has(String(h)));
      const scored = cands
        .map((h) => ({ h, n: countOccurrences(skillTextOf(h, ninjaSkills, skills), key) }))
        .filter((x) => x.n > 0)
        .sort((a, b) => b.n - a.n);
      if (scored.length && (scored.length === 1 || scored[0].n > scored[1].n)) {
        const h = scored[0].h;
        used.add(h);
        out.set(id, { 忍者ID: Number(h), 来源: '头像反推（"' + key + '"命中 ' + scored[0].n + ' 次）', 头像ID: Number(h) });
      } else {
        notes.push('未解析：' + id + ' ' + base);
      }
    }
  }

  for (const [id, info] of out) {
    const blocks = buildSkillBlocksWithId(ninjaSkills.get(String(info.忍者ID)), skills);
    if (blocks) info.技能列表 = blocks;
    else notes.push('无技能：' + id);
  }
  return { ninjaOf: out, notes };
}

// ---------- 配置加载 ----------
async function loadConfigs(userData, buildDirs, dirHints, itemIds, cfgLog) {
  let common = new Map();
  let archive = new Map();
  let fashion = new Map();
  let propItems = new Map();
  let rewardMap = new Map();
  let beast = new Map();
  let beastStates = [];

  let got = await shop.loadCommonItems(userData, buildDirs, dirHints);
  common = got.map;
  cfgLog.push('物品表=' + (common.size ? common.size + '条/' + got.from : '未取到'));

  const fashionCands = itemIds.filter((id) => id.indexOf('239') === 0 && !common.has(id));
  if (fashionCands.length) {
    got = await shop.loadFashionItems(userData, buildDirs, dirHints);
    fashion = got.map;
    cfgLog.push('时装碎片=' + (fashion.size ? fashion.size + '条/' + got.from : '未取到'));
  }

  const propCands = itemIds.filter((id) => (id.indexOf('407') === 0 || id.indexOf('440') === 0) && !common.has(id));
  if (propCands.length) {
    got = await shop.loadPropItems(userData, buildDirs, dirHints);
    propItems = got.map;
    cfgLog.push('勾玉/符石=' + (propItems.size ? propItems.size + '条/' + got.from : '未取到'));
  }

  const lacking = new Set(itemIds.filter((id) => !common.has(id)));
  if (lacking.size) {
    archive = await shop.fetchArchives(userData, buildDirs, lacking);
    cfgLog.push('图鉴=' + archive.size + '/' + lacking.size);
  }

  const hasReward = itemIds.some((id) => {
    const c = common.get(id);
    return c && c.rewardId && c.rewardId !== '0';
  });
  if (hasReward) {
    got = await shop.loadRewards(userData, buildDirs, dirHints);
    rewardMap = got.map;
    cfgLog.push('掉落表=' + (rewardMap.size ? rewardMap.size + '组/' + got.from : '未取到'));
  }

  const beastCands = itemIds.filter((id) => id.indexOf('224') === 0 && !common.has(id));
  if (beastCands.length) {
    got = await shop.loadBeastFragments(userData, buildDirs, dirHints);
    beast = got.map;
    cfgLog.push('通灵兽碎片=' + (beast.size ? beast.size + '条/' + got.from : '未取到'));
    const st = await shop.loadSkillStates(userData, buildDirs, dirHints);
    beastStates = st.words;
    const mon = await shop.loadMonsterCfg(userData, buildDirs, dirHints);
    if (mon.buf) {
      let n = 0;
      for (const id of beastCands) {
        const b = beast.get(id);
        if (!b) continue;
        const attrs = shop.parseMonsterAttr(mon.buf, String(Number(id) - 2410000), String(b.name).replace(/碎片$/, ''));
        if (attrs) { b.attrs = attrs; n++; }
      }
      cfgLog.push('通灵兽属性=' + n + '/' + beastCands.length + '/' + mon.from);
    }
  }

  const meta = new Map();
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
      const h = shop.markHighlights(b.desc || '', beastStates);
      desc = h.plain;
      descMarked = h.marked;
    }
    if (!desc && p) desc = p.desc || '';
    meta.set(id, {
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

  return { common, archive, fashion, propItems, rewardMap, beast, beastStates, meta };
}

// 元宝 / 点券图标：物品表里分别是 11300003 / 11100002。
// 图标目录与商品图一样按资源版本走（本次会话里商品图来自 NarutoBeta6.38Build302），
// 依次尝试候选目录，取到就缓存到 cfg-cache。
async function loadCurrencyIcons(userData, buildDirs, cfgLog) {
  const out = new Map();
  const dirs = [];
  for (const d of (buildDirs || [])) if (d && dirs.indexOf(d) < 0) dirs.push(d);
  if (dirs.indexOf('NarutoBeta6.38Build302') < 0) dirs.push('NarutoBeta6.38Build302');

  for (const name of ['元宝', '点券']) {
    const id = CURRENCY_ITEM_ID[name];
    for (const d of dirs) {
      const url = 'https://res.huoying.qq.com/' + d + '/assets/bag/item/' + id + '.png';
      const got = await shop.loadCached(userData, url, 8000);
      if (got.buf && got.buf.length) {
        out.set(name, { buf: got.buf, ext: 'png', url: url });
        break;
      }
    }
    if (!out.has(name)) cfgLog.push('货币图标=' + name + '未取到');
  }
  if (out.size) cfgLog.push('货币图标=' + out.size + '/2');
  return out;
}

// ---------- 输出 ----------
function buildCaiqiOutput(ctx) {
  const { activity, range, items, names, resolved, meta, nowSec, rewardMap, ninjaOf, common, currencyIcons } = ctx;
  const actStart = (activity && activity.start) || (range && range.start) || null;
  const actEnd = (activity && activity.end) || (range && range.end) || null;
  const dayStartItem = items.find((x) => isNum(x.start));
  const dayEndItem = items.find((x) => isNum(x.end));
  const dayStart = dayStartItem ? dayStartItem.start : actStart;
  const dayEnd = dayEndItem ? dayEndItem.end : actEnd;

  const list = items.map((x) => {
    const key = String(x.itemId);
    const m = meta.get(key) || {};
    const name = shop.displayName(x.itemId, m.name || names[key] || m.archiveName || '');
    const iconId = m.src ? Number(m.src) : x.itemId;
    const icon = resolved.get(key);
    const priceOptions = priceOptionsOf(x);
    const node = {
      类别: categoryOf(x.itemId),
      槽位: x.slot,
      物品ID: x.itemId,
      名称: name,
      说明: m.desc || '',
      图标ID: iconId,
      价格: priceOptions.map((o) => o.货币 + o.价格).join(' 或 '),
      价格选项: priceOptions,
      货币: priceOptions.map((o) => o.货币).join('/'),
      每日限购: x.dailyLimit,
      已购: x.bought,
      剩余: shop.remainingOf(x),
      开始: shop.fmtTime(x.start),
      结束: shop.fmtTime(x.end),
      星期: shop.weekdayOf(x.start),
      图片: icon ? 'images/' + x.itemId + '.' + icon.ext : ''
    };
    const drops = shop.buildDrops(m.rewardId, rewardMap, common);
    if (drops) node.掉落 = drops;
    if (m.need) node.需求碎片 = m.need;
    if (m.attrs) node.属性加成 = m.attrs;
    if (m.descMarked && m.descMarked !== m.desc) node.说明标记 = m.descMarked;
    const nj = ninjaOf && ninjaOf.get(key);
    if (nj) node.忍者 = nj;
    return node;
  });

  list.sort((a, b) => {
    const ca = CAT_ORDER.indexOf(a.类别);
    const cb = CAT_ORDER.indexOf(b.类别);
    return (ca - cb) || ((a.槽位 || 0) - (b.槽位 || 0));
  });

  return {
    抓取时间: shop.fmtTimeW(nowSec),
    活动: {
      活动ID: ACTIVITY_ID,
      活动名称: (activity && activity.name) || ACTIVITY_NAME,
      商店ID: SHOP_ID,
      开始: shop.fmtTime(actStart),
      开始星期: shop.weekdayOf(actStart),
      结束: shop.fmtTime(actEnd),
      结束星期: shop.weekdayOf(actEnd),
      持续天数: daysBetween(actStart, actEnd)
    },
    当日窗口: {
      开始: shop.fmtTime(dayStart),
      结束: shop.fmtTime(dayEnd),
      开始星期: shop.weekdayOf(dayStart),
      结束星期: shop.weekdayOf(dayEnd)
    },
    货币图标: {
      元宝: currencyIcons && currencyIcons.has('元宝') ? currencyIconPath('元宝') : '',
      点券: currencyIcons && currencyIcons.has('点券') ? currencyIconPath('点券') : ''
    },
    商品: list
  };
}

function buildCaiqiText(out, notes) {
  const L = [];
  const act = out.活动;
  const win = out.当日窗口;
  L.push('火影忍者Online · 彩旗献礼');
  L.push('抓取时间：' + (out.抓取时间 || '（未知）'));
  L.push('');
  L.push('活动时间：' + (act.开始 || '（未取到）') + (act.开始星期 ? '（' + act.开始星期 + '）' : '') +
    ' ~ ' + (act.结束 || '（未取到）') + (act.结束星期 ? '（' + act.结束星期 + '）' : '') +
    (act.持续天数 ? '，共 ' + act.持续天数 + ' 天' : ''));
  L.push('商店ID：' + act.商店ID + '（活动ID ' + act.活动ID + ' × 2）');
  L.push('当日窗口：' + (win.开始 || '（未取到）') + ' ~ ' + (win.结束 || '（未取到）'));
  L.push('（【】= 游戏内高亮词；价格与限购已按协议 ÷2；元宝/点券图标见 images/货币_元宝.png、images/货币_点券.png；技能图标见 images/技能_<图标ID>.png）');
  L.push('');

  const groups = new Map();
  for (const x of out.商品) {
    if (!groups.has(x.类别)) groups.set(x.类别, []);
    groups.get(x.类别).push(x);
  }
  for (const cat of CAT_ORDER) {
    const list = groups.get(cat);
    if (!list || !list.length) continue;
    L.push('【' + cat + '】' + list.length + ' 件');
    for (const x of list) {
      L.push('  ' + String(x.物品ID).padEnd(10) + (x.名称 || '（待补）').padEnd(30) +
        ' 价格 ' + (x.价格 || '?') +
        (x.每日限购 != null ? '，限购 ' + x.剩余 + '/' + x.每日限购 : '') +
        (x.说明 ? '' : '，【无说明】'));
      if (x.说明) L.push('      说明：' + (x.说明标记 || x.说明));
      if (x.需求碎片) L.push('      招募所需：' + x.需求碎片 + ' 个碎片');
      if (x.属性加成) {
        const a = x.属性加成;
        L.push('      上阵属性加成：生命 ' + a.生命 + ' / 攻击 ' + a.攻击 + ' / 防御 ' + a.防御 + ' / 忍术 ' + a.忍术);
      }
      if (x.掉落) {
        const fmt = (l) => l.map((d) => d.名称 + '×' + d.数量).join('、');
        if (x.掉落.固定 && x.掉落.固定.length) L.push('      固定掉落：' + fmt(x.掉落.固定));
        if (x.掉落.随机 && x.掉落.随机.length) L.push('      随机掉落：' + fmt(x.掉落.随机));
      }
      if (x.忍者) {
        L.push('      对应忍者：' + x.忍者.忍者ID + '（' + (x.忍者.来源 || '') + '）');
        for (const s of (x.忍者.技能列表 || [])) {
          const extra = (s.槽位 === '奥义' && s.冷却 != null)
            ? '（冷却 ' + s.冷却 + ' / 进场 ' + s.进场冷却 + ' / 查克拉 ' + s.查克拉 + '）'
            : '';
          L.push('        ' + s.槽位 + '：' + s.名称 + extra + (s.图标 ? '（图标：' + s.图标 + '）' : ''));
          if (s.说明标记 || s.说明) L.push('              ' + (s.说明标记 || s.说明));
        }
      }
    }
    L.push('');
  }

  const img = out.商品.filter((x) => x.图片).length;
  const frags = out.商品.filter((x) => String(x.物品ID).indexOf('204') === 0);
  const fragSkills = frags.filter((x) => x.忍者 && x.忍者.技能列表 && x.忍者.技能列表.length).length;
  L.push('共 ' + out.商品.length + ' 件；图片 ' + img + '/' + out.商品.length +
    '；忍者碎片技能 ' + fragSkills + '/' + frags.length);
  if (notes && notes.length) {
    L.push('');
    L.push('需要人工核对：');
    for (const n of notes) L.push('  ' + n);
  }
  return L.join('\r\n');
}

// ---------- 入口 ----------
async function runCaiqiExport(opts) {
  const { app, shell } = require('electron');
  const userData = app.getPath('userData');
  const notes = [];
  const cfgLog = [];
  let netlog = null;
  let jsonl = null;
  let out = null;
  let error = '';
  let stats = null;
  let responseCount = 0;
  let missingIcons = [];
  let resolvedCount = 0;
  let resolved = new Map();
  let buildDirs = [];
  let currencyIcons = new Map();
  let skillIcons = new Map();
  let skillIconTotal = 0;

  try {
    netlog = (opts && opts.netlog) || await waitForNetlog(userData, opts && opts.mainPid);
    jsonl = (opts && opts.jsonl) || shop.findSessionJsonl(userData, netlog);
    const stream = extractGameStream(netlog, [SHOP_CMD, ACTIVITY_CMD]);
    stats = stream.stats || null;

    const activity = findActivity(stream.rx);
    const shopData = parseCaiqiShop(stream.rx, activity);
    if (!shopData) {
      throw new Error('抓包里没有彩旗献礼商店数据（1048608 未出现商店 1600504 的商品列表）。' +
        '请确认已打开「彩旗献礼 → 纪念商店」，或重新抓一次。');
    }
    responseCount = shopData.responses.length;
    const items = shopData.items;
    const itemIds = items.map((x) => String(x.itemId));
    const idSet = new Set(itemIds);
    const names = shop.loadNames(userData);

    buildDirs = await shop.resolveBuildDirs(jsonl);
    const dirHints = await shop.resolveDirHints(jsonl);

    const cfg = await loadConfigs(userData, buildDirs, dirHints, itemIds, cfgLog);
    currencyIcons = await loadCurrencyIcons(userData, buildDirs, cfgLog);

    // ---------- 忍者 ----------
    const ninjaOf = new Map();
    const fragIds = itemIds.filter((id) => id.indexOf('204') === 0);
    if (fragIds.length) {
      const idx = await shop.loadNinjaIndex(userData, buildDirs, dirHints);
      const nsGot = await shop.loadNinjaSkills(userData, buildDirs, dirHints);
      const stGot = await shop.loadSkillStates(userData, buildDirs, dirHints);
      const skGot = await shop.loadSkills(userData, buildDirs, stGot.words, dirHints);
      cfgLog.push('图鉴索引=' + (idx.buf ? idx.from : '未取到'));
      cfgLog.push('忍者技能=' + (nsGot.map.size ? nsGot.map.size + '条/' + nsGot.from : '未取到'));
      cfgLog.push('状态词表=' + (stGot.words.length ? stGot.words.length + '个/' + stGot.from : '未取到'));
      cfgLog.push('技能表=' + (skGot.map.size ? skGot.map.size + '条/' + skGot.from : '未取到'));

      const ninjaMap = shop.loadNinjaMap(userData);
      const segments = await collectSkillSegments(jsonl);
      const heads = segments.map((s) => s.ninja);
      const got = resolveNinjaByHeads({
        fragIds, meta: cfg.meta, idxBuf: idx.buf,
        ninjaSkills: nsGot.map, skills: skGot.map, heads, ninjaMap
      });
      for (const [id, info] of got.ninjaOf) ninjaOf.set(id, info);
      for (const n of got.notes) notes.push(n);

      // 悬停证据不完整时保留共享实现给出的 SkillCFG.iconId。
      for (const info of ninjaOf.values()) {
        const seg = info.头像ID ? segments.find((s) => s.ninja === String(info.头像ID)) : null;
        applySkillSegment(info.技能列表 || [], seg, skGot.map);
      }

      // 只缓存确定结果：悬停头像、头像不在技能表时的图鉴回退、图鉴/种子；
      // 计分反推不写缓存，避免一次猜错长期生效。
      let dirty = false;
      for (const [id, info] of ninjaOf) {
        const src = info.来源 || '';
        if (src.indexOf('头像反推') >= 0) continue;
        const nid = Number(info.忍者ID);
        if (ninjaMap[id] !== nid && ninjaMap[id] !== info.忍者ID) {
          ninjaMap[id] = nid;
          dirty = true;
        }
      }
      if (dirty) shop.saveNinjaMap(userData, ninjaMap);
    }

    // ---------- 技能图标 ----------
    const skillIds = new Set();
    for (const info of ninjaOf.values()) {
      for (const s of (info.技能列表 || [])) {
        if (s.图标ID) skillIds.add(String(s.图标ID));
      }
    }
    skillIconTotal = skillIds.size;
    if (skillIds.size) {
      const gotSkillIcons = await collectSkillIcons(jsonl, skillIds);
      for (const [, info] of gotSkillIcons.found) {
        if (info.buf || !info.url) continue;
        const got = await shop.loadCached(userData, info.url, 8000);
        if (got.buf && got.buf.length) info.buf = got.buf;
      }
      for (const [id, info] of gotSkillIcons.found) {
        if (info.buf) skillIcons.set(String(id), info);
      }
      const missingSkills = [...skillIds].filter((id) => !skillIcons.has(id));
      if (missingSkills.length) cfgLog.push('技能图标缺失=' + missingSkills.length + '/' + skillIds.size);
      else cfgLog.push('技能图标=' + skillIcons.size + '/' + skillIds.size);
for (const info of ninjaOf.values()) {
        for (const s of (info.技能列表 || [])) {
          const icon = skillIcons.get(String(s.图标ID));
          if (icon) s.图标 = 'images/技能_' + s.图标ID + '.' + icon.ext;
        }
      }
    }

    // ---------- 图标 ----------
    const iconIds = new Set(idSet);
    for (const id of itemIds) {
      const src = cfg.meta.get(id).src;
      if (src) iconIds.add(String(src));
    }
    const iconMap = await shop.collectIcons(jsonl, iconIds);
    for (const [, info] of iconMap.found) {
      if (info.buf || !info.url) continue;
      const got = await shop.loadCached(userData, info.url, 8000);
      if (got.buf && got.buf.length) info.buf = got.buf;
    }
    const icons = new Map();
    for (const [id, info] of iconMap.found) if (info.buf) icons.set(String(id), info);

    // 图标以物品表 <src> 为准：客户端加载的就是 src.png。
    // 注意不能优先用物品自身 ID —— 同类不同档的物品会共用/错位（如高级通用技能书 10620054 的
    // src 是 10620044，中级通用技能书 10620044 的 src 是 10620023，优先自身 ID 会把中级图变成高级图）。
    const resolvedMap = new Map();
    for (const id of itemIds) {
      const src = cfg.meta.get(id).src;
      const info = (src ? icons.get(String(src)) : null) || icons.get(id);
      if (info) resolvedMap.set(id, info);
    }
    resolved = resolvedMap;
    missingIcons = itemIds.filter((id) => !resolved.has(id));
    resolvedCount = resolved.size;

    const nowSec = (activity && activity.serverNow) || Math.floor(Date.now() / 1000);
    out = buildCaiqiOutput({
      activity, range: shopData.last.range, items, names, resolved,
      meta: cfg.meta, nowSec, rewardMap: cfg.rewardMap, ninjaOf, common: cfg.common, currencyIcons
    });

    // 名称缓存：新出现的 ID 留空占位，方便用户补
    let namesDirty = false;
    for (const x of items) {
      const k = String(x.itemId);
      const nm = shop.displayName(k, cfg.meta.get(k).name || cfg.meta.get(k).archiveName || '');
      if (!(k in names)) { names[k] = nm; namesDirty = true; }
      else if (!names[k] && nm) { names[k] = nm; namesDirty = true; }
    }
    if (namesDirty) shop.saveNames(userData, names);
  } catch (e) {
    error = (e && e.message) || String(e);
  }

  // ---------- 输出目录 ----------
  let dir = (opts && opts.outDir) || path.join(app.getPath('desktop'), '火影彩旗献礼', '彩旗献礼_' + timestamp());
  let dirNote = '';
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    dir = path.join(userData, '火影彩旗献礼', '彩旗献礼_' + timestamp());
    fs.mkdirSync(dir, { recursive: true });
    dirNote = '桌面不可写，已改为输出到：' + dir;
  }

  const files = { json: '', txt: '', diag: '', images: 0 };
  const noName = out ? out.商品.filter((x) => !x.名称).map((x) => String(x.物品ID)) : [];
  const noDesc = out ? out.商品.filter((x) => !x.说明).map((x) => String(x.物品ID)) : [];
  const noIcon = out ? out.商品.filter((x) => !x.图片).map((x) => String(x.物品ID)) : [];

  if (out) {
    try {
      fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
      for (const [id, info] of resolved) {
        try {
          fs.writeFileSync(path.join(dir, 'images', id + '.' + info.ext), info.buf);
          files.images++;
        } catch (e) { /* 单张失败不影响其它 */ }
      }
      for (const [name, info] of currencyIcons) {
        try {
          fs.writeFileSync(path.join(dir, 'images', '货币_' + name + '.' + info.ext), info.buf);
        } catch (e) { /* ignore */ }
      }
      for (const [id, info] of skillIcons) {
        try {
          fs.writeFileSync(path.join(dir, 'images', '技能_' + id + '.' + info.ext), info.buf);
        } catch (e) { /* ignore */ }
      }
    } catch (e) {
      // 图片写失败不影响 JSON/TXT
    }

    files.json = path.join(dir, '彩旗献礼.json');
    fs.writeFileSync(files.json, JSON.stringify(out, null, 2), 'utf8');
    files.txt = path.join(dir, '彩旗献礼.txt');
    fs.writeFileSync(files.txt, buildCaiqiText(out, notes), 'utf8');
  }

  const needDiag = !!error || !out || missingIcons.length || noName.length || noDesc.length ||
    notes.length || currencyIcons.size < 2 || skillIcons.size < skillIconTotal ||
    cfgLog.some((x) => /未取到|失败|缺失/.test(x));
  if (needDiag) {
    const L = [];
    L.push('彩旗献礼导出诊断');
    L.push('时间：' + new Date().toLocaleString());
    L.push('netlog：' + (netlog || '（未找到）'));
    L.push('http jsonl：' + (jsonl || '（未找到）'));
    L.push('活动：' + (out ? out.活动.活动名称 + '（' + out.活动.活动ID + '），商店 ' + out.活动.商店ID : '（未解析）'));
    L.push('1048608 响应：' + responseCount + ' 条');
    L.push('商品数：' + (out ? out.商品.length : 0));
    L.push('图片：' + resolvedCount + '/' + (out ? out.商品.length : 0));
    if (out) {
      const cats = {};
      for (const x of out.商品) cats[x.类别] = (cats[x.类别] || 0) + 1;
      L.push('类别：' + Object.keys(cats).map((c) => c + ' ' + cats[c]).join(' / '));
    }
    if (buildDirs && buildDirs.length) L.push('候选资源目录：' + buildDirs.join(', '));
    if (cfgLog.length) L.push('配置表：' + cfgLog.join('；'));
    if (notes.length) L.push('忍者/技能：' + notes.join('；'));
    if (noName.length) L.push('没有名称的物品 ID：' + noName.join(', '));
    if (noDesc.length) L.push('没有说明的物品 ID：' + noDesc.join(', '));
if (missingIcons.length) L.push('缺失图片的物品 ID：' + missingIcons.join(', '));
    L.push('货币图标：' + (currencyIcons.size ? [...currencyIcons.keys()].join('/') + '（images/货币_*.png）' : '未取到'));
    L.push('技能图标：' + skillIcons.size + '/' + skillIconTotal);
    if (error) L.push('错误：' + error);
    if (dirNote) L.push(dirNote);
    if (stats && stats.length) {
      L.push('');
      L.push('socket 统计（按彩旗献礼命令命中、帧数排序）：');
      for (const s of stats) {
        L.push('  sock ' + s.id + ' ' + (s.addr || '') + '  帧=' + s.frames + '  命中=' + s.hits + '  rx=' + s.rxLen);
      }
    }
    try {
      files.diag = path.join(dir, '导出诊断.txt');
      fs.writeFileSync(files.diag, L.join('\r\n'), 'utf8');
    } catch (e) { /* ignore */ }
  }

  try {
    shell.showItemInFolder(files.json || dir);
  } catch (e) { /* ignore */ }

  return { dir, files, count: out ? out.商品.length : 0, images: files.images, error };
}

module.exports = {
  runCaiqiExport,
  findActivity,
  parseCaiqiShop,
collectHeadSequence,
  collectSkillSegments,
  collectSkillIcons,
  buildSkillBlocksWithId,
  applySkillSegment,
  resolveNinjaByHeads,
  buildCaiqiOutput,
  buildCaiqiText,
  categoryOf,
  ACTIVITY_ID,
  ACTIVITY_NAME,
  SHOP_ID
};
