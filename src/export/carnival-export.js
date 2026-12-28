// carnival-export.js —— 「超级嘉年华」抓包导出（独立模块）
//
// 协议（2026-12-17 样本）：
//   199458  响应：f2 × N = 活动对象；超级嘉年华 = 800261（f1=活动ID，f2=名称，f3=开始，f4=结束）
//   1050357 响应：f1=状态，f2={f1:活动开始,f2:活动结束}，f3=容器（重复 f2 商品），精选集市
//   1050358 响应：结构同上，超级专享
//   商品对象（与商城特惠 1048608 一致）：f1=槽位，f2={f1:物品ID,f2:购买数量}，
//               f3=限购 ×2，f4=已购数量，f7=价格 ×2，f9=货币类型（1=金币/点券），
//               f11=限时开始，f12=限时结束
//
// 名称已与 2026-12-17 游戏内截图逐条核对（协议本身不带名称）。
const fs = require('fs');
const path = require('path');
const shop = require('./shop-export');
const { collectSkillSegments, resolveNinjaByHeads, applySkillSegment, collectSkillIcons } = require('./caiqi-export');
const { extractGameStream, waitForNetlog, frames, pb } = require('./export');

const CMD_JINGXUAN = 1050357;
const CMD_SUPER = 1050358;
const ACTIVITY_CMD = 199458;
const ACTIVITY_ID = 800261;
const ACTIVITY_NAME = '超级嘉年华';

const SHOPS = [
  { key: 'jingxuan', name: '精选集市', cmd: CMD_JINGXUAN },
  { key: 'super', name: '超级专享', cmd: CMD_SUPER }
];

// f9=1：游戏内同时显示「金币X 或 点券X」，两种货币等额支付。
const CURRENCY = { 1: '点券' };
const CURRENCY_ITEM_ID = { 金币: '11000001', 点券: '11100002' };

// 2026-12-17 抓包 + 截图逐条核对。
const NAME_SEED = {
  10190256: '宝具精粹礼包',
  20400420: '机甲鸣人碎片',
  20400455: '樱[佐助真传]碎片',
  20400329: '宇智波斑[秽土转生·解]碎片',
  20400406: '金角·银角[兄弟集结]碎片',
  20400352: '千手柱间[新春]碎片',
  20400354: '艾[四代雷影·和服]碎片',
  10190218: '封印礼袋',
  10191405: '妙木山任选包',
  10190217: '通灵礼袋',
  10190210: '解印符礼包',
  10190693: '修行药水礼包',
  10190243: '大型解印符礼袋',
  10190212: '5级勾玉礼包',
  10190179: '高级精炼礼袋',
  40706601: '6级虹之勾玉',
  10190119: '洞穴密钥礼包',
  10190244: '通灵兽任选礼包I',
  10190676: '修炼丸',
  20400311: '鹿丸[冬日]碎片',
  20400496: '三船[五影会谈]碎片',
  20400501: '黑锄雷牙碎片',
  20400503: '羽高[泳装]碎片',
  10190903: '秘卷残页',
  10190904: '真言合剂',
  10190901: '秘卷图谱',
  10191404: '妙木山任选包',
  10190649: '高级试验礼包',
  10190651: '试验礼包',
  10190205: '解印符礼袋',
  10190250: '大型符咒包',
  10190249: '小型符咒包',
  10190538: '封印礼袋',
  10190635: '修炼券礼袋'
};

const g = (f, n) => { for (const [fn, v] of f) if (fn === n) return v; return undefined; };
const ga = (f, n) => f.filter(([fn]) => fn === n).map(([, v]) => v);
const isNum = (v) => typeof v === 'number';
const safePb = (b) => {
  if (!Buffer.isBuffer(b) || !b.length) return null;
  try {
    const f = pb(b);
    return f && f.length ? f : null;
  } catch (e) {
    return null;
  }
};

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
  if (id.indexOf('407') === 0 || id.indexOf('440') === 0) return '勾玉/符石';
  if (id === '10190675' || id === '10190676' || id.indexOf('108') === 0) return '材料';
  if (id.indexOf('1019') === 0) return '礼包';
  return '其他';
}

function currencyIconPath(name) {
  return 'images/货币_' + name + '.png';
}

function priceOptionsOf(item) {
  const price = item.price;
  if (!isNum(price)) return [];
  if (item.currency === 1) {
    return [
      { 货币: '金币', 价格: price, 图标: currencyIconPath('金币') },
      { 货币: '点券', 价格: price, 图标: currencyIconPath('点券') }
    ];
  }
  const name = CURRENCY[item.currency] || (isNum(item.currency) ? '货币' + item.currency : '');
  return name ? [{ 货币: name, 价格: price, 图标: currencyIconPath(name) }] : [];
}

function findActivity(rx) {
  for (const [cmd, payload] of frames(rx)) {
    if (cmd !== ACTIVITY_CMD) continue;
    const d = shop.decodeFrame(payload);
    if (!d || !d.fields) continue;
    for (const v of ga(d.fields, 2)) {
      const f = safePb(v);
      if (!f || g(f, 1) !== ACTIVITY_ID) continue;
      const name = g(f, 2);
      return {
        id: ACTIVITY_ID,
        name: Buffer.isBuffer(name) ? name.toString('utf8').trim() : '',
        start: isNum(g(f, 3)) ? g(f, 3) : null,
        end: isNum(g(f, 4)) ? g(f, 4) : null,
        now: isNum(g(f, 12)) ? g(f, 12) : null
      };
    }
  }
  return null;
}

function parseRange(buf) {
  const f = safePb(buf);
  if (!f) return null;
  const start = g(f, 1), end = g(f, 2);
  if (!isNum(start) || !isNum(end)) return null;
  return { start, end };
}

function parseItem(buf) {
  const it = shop.parseItem(buf);
  if (!it) return null;
  return {
    slot: it.slot,
    itemId: it.itemId,
    count: isNum(it.itemType) ? it.itemType : 1,
    limit: it.dailyLimit,
    bought: it.bought,
    price: it.price,
    currency: it.currency,
    start: it.start,
    end: it.end,
    rawLimit: it.rawLimit,
    rawPrice: it.rawPrice
  };
}

function parseShopCmd(rx, cmd) {
  const responses = [];
  for (const [c, payload] of frames(rx)) {
    if (c !== cmd) continue;
    const d = shop.decodeFrame(payload);
    if (!d || !d.fields) continue;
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
  // 同一条命令可能多次返回；按槽位合并，后到覆盖先到。
  const merged = new Map();
  for (const r of responses) {
    for (const it of r.items) {
      const key = isNum(it.slot) ? 's' + it.slot : 'i' + it.itemId;
      merged.set(key, it);
    }
  }
  const items = [...merged.values()].sort((a, b) => (a.slot || 0) - (b.slot || 0));
  const last = responses[responses.length - 1];
  return { responses, range: last.range, items };
}

function parseCarnivalShop(rx) {
  const out = {};
  for (const def of SHOPS) out[def.key] = parseShopCmd(rx, def.cmd);
  if (!Object.keys(out).some((k) => out[k] && out[k].items.length)) return null;
  return out;
}

async function loadMeta(userData, buildDirs, dirHints, itemIds, cfgLog) {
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
      : ((a && a.desc) || (f && f.desc) || (p && p.desc) || '');
    let descMarked = '';
    if (!desc && b) {
      const h = shop.markHighlights(b.desc || '', beastStates);
      desc = h.plain;
      descMarked = h.marked;
    }
    if (!desc && p) desc = p.desc || '';
    meta.set(id, {
      name: (c && c.name) || (f && f.name) || (b && b.name) || (a && a.name) || (p && p.name) || '',
      archiveName: (a && a.name) || '',
      src: (c && c.src) || '',
      desc: desc || '',
      descMarked: descMarked || '',
      rewardId: (c && c.rewardId) || '',
      need: (b && b.need) || 0,
      attrs: (b && b.attrs) || null
    });
  }
  return { common, rewardMap, meta };
}

async function loadCurrencyIcons(userData, buildDirs, cfgLog) {
  const out = new Map();
  const dirs = [];
  for (const d of (buildDirs || [])) if (d && dirs.indexOf(d) < 0) dirs.push(d);
  if (dirs.indexOf('NarutoBeta6.38Build302') < 0) dirs.push('NarutoBeta6.38Build302');

  for (const name of ['金币', '点券']) {
    const id = CURRENCY_ITEM_ID[name];
    for (const d of dirs) {
      const url = 'https://res.huoying.qq.com/' + d + '/assets/bag/item/' + id + '.png';
      const got = await shop.loadCached(userData, url, 8000);
      if (got.buf && got.buf.length) {
        out.set(name, { buf: got.buf, ext: 'png', url });
        break;
      }
    }
    if (!out.has(name)) cfgLog.push('货币图标=' + name + '未取到');
  }
  if (out.size) cfgLog.push('货币图标=' + out.size + '/2');
  return out;
}

function buildCarnivalOutput(ctx) {
  const { activity, parsed, names, resolved, meta, nowSec, rewardMap, common, ninjaOf } = ctx;
  const first = SHOPS.map((d) => parsed[d.key]).find((x) => x && x.items.length);
  const actStart = (activity && activity.start) || (first && first.range && first.range.start) || null;
  const actEnd = (activity && activity.end) || (first && first.range && first.range.end) || null;

  const shops = SHOPS.map((def) => {
    const data = parsed[def.key];
    if (!data || !data.items.length) return null;
    const list = data.items.map((x) => {
      const key = String(x.itemId);
      const m = meta.get(key) || {};
      const name = shop.displayName(x.itemId, m.name || NAME_SEED[key] || names[key] || m.archiveName || '');
      const iconId = m.src ? Number(m.src) : x.itemId;
      const icon = resolved.get(key);
      const priceOptions = priceOptionsOf(x);
      const node = {
        槽位: x.slot,
        物品ID: x.itemId,
        名称: name,
        数量: x.count,
        类别: categoryOf(x.itemId),
        说明: m.desc || '',
        图标ID: iconId,
        价格: priceOptions.map((o) => o.货币 + o.价格).join(' 或 '),
        价格选项: priceOptions,
        货币: priceOptions.map((o) => o.货币).join('/'),
        限购: x.limit,
        已购: x.bought,
        剩余: isNum(x.limit) ? Math.max(0, x.limit - (x.bought || 0)) : null,
        开始: shop.fmtTime(x.start),
        结束: shop.fmtTime(x.end),
        星期: shop.weekdayOf(x.start),
        图片: icon ? 'images/' + x.itemId + '.' + icon.ext : ''
      };
      if (m.descMarked && m.descMarked !== m.desc) node.说明标记 = m.descMarked;
      if (m.need) node.需求碎片 = m.need;
      if (m.attrs) node.属性加成 = m.attrs;
      const drops = shop.buildDrops(m.rewardId, rewardMap, common);
      if (drops) node.掉落 = drops;
      const nj = ninjaOf && ninjaOf.get(key);
      if (nj) node.忍者 = nj;
      return node;
    });
    return {
      名称: def.name,
      命令: def.cmd,
      开始: shop.fmtTime((data.range && data.range.start) || actStart),
      结束: shop.fmtTime((data.range && data.range.end) || actEnd),
      商品: list
    };
  }).filter(Boolean);

  return {
    抓取时间: shop.fmtTimeW(nowSec),
    活动: {
      活动ID: ACTIVITY_ID,
      活动名称: (activity && activity.name) || ACTIVITY_NAME,
      开始: shop.fmtTime(actStart),
      开始星期: shop.weekdayOf(actStart),
      结束: shop.fmtTime(actEnd),
      结束星期: shop.weekdayOf(actEnd),
      持续天数: daysBetween(actStart, actEnd)
    },
    货币说明: 'f9=1 商品按游戏内显示支持「金币 或 点券」等额支付；价格与限购已按协议 ÷2。',
    商店: shops
  };
}

function buildCarnivalText(out, notes) {
  const L = [];
  const act = out.活动;
  L.push('火影忍者Online · 超级嘉年华');
  L.push('抓取时间：' + (out.抓取时间 || '（未知）'));
  L.push('');
  L.push('活动时间：' + (act.开始 || '（未取到）') + (act.开始星期 ? '（' + act.开始星期 + '）' : '') +
    ' ~ ' + (act.结束 || '（未取到）') + (act.结束星期 ? '（' + act.结束星期 + '）' : '') +
    (act.持续天数 ? '，共 ' + act.持续天数 + ' 天' : ''));
  L.push('（名称已与游戏内截图逐条核对；价格与限购已按协议 ÷2；金币/点券图标见 images/货币_*.png）');
  L.push('');

  for (const s of out.商店) {
    L.push('【' + s.名称 + '】' + s.商品.length + ' 件（命令 ' + s.命令 + '）');
    for (const x of s.商品) {
      const qty = x.数量 && x.数量 !== 1 ? ' ×' + x.数量 : '';
      const limit = x.限购 != null ? '，限购 ' + x.剩余 + '/' + x.限购 : '';
      const win = x.结束 ? '，限时 至 ' + x.结束 : '';
      L.push('  ' + String(x.槽位).padEnd(5) + String(x.物品ID).padEnd(10) + (x.名称 || '（待补）').padEnd(28) +
        qty +
        '  价格 ' + (x.价格 || '?') +
        limit + win +
        '，图片 ' + (x.图片 ? '有' : '（缺）'));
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

  const total = out.商店.reduce((n, s) => n + s.商品.length, 0);
  const img = out.商店.reduce((n, s) => n + s.商品.filter((x) => x.图片).length, 0);
  L.push('共 ' + total + ' 件；图片 ' + img + '/' + total);
  if (notes && notes.length) {
    L.push('');
    L.push('需要人工核对：');
    for (const n of notes) L.push('  ' + n);
  }
  return L.join('\r\n');
}

async function runCarnivalExport(opts) {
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
  let ninjaOf = new Map();
  let skillIcons = new Map();
  let skillIconTotal = 0;

  try {
    netlog = (opts && opts.netlog) || await waitForNetlog(userData, opts && opts.mainPid);
    jsonl = (opts && opts.jsonl) || shop.findSessionJsonl(userData, netlog);
    const stream = extractGameStream(netlog, [CMD_JINGXUAN, CMD_SUPER, ACTIVITY_CMD]);
    stats = stream.stats || null;

    const activity = findActivity(stream.rx);
    const parsed = parseCarnivalShop(stream.rx);
    if (!parsed) {
      throw new Error('抓包里没有超级嘉年华商店数据（1050357/1050358 未出现）。' +
        '请确认已打开「超级嘉年华 → 精选集市 / 超级专享」，或重新抓一次。');
    }
    responseCount = SHOPS.reduce((n, d) => n + (parsed[d.key] ? parsed[d.key].responses.length : 0), 0);
    for (const def of SHOPS) {
      if (!parsed[def.key] || !parsed[def.key].items.length) {
        notes.push('未抓到「' + def.name + '」（' + def.cmd + '）商品数据');
      }
    }
    const allItems = [];
    for (const def of SHOPS) {
      const data = parsed[def.key];
      if (!data) continue;
      for (const it of data.items) allItems.push(it);
    }
    const itemIds = allItems.map((x) => String(x.itemId));
    const idSet = new Set(itemIds);
    const names = shop.loadNames(userData);

    buildDirs = await shop.resolveBuildDirs(jsonl);
    const dirHints = await shop.resolveDirHints(jsonl);
    const cfg = await loadMeta(userData, buildDirs, dirHints, itemIds, cfgLog);
    currencyIcons = await loadCurrencyIcons(userData, buildDirs, cfgLog);

    // ---------- 忍者技能 ----------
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
      ninjaOf = got.ninjaOf;
      for (const n of got.notes) notes.push(n);

      // 悬停浮窗顺序校正技能图标 ID（缓存命中缺图时 applySkillSegment 会按同名兜底）。
      for (const info of ninjaOf.values()) {
        const seg = info.头像ID ? segments.find((s) => s.ninja === String(info.头像ID)) : null;
        applySkillSegment(info.技能列表 || [], seg, skGot.map);
      }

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

    // 图标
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
    resolved = new Map();
    for (const id of itemIds) {
      const src = cfg.meta.get(id).src;
      const info = (src ? icons.get(String(src)) : null) || icons.get(id);
      if (info) resolved.set(id, info);
    }
    missingIcons = itemIds.filter((id) => !resolved.has(id));
    resolvedCount = resolved.size;

    const nowSec = (activity && activity.now) || Math.floor(Date.now() / 1000);
    out = buildCarnivalOutput({
      activity, parsed, names, resolved, meta: cfg.meta, nowSec,
      rewardMap: cfg.rewardMap, common: cfg.common, ninjaOf
    });

    // 名称缓存
    let namesDirty = false;
    for (const x of allItems) {
      const k = String(x.itemId);
      const nm = shop.displayName(k, cfg.meta.get(k).name || NAME_SEED[k] || cfg.meta.get(k).archiveName || '');
      if (!(k in names)) { names[k] = nm; namesDirty = true; }
      else if (!names[k] && nm) { names[k] = nm; namesDirty = true; }
    }
    if (namesDirty) shop.saveNames(userData, names);
  } catch (e) {
    error = (e && e.message) || String(e);
  }

  let dir = (opts && opts.outDir) || path.join(app.getPath('desktop'), '火影超级嘉年华', '超级嘉年华_' + timestamp());
  let dirNote = '';
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    dir = path.join(userData, '火影超级嘉年华', '超级嘉年华_' + timestamp());
    fs.mkdirSync(dir, { recursive: true });
    dirNote = '桌面不可写，已改为输出到：' + dir;
  }

  const files = { json: '', txt: '', diag: '', images: 0 };
  const allOut = out ? out.商店.flatMap((s) => s.商品) : [];
  const noName = allOut.filter((x) => !x.名称).map((x) => String(x.物品ID));
  const noIcon = allOut.filter((x) => !x.图片).map((x) => String(x.物品ID));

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
    } catch (e) { /* ignore */ }

    files.json = path.join(dir, '超级嘉年华.json');
    fs.writeFileSync(files.json, JSON.stringify(out, null, 2), 'utf8');
    files.txt = path.join(dir, '超级嘉年华.txt');
    fs.writeFileSync(files.txt, buildCarnivalText(out, notes), 'utf8');
  }

  const needDiag = !!error || !out || missingIcons.length || noName.length ||
    notes.length || skillIcons.size < skillIconTotal ||
    cfgLog.some((x) => /未取到|失败|缺失/.test(x));
  if (needDiag) {
    const L = [];
    L.push('超级嘉年华导出诊断');
    L.push('时间：' + new Date().toLocaleString());
    L.push('netlog：' + (netlog || '（未找到）'));
    L.push('http jsonl：' + (jsonl || '（未找到）'));
    L.push('活动：' + (out ? out.活动.活动名称 + '（' + out.活动.活动ID + '）' : '（未解析）'));
    L.push('1050357/1050358 响应：' + responseCount + ' 条');
    L.push('商品数：' + allOut.length);
    L.push('图片：' + resolvedCount + '/' + allOut.length);
    L.push('忍者：' + ninjaOf.size + '/' + allOut.filter((x) => String(x.物品ID).indexOf('204') === 0).length);
    L.push('技能图标：' + skillIcons.size + '/' + skillIconTotal);
    if (out) L.push('商店：' + out.商店.map((s) => s.名称 + ' ' + s.商品.length).join(' / '));
    if (buildDirs && buildDirs.length) L.push('候选资源目录：' + buildDirs.join(', '));
    if (cfgLog.length) L.push('配置表：' + cfgLog.join('；'));
    if (notes.length) L.push('备注：' + notes.join('；'));
    if (noName.length) L.push('没有名称的物品 ID：' + noName.join(', '));
    if (missingIcons.length) L.push('缺失图片的物品 ID：' + missingIcons.join(', '));
    if (error) L.push('错误：' + error);
    if (dirNote) L.push(dirNote);
    if (stats && stats.length) {
      L.push('');
      L.push('socket 统计（按 1050357/1050358 命中、帧数排序）：');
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

  return {
    dir,
    files,
    count: allOut.length,
    images: files.images,
    error
  };
}

module.exports = {
  runCarnivalExport,
  findActivity,
  parseCarnivalShop,
  parseShopCmd,
  parseItem,
  buildCarnivalOutput,
  buildCarnivalText,
  priceOptionsOf,
  categoryOf,
  loadMeta,
  ACTIVITY_ID,
  ACTIVITY_NAME,
  CMD_JINGXUAN,
  CMD_SUPER,
  NAME_SEED
};
