// muye-shopping-export.js —— 「木叶购物节」抓包导出（独立模块）
//
// 活动：199458 活动列表里 800235 = 木叶购物节（名称 / 起止时间）
// 主数据：1050496 响应（请求为空载荷）
//   f1 状态；f2 活动结束；f3~f7 顶层状态（f5/f6 常见 500/500）；f8 × N 商品分期；
//   f9/f10 × 6 集字项；f11 × N 集字兑换档位
//   分期：f1 组号 1~4；f2 开放时间；f3 未知排期值；f4 是否当前开放；f5 × N 商品
//   商品：f1 槽位；f2 已购；f3 {f1 物品ID,f2 数量,f3 类型}；f4 价格；f5 名称；
//         f6 固定 0（界面同时显示铜币/点券双价）；f7 限购
// 消费回馈：1050880 响应
//   f1 状态；f2 开始；f3 结束；f4 服务器时间；f6 × N 档位
//   档位：f1 档位ID（0~2 每日，1000~1002 累计）；f2 状态；f3 × N 奖励
//         {f1 物品ID,f2 数量,f3 类型}；f4 阈值；f5 标题
//
// 名称、说明、掉落、忍者技能、图标解析复用 shop-export / caiqi-export 的本地配置与资源逻辑。
const fs = require('fs');
const path = require('path');
const shop = require('./shop-export');
const caiqi = require('./caiqi-export');
const { extractGameStream, waitForNetlog, frames, pb } = require('./export');

const ACTIVITY_CMD = 199458;
const MAIN_CMD = 1050496;
const REWARD_CMD = 1050880;
const ACTIVITY_ID = 800235;
const ACTIVITY_NAME = '木叶购物节';
const TZ_OFFSET = 8 * 3600;

// 这两个经验卷轴不在 CommonItemCFG 里，图鉴有名字但没有图标字段；
// 客户端实际请求的是同色卷轴图标（14500005 橙 / 14500001 红）。
const ICON_SEED = {
  14500053: 14500005,
  14500052: 14500001
};

// 图鉴里能读到说明，但不在物品表里；补上两条经验卷轴的说明。
const DESC_SEED = {
  14500053: '无技能效果，吞噬此卷轴可提升200点卷轴经验。',
  14500052: '无技能效果，吞噬此卷轴可提升400点卷轴经验。'
};

const CURRENCY = {
  铜币: '11000001',
  点券: '11100002'
};

const CAT_ORDER = ['忍者碎片', '通灵兽碎片', '礼包', '技能书', '材料', '勾玉/符石', '时装碎片', '其他'];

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

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function daysBetween(a, b) {
  if (!isNum(a) || !isNum(b) || b <= a) return null;
  return Math.round((b - a + 1) / 86400);
}

function categoryOf(itemId) {
  return caiqi.categoryOf(itemId);
}

function priceOptionsOf(item) {
  const price = item.price;
  if (!isNum(price)) return [];
  return [
    { 货币: '铜币', 价格: price, 图标: 'images/货币_铜币.png' },
    { 货币: '点券', 价格: price, 图标: 'images/货币_点券.png' }
  ];
}

// ---------- 协议解析 ----------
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

function parseMain(rx) {
  const payloads = frames(rx).filter(([cmd]) => cmd === MAIN_CMD).map(([, p]) => p);
  for (let i = payloads.length - 1; i >= 0; i--) {
    const d = shop.decodeFrame(payloads[i]);
    if (!d || !d.fields) continue;
    const f = d.fields;
    const rawGroups = ga(f, 8);
    if (!rawGroups.length) continue;

    const groups = rawGroups.map((raw) => {
      const x = safePb(raw);
      if (!x) return null;
      const items = ga(x, 5).map((r) => {
        const it = safePb(r);
        if (!it) return null;
        const goods = safePb(g(it, 3));
        if (!goods) return null;
        const itemId = g(goods, 1);
        if (!isNum(itemId)) return null;
        const name = g(it, 5);
        return {
          slot: isNum(g(it, 1)) ? g(it, 1) : null,
          bought: isNum(g(it, 2)) ? g(it, 2) : 0,
          itemId,
          count: isNum(g(goods, 2)) ? g(goods, 2) : 1,
          itemType: g(goods, 3),
          price: isNum(g(it, 4)) ? g(it, 4) : null,
          name: Buffer.isBuffer(name) ? name.toString('utf8').trim() : '',
          currency: g(it, 6),
          limit: isNum(g(it, 7)) ? g(it, 7) : null
        };
      }).filter(Boolean);
      return {
        groupId: isNum(g(x, 1)) ? g(x, 1) : null,
        openAt: isNum(g(x, 2)) ? g(x, 2) : null,
        rawSchedule: isNum(g(x, 3)) ? g(x, 3) : null,
        active: g(x, 4) === 1,
        items
      };
    }).filter(Boolean).sort((a, b) => (a.groupId || 0) - (b.groupId || 0));

    if (!groups.length) continue;

    const chars = [];
    const charMap = new Map();
    const addChars = (fieldNo, kind) => {
      for (const raw of ga(f, fieldNo)) {
        const c = safePb(raw);
        if (!c) continue;
        const id = g(c, 1);
        const ch = g(c, 3);
        const text = Buffer.isBuffer(ch) ? ch.toString('utf8') : '';
        let rec = charMap.get(id);
        if (!rec) {
          rec = { id, char: text };
          charMap.set(id, rec);
          chars.push(rec);
        }
        rec[kind] = isNum(g(c, 2)) ? g(c, 2) : 0;
        if (!rec.char && text) rec.char = text;
      }
    };
    addChars(9, 'valueA');
    addChars(10, 'valueB');

    const exchanges = ga(f, 11).map((raw) => {
      const x = safePb(raw);
      if (!x) return null;
      const label = g(x, 3);
      const rw = safePb(g(x, 6));
      const reqChars = ga(x, 7).map((r) => {
        const z = safePb(r);
        if (!z) return null;
        const text = g(z, 3);
        return {
          字ID: g(z, 1),
          数量: isNum(g(z, 2)) ? g(z, 2) : 1,
          字: Buffer.isBuffer(text) ? text.toString('utf8') : ''
        };
      }).filter(Boolean);
      return {
        id: isNum(g(x, 1)) ? g(x, 1) : null,
        state: g(x, 2),
        name: Buffer.isBuffer(label) ? label.toString('utf8') : '',
        value: isNum(g(x, 4)) ? g(x, 4) : null,
        raw5: g(x, 5),
        reward: rw && isNum(g(rw, 1)) ? { itemId: g(rw, 1), count: isNum(g(rw, 2)) ? g(rw, 2) : 1 } : null,
        chars: reqChars
      };
    }).filter(Boolean);

    return {
      end: isNum(g(f, 2)) ? g(f, 2) : null,
      status: {
        f3: g(f, 3), f4: g(f, 4), f5: g(f, 5), f6: g(f, 6), f7: g(f, 7)
      },
      groups,
      chars,
      exchanges
    };
  }
  return null;
}

function parseRewardTiers(rx) {
  const payloads = frames(rx).filter(([cmd]) => cmd === REWARD_CMD).map(([, p]) => p);
  for (let i = payloads.length - 1; i >= 0; i--) {
    const d = shop.decodeFrame(payloads[i]);
    if (!d || !d.fields) continue;
    const f = d.fields;
    const rawTiers = ga(f, 6);
    if (!rawTiers.length) continue;
    const tiers = rawTiers.map((raw) => {
      const x = safePb(raw);
      if (!x) return null;
      const titleBuf = g(x, 5);
      const tierId = isNum(g(x, 1)) ? g(x, 1) : null;
      const rewards = ga(x, 3).map((r) => {
        const z = safePb(r);
        if (!z) return null;
        return {
          itemId: g(z, 1),
          count: isNum(g(z, 2)) ? g(z, 2) : 1,
          type: g(z, 3)
        };
      }).filter(Boolean);
      return {
        tierId,
        kind: isNum(tierId) && tierId >= 1000 ? '累计' : '每日',
        state: g(x, 2),
        threshold: isNum(g(x, 4)) ? g(x, 4) : null,
        title: Buffer.isBuffer(titleBuf) ? titleBuf.toString('utf8') : '',
        rewards
      };
    }).filter(Boolean);
    return {
      start: isNum(g(f, 2)) ? g(f, 2) : null,
      end: isNum(g(f, 3)) ? g(f, 3) : null,
      serverNow: isNum(g(f, 4)) ? g(f, 4) : null,
      raw5: g(f, 5),
      raw8: ga(f, 8),
      tiers
    };
  }
  return null;
}

// ---------- 配置加载（沿用彩旗献礼的解析流程） ----------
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

// ---------- 图片补全 ----------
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

// 本地 res-cache 里出现过的资源版本：按忍者/图标 ID 找对应版本，用于补旧资源版本里的头像与技能图
function resBuildsFor(userData, ids) {
  const out = new Set();
  const idList = [...ids].map(String).filter(Boolean);
  if (!idList.length) return [];
  const dir = path.join(userData || '', 'res-cache');
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { return []; }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const meta = readJsonSafe(path.join(dir, f), null);
    if (!meta || !meta.build) continue;
    const p = String(meta.pathname || '') + ' ' + String(meta.url || '');
    if (idList.some((id) => p.indexOf(id) >= 0)) out.add(meta.build);
  }
  return [...out].sort((a, b) => buildRank(b) - buildRank(a));
}

async function collectItemIcons(userData, jsonl, ids, buildDirs, cfgLog) {
  const wanted = new Set([...ids].map(String));
  const result = new Map();
  if (!wanted.size) return result;

  let got = await shop.collectIcons(jsonl, wanted);
  for (const [id, info] of got.found) {
    if (info.buf && info.buf.length) result.set(String(id), info);
  }
  for (const [, info] of got.found) {
    if (info.buf || !info.url) continue;
    const c = await shop.loadCached(userData, info.url, 8000);
    if (c.buf && c.buf.length) {
      const id = [...got.found.entries()].find(([, v]) => v === info)?.[0];
      if (id) result.set(String(id), { buf: c.buf, ext: imageExtOf(c.buf) || info.ext, url: info.url });
    }
  }

  let missing = [...wanted].filter((id) => !result.has(id));
  if (missing.length) {
    const local = await shop.loadLocalItemIcons(userData, new Set(missing));
    for (const [id, info] of local) {
      if (info.buf && info.buf.length) result.set(String(id), info);
    }
    missing = missing.filter((id) => !result.has(id));
  }

  if (missing.length) {
    const builds = [...new Set([...(buildDirs || []), 'NarutoBeta6.38Build302'])].filter(Boolean)
      .sort((a, b) => buildRank(b) - buildRank(a));
    for (const id of missing) {
      for (const b of builds) {
        const url = 'https://res.huoying.qq.com/' + b + '/assets/bag/item/' + id + '.png';
        const c = await shop.loadCached(userData, url, 6000);
        if (c.buf && c.buf.length && imageExtOf(c.buf)) {
          result.set(id, { buf: c.buf, ext: imageExtOf(c.buf), url });
          break;
        }
      }
    }
    missing = missing.filter((id) => !result.has(id));
  }

  if (missing.length) cfgLog.push('物品图标缺失=' + missing.join(','));
  return result;
}

async function collectHeadIcons(jsonl, userData, ninjaIds, buildDirs) {
  const wanted = new Set([...ninjaIds].map(String));
  const out = new Map();
  if (!fs.existsSync(jsonl)) return out;

  const reqUrl = new Map();
  const lines = fs.readFileSync(jsonl, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    if (!line || line.indexOf('head_176_68') < 0) continue;
    let o;
    try { o = JSON.parse(line); } catch (e) { continue; }
    if (!o || !o.type) continue;
    const key = JSON.stringify([o.label || '', String(o.id)]);
    if (o.type === 'req' || o.type === 'res') {
      if (o.url) reqUrl.set(key, o.url);
      continue;
    }
    if (o.type !== 'body') continue;
    const u = reqUrl.get(key) || '';
    const m = /head_\d+_\d+(?:%2F|\/)(\d+)(?:%2F|\/)?(?:\d+\.png|\.png)/i.exec(u);
    if (!m || !wanted.has(m[1])) continue;
    let buf;
    try {
      buf = Buffer.from(o.body || '', o.base64 ? 'base64' : 'latin1');
    } catch (e) { continue; }
    const ext = imageExtOf(buf);
    if (ext) out.set(m[1], { buf, ext, url: u });
  }

  const missing = [...wanted].filter((id) => !out.has(id));
  if (missing.length) {
    // res-cache 优先
    const dir = path.join(userData, 'res-cache');
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        const meta = readJsonSafe(path.join(dir, f), null);
        const pn = meta && meta.pathname || '';
        const m = /head_\d+_\d+\/(\d+)(?:\/\d+)?\.png/i.exec(pn);
        if (!m || !missing.includes(m[1]) || out.has(m[1])) continue;
        try {
          const buf = fs.readFileSync(path.join(dir, f.replace(/\.json$/, '.bin')));
          const ext = imageExtOf(buf);
          if (ext) out.set(m[1], { buf, ext, url: meta.url || '' });
        } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
  }

  const still = [...wanted].filter((id) => !out.has(id));
  if (still.length) {
    const builds = [...new Set([
      ...resBuildsFor(userData, still),
      ...(buildDirs || []),
      'NarutoBeta6.38Build302'
    ])].filter(Boolean).sort((a, b) => buildRank(b) - buildRank(a));
    for (const id of still) {
      for (const b of builds) {
        for (const folder of ['head_176_68', 'head_45_45']) {
          const url = 'https://res.huoying.qq.com/' + b + '/assets/battle/role/' + folder + '/' + id + '.png';
          const c = await shop.loadCached(userData, url, 6000);
          const ext = imageExtOf(c.buf);
          if (ext) { out.set(id, { buf: c.buf, ext, url }); break; }
        }
        if (out.has(id)) break;
      }
    }
  }
  return out;
}

// ---------- 输出内容 ----------
function buildMuyeOutput(ctx) {
  const {
    activity, activityName, range, main, reward, nowSec, meta, resolved,
    ninjaOf, skillIcons, headIcons, rewardMap, common, currencyIcons, notes
  } = ctx;
  const actStart = (activity && activity.start) || (reward && reward.start) || null;
  const actEnd = (activity && activity.end) || (main && main.end) || (reward && reward.end) || null;
  const serverNow = (reward && reward.serverNow) || (activity && activity.serverNow) || nowSec;

  const itemNode = (it) => {
    const key = String(it.itemId);
    const m = meta.get(key) || {};
    const rawName = it.name || m.name || m.archiveName || '';
    let name = '';
    if (key.indexOf('204') === 0) name = shop.displayName(key, (m.name || m.archiveName || rawName));
    else if (key.indexOf('224') === 0) name = (m.name || rawName).replace(/碎片$/, '');
    else name = m.name || rawName;
    name = name || rawName || ('物品' + key);

    const src = ICON_SEED[key] || m.src || key;
    const icon = resolved.get(key) || resolved.get(String(src));
    const priceOptions = priceOptionsOf(it);
    const node = {
      类别: categoryOf(key),
      物品ID: it.itemId,
      名称: name,
      说明: m.desc || DESC_SEED[key] || '',
      图标ID: Number(src),
      价格: priceOptions.map((o) => o.货币 + o.价格).join(' 或 '),
      价格选项: priceOptions,
      限购: it.limit,
      已购: it.bought,
      剩余: isNum(it.limit) ? Math.max(0, it.limit - (it.bought || 0)) : null,
      数量: it.count,
      图片: icon ? 'images/' + key + '.' + icon.ext : ''
    };
    if (m.descMarked && m.descMarked !== m.desc) node.说明标记 = m.descMarked;
    if (m.need) node.需求碎片 = m.need;
    if (m.attrs) node.属性加成 = m.attrs;
    const drops = shop.buildDrops(m.rewardId, rewardMap, common);
    if (drops) node.掉落 = drops;
    const nj = ninjaOf && ninjaOf.get(key);
    if (nj) node.忍者 = nj;
    return node;
  };

  const groups = main.groups.map((grp) => ({
    组号: grp.groupId,
    开放时间: shop.fmtTime(grp.openAt),
    开放星期: shop.weekdayOf(grp.openAt),
    状态: grp.active ? '正在开放' : '待开放',
    商品数: grp.items.length,
    商品: grp.items.map(itemNode)
  }));

  const flat = [];
  for (const gnode of groups) {
    for (const x of gnode.商品) flat.push({ 组号: gnode.组号, 开放时间: gnode.开放时间, ...x });
  }
  flat.sort((a, b) => {
    const ca = CAT_ORDER.indexOf(a.类别);
    const cb = CAT_ORDER.indexOf(b.类别);
    return (ca - cb) || ((a.组号 || 0) - (b.组号 || 0)) || ((a.槽位 || 0) - (b.槽位 || 0));
  });

  const rewardName = (itemId) => {
    const key = String(itemId);
    const m = meta.get(key) || {};
    if (key === CURRENCY.铜币) return m.name || '铜币';
    if (key === CURRENCY.点券) return m.name || '点券';
    let name = m.name || m.archiveName || '';
    if (key.indexOf('204') === 0) name = shop.displayName(key, name);
    return name || ('物品' + key);
  };
  const rewardNode = (r) => {
    const key = String(r.itemId);
    const icon = resolved.get(key);
    const node = {
      物品ID: r.itemId,
      名称: rewardName(r.itemId),
      数量: r.count,
      类型: r.type,
      图片: icon ? 'images/' + key + '.' + icon.ext : ''
    };
    if (r.type !== undefined) node.原始类型 = r.type;
    return node;
  };

  const chars = main.chars.map((c) => ({
    字卡ID: c.id,
    字: c.char,
    配置值: c.valueA,
    状态值: c.valueB
  }));
  const exchanges = main.exchanges.map((e) => ({
    档位ID: e.id,
    状态: e.state,
    组合名: e.name,
    数值: e.value,
    所需字卡: e.chars.map((c) => ({ 字ID: c.字ID, 字: c.字, 数量: c.数量 })),
    奖励: e.reward ? rewardNode({ itemId: e.reward.itemId, count: e.reward.count }) : null
  }));

  const tiers = reward ? reward.tiers.map((t) => ({
    档位ID: t.tierId,
    类别: t.kind,
    标题: t.title,
    阈值: t.threshold,
    状态: t.state,
    奖励: t.rewards.map(rewardNode)
  })) : [];

  return {
    抓取时间: shop.fmtTimeW(serverNow || nowSec),
    活动: {
      活动ID: ACTIVITY_ID,
      活动名称: (activity && activity.name) || activityName,
      开始: shop.fmtTime(actStart),
      开始星期: shop.weekdayOf(actStart),
      结束: shop.fmtTime(actEnd),
      结束星期: shop.weekdayOf(actEnd),
      持续天数: daysBetween(actStart, actEnd),
      服务器时间: shop.fmtTime(serverNow)
    },
    货币图标: {
      铜币: currencyIcons && currencyIcons.has('铜币') ? 'images/货币_铜币.png' : '',
      点券: currencyIcons && currencyIcons.has('点券') ? 'images/货币_点券.png' : ''
    },
    顶层状态: main.status,
    商店分期: groups,
    集字玩法: {
      字卡: chars,
      兑换档位: exchanges
    },
    消费回馈: {
      开始: shop.fmtTime(reward && reward.start),
      结束: shop.fmtTime(reward && reward.end),
      档位: tiers
    },
    商品: flat,
    说明备注: notes || []
  };
}

function buildMuyeText(out) {
  const L = [];
  const act = out.活动;
  L.push('火影忍者Online · ' + (act.活动名称 || ACTIVITY_NAME));
  L.push('抓取时间：' + (out.抓取时间 || '（未知）'));
  L.push('活动时间：' + (act.开始 || '（未取到）') + (act.开始星期 ? '（' + act.开始星期 + '）' : '') +
    ' ~ ' + (act.结束 || '（未取到）') + (act.结束星期 ? '（' + act.结束星期 + '）' : '') +
    (act.持续天数 ? '，共 ' + act.持续天数 + ' 天' : ''));
  L.push('货币：铜币 / 点券（images/货币_铜币.png、images/货币_点券.png）；技能图标：images/技能_<图标ID>.png；忍者头像：images/头像_<忍者ID>.png');
  L.push('');

  for (const grp of (out.商店分期 || [])) {
    L.push('【第 ' + grp.组号 + ' 期 · ' + (grp.开放时间 || '未知时间') + ' · ' + grp.状态 + '】 ' + grp.商品数 + ' 件');
    for (const x of grp.商品) {
      L.push('  ' + String(x.物品ID).padEnd(10) + (x.名称 || '（待补）').padEnd(30) +
        ' 价格 ' + (x.价格 || '?') + '，限购 ' + (x.剩余 != null ? x.剩余 + '/' + x.限购 : '?') +
        (x.图片 ? '' : '，【缺图】'));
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
        L.push('      对应忍者：' + x.忍者.忍者ID + '（' + (x.忍者.来源 || '') + '）' +
          (x.忍者.头像 ? '，头像：' + x.忍者.头像 : ''));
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

  if (out.集字玩法) {
    L.push('【集字玩法 · 木叶购物狂欢】');
    L.push('  字卡：' + (out.集字玩法.字卡 || []).map((c) => c.字 + '（配置' + c.配置值 + ' / 状态' + c.状态值 + '）').join(' '));
    for (const e of (out.集字玩法.兑换档位 || [])) {
      L.push('  ' + e.档位ID + ' ' + (e.组合名 || '') + '（数值 ' + e.数值 + '，状态 ' + e.状态 + '）' +
        ' → ' + (e.奖励 ? e.奖励.名称 + '×' + e.奖励.数量 : '无奖励'));
    }
    L.push('');
  }

  if (out.消费回馈 && out.消费回馈.档位 && out.消费回馈.档位.length) {
    L.push('【消费回馈】 ' + (out.消费回馈.开始 || '') + ' ~ ' + (out.消费回馈.结束 || ''));
    for (const t of out.消费回馈.档位) {
      L.push('  ' + (t.标题 || t.档位ID) + '（阈值 ' + t.阈值 + '，状态 ' + t.状态 + '）：' +
        (t.奖励 || []).map((r) => r.名称 + '×' + r.数量).join('、'));
    }
    L.push('');
  }

  const allItems = out.商品 || [];
  const img = allItems.filter((x) => x.图片).length;
  const frags = allItems.filter((x) => String(x.物品ID).indexOf('204') === 0);
  const fragSkills = frags.filter((x) => x.忍者 && x.忍者.技能列表 && x.忍者.技能列表.length).length;
  const fragHeads = frags.filter((x) => x.忍者 && x.忍者.头像).length;
  L.push('共 ' + allItems.length + ' 件商品；图片 ' + img + '/' + allItems.length +
    '；忍者碎片技能 ' + fragSkills + '/' + frags.length +
    '；忍者头像 ' + fragHeads + '/' + frags.length);
  if (out.说明备注 && out.说明备注.length) {
    L.push('');
    L.push('备注：');
    for (const n of out.说明备注) L.push('  ' + n);
  }
  return L.join('\r\n');
}

// ---------- 导出入口 ----------
async function exportSession(opts) {
  const userData = (opts && opts.userData) || '';
  const notes = [];
  const cfgLog = [];
  const files = { json: '', txt: '', diag: '', images: 0 };
  let out = null;
  let dir = (opts && opts.outDir) || '';
  let error = '';
  let iconResolved = new Map();
  let skillIcons = new Map();
  let headIcons = new Map();
  let currencyIcons = new Map();

  try {
    let netlog = opts && opts.netlog;
    let jsonl = opts && opts.jsonl;
    if (!netlog || !jsonl) {
      const sessionDir = opts && opts.sessionDir;
      if (!sessionDir) throw new Error('缺少 sessionDir 或 netlog/jsonl');
      const filesInDir = fs.readdirSync(sessionDir);
      if (!netlog) {
        const f = filesInDir.find((x) => /^netlog-.*\.json$/.test(x));
        if (f) netlog = path.join(sessionDir, f);
      }
      if (!jsonl) {
        const f = filesInDir.find((x) => /^http-.*\.jsonl$/.test(x));
        if (f) jsonl = path.join(sessionDir, f);
      }
    }
    if (!netlog || !fs.existsSync(netlog)) throw new Error('找不到 netlog 文件');
    if (!jsonl || !fs.existsSync(jsonl)) throw new Error('找不到 http jsonl 文件');

    const stream = extractGameStream(netlog, [MAIN_CMD, REWARD_CMD, ACTIVITY_CMD]);
    const rx = stream.rx;
    const activity = findActivity(rx);
    const main = parseMain(rx);
    if (!main) throw new Error('抓包里没有木叶购物节主数据（1050496 未出现有效商品组）。请确认已打开「木叶购物节」页面。');
    const reward = parseRewardTiers(rx);

    const buildDirs = await shop.resolveBuildDirs(jsonl);
    const dirHints = await shop.resolveDirHints(jsonl);

    const itemIds = new Set();
    for (const grp of main.groups) for (const it of grp.items) itemIds.add(String(it.itemId));
    const rewardItemIds = new Set();
    for (const e of main.exchanges) if (e.reward) rewardItemIds.add(String(e.reward.itemId));
    if (reward) for (const t of reward.tiers) for (const r of t.rewards) rewardItemIds.add(String(r.itemId));
    for (const id of rewardItemIds) itemIds.add(id);
    for (const id of Object.values(CURRENCY)) itemIds.add(id);
    const itemIdList = [...itemIds];

    const cfg = await loadConfigs(userData, buildDirs, dirHints, itemIdList, cfgLog);

    // 忍者碎片 → 忍者 ID / 技能
    const ninjaOf = new Map();
    const fragIds = [...new Set([...main.groups.flatMap((g) => g.items.map((it) => String(it.itemId)))])]
      .filter((id) => id.indexOf('204') === 0);
    let skillIconTotal = 0;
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
      const segments = await caiqi.collectSkillSegments(jsonl);
      const heads = segments.map((s) => s.ninja);
      const got = caiqi.resolveNinjaByHeads({
        fragIds, meta: cfg.meta, idxBuf: idx.buf,
        ninjaSkills: nsGot.map, skills: skGot.map, heads, ninjaMap
      });
      for (const [id, info] of got.ninjaOf) ninjaOf.set(id, info);
      for (const n of got.notes) notes.push(n);

      for (const info of ninjaOf.values()) {
        const seg = info.头像ID ? segments.find((s) => s.ninja === String(info.头像ID)) : null;
        caiqi.applySkillSegment(info.技能列表 || [], seg, skGot.map);
      }

      // 头像图（忍者卡片 / 头像请求）
      const ninjaIds = new Set([...ninjaOf.values()].map((x) => String(x.忍者ID)));
      headIcons = await collectHeadIcons(jsonl, userData, ninjaIds, buildDirs);
      for (const info of ninjaOf.values()) {
        const h = headIcons.get(String(info.忍者ID));
        if (h) info.头像 = 'images/头像_' + info.忍者ID + '.' + h.ext;
      }

      // 技能图标
      const skillIds = new Set();
      for (const info of ninjaOf.values()) {
        for (const s of (info.技能列表 || [])) {
          if (s.图标ID) skillIds.add(String(s.图标ID));
        }
      }
      skillIconTotal = skillIds.size;
      if (skillIds.size) {
        const gotSkillIcons = await shop.collectSkillIcons(jsonl, skillIds);
        for (const [id, info] of gotSkillIcons.found) {
          if (info.buf && info.buf.length) skillIcons.set(String(id), info);
        }
        for (const [, info] of gotSkillIcons.found) {
          if (info.buf || !info.url) continue;
          const c = await shop.loadCached(userData, info.url, 8000);
          if (c.buf && c.buf.length) {
            const entry = [...gotSkillIcons.found.entries()].find(([, v]) => v === info);
            if (entry) skillIcons.set(String(entry[0]), { buf: c.buf, ext: imageExtOf(c.buf) || info.ext, url: info.url });
          }
        }
        let missingSkills = [...skillIds].filter((id) => !skillIcons.has(id));
        if (missingSkills.length) {
          try {
            await shop.fillMissingSkillIcons(userData, skillIcons, missingSkills,
              gotSkillIcons.builds, gotSkillIcons.dirs, buildDirs, cfgLog, gotSkillIcons.found);
          } catch (e) {
            cfgLog.push('技能图标兜底失败:' + ((e && e.message) || String(e)));
          }
          missingSkills = [...skillIds].filter((id) => !skillIcons.has(id));
        }
        // 二次兜底：按缺失技能所属忍者的历史资源版本补图（例如 8.44Build302 的十藏）
        if (missingSkills.length) {
          const missingSet = new Set(missingSkills);
          const ninjaIds = new Set();
          for (const info of ninjaOf.values()) {
            if ((info.技能列表 || []).some((s) => missingSet.has(String(s.图标ID)))) {
              ninjaIds.add(String(info.忍者ID));
            }
          }
          const dirs = [...new Set([...(gotSkillIcons.dirs || []), '40'])];
          const builds = [...new Set([...resBuildsFor(userData, ninjaIds), ...(buildDirs || [])])]
            .filter(Boolean).sort((a, b) => buildRank(b) - buildRank(a));
          for (const id of [...missingSet]) {
            for (const b of builds) {
              let done = false;
              for (const d of dirs) {
                const url = 'https://res.huoying.qq.com/' + b + '/assets/skill/' + d + '/' + id + '.png';
                const c = await shop.loadCached(userData, url, 6000);
                const ext = imageExtOf(c.buf);
                if (ext) {
                  skillIcons.set(String(id), { buf: c.buf, ext, url });
                  done = true;
                  break;
                }
              }
              if (done) break;
            }
          }
          missingSkills = [...skillIds].filter((id) => !skillIcons.has(id));
        }
        if (missingSkills.length) cfgLog.push('技能图标缺失=' + missingSkills.length + '/' + skillIconTotal);
        else cfgLog.push('技能图标=' + skillIcons.size + '/' + skillIconTotal);
        for (const info of ninjaOf.values()) {
          for (const s of (info.技能列表 || [])) {
            const icon = skillIcons.get(String(s.图标ID));
            if (icon) s.图标 = 'images/技能_' + s.图标ID + '.' + icon.ext;
          }
        }
      }
    }

    // 物品图标（商品 + 集字奖励 + 消费回馈奖励 + 货币）
    const iconIds = new Set();
    const iconIdOf = (id) => String(ICON_SEED[id] || (cfg.meta.get(String(id)) || {}).src || id);
    for (const id of itemIdList) iconIds.add(iconIdOf(id));
    iconIds.add(CURRENCY.铜币);
    iconIds.add(CURRENCY.点券);
    const iconMap = await collectItemIcons(userData, jsonl, iconIds, buildDirs, cfgLog);

    const resolved = new Map();
    for (const id of itemIdList) {
      const srcId = iconIdOf(id);
      const info = iconMap.get(srcId) || iconMap.get(String(id));
      if (info && info.buf) resolved.set(String(id), info);
    }
    iconResolved = resolved;

    for (const [name, id] of Object.entries(CURRENCY)) {
      const info = resolved.get(id) || iconMap.get(id);
      if (info && info.buf) currencyIcons.set(name, info);
    }

    const nowSec = (reward && reward.serverNow) ||
      (activity && activity.serverNow) || Math.floor(Date.now() / 1000);
    const effectiveLog = cfgLog.filter((x) => !/技能图标依旧缺失/.test(x));
    out = buildMuyeOutput({
      activity, activityName: ACTIVITY_NAME, range: null, main, reward, nowSec,
      meta: cfg.meta, resolved, ninjaOf, skillIcons, headIcons,
      rewardMap: cfg.rewardMap, common: cfg.common,
      currencyIcons, notes: notes.concat(effectiveLog.filter((x) => /缺失|未取到|失败/.test(x)))
    });

    // 输出目录
    if (!dir) dir = path.join(userData || process.cwd(), '火影木叶购物节', '木叶购物节_' + timestamp());
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'images'), { recursive: true });

    for (const [id, info] of resolved) {
      try {
        fs.writeFileSync(path.join(dir, 'images', id + '.' + info.ext), info.buf);
        files.images++;
      } catch (e) { /* ignore */ }
    }
    for (const [id, info] of skillIcons) {
      try {
        fs.writeFileSync(path.join(dir, 'images', '技能_' + id + '.' + info.ext), info.buf);
        files.images++;
      } catch (e) { /* ignore */ }
    }
    for (const [id, info] of headIcons) {
      try {
        fs.writeFileSync(path.join(dir, 'images', '头像_' + id + '.' + info.ext), info.buf);
        files.images++;
      } catch (e) { /* ignore */ }
    }
    for (const [name, info] of currencyIcons) {
      try {
        fs.writeFileSync(path.join(dir, 'images', '货币_' + name + '.' + info.ext), info.buf);
        files.images++;
      } catch (e) { /* ignore */ }
    }

    files.json = path.join(dir, '木叶购物节.json');
    fs.writeFileSync(files.json, JSON.stringify(out, null, 2), 'utf8');
    files.txt = path.join(dir, '木叶购物节.txt');
    fs.writeFileSync(files.txt, buildMuyeText(out), 'utf8');

    const diag = [];
    diag.push('木叶购物节导出诊断');
    diag.push('时间：' + new Date().toLocaleString());
    diag.push('netlog：' + netlog);
    diag.push('http jsonl：' + jsonl);
    diag.push('活动：' + (out.活动.活动名称 || '') + '（' + out.活动.活动ID + '）');
    diag.push('商品数：' + (out.商品 || []).length);
    diag.push('商品图片：' + out.商品.filter((x) => x.图片).length + '/' + out.商品.length);
    diag.push('忍者技能图标：' + skillIcons.size + '/' + skillIconTotal);
    diag.push('忍者头像：' + headIcons.size);
    diag.push('货币图标：' + [...currencyIcons.keys()].join('/'));
    for (const x of (typeof effectiveLog !== 'undefined' ? effectiveLog : cfgLog)) diag.push('配置：' + x);
    if (notes.length) diag.push('备注：' + notes.join('；'));
    files.diag = path.join(dir, '导出诊断.txt');
    fs.writeFileSync(files.diag, diag.join('\r\n'), 'utf8');
  } catch (e) {
    error = (e && e.stack) || String(e);
    try {
      if (dir) fs.mkdirSync(dir, { recursive: true });
    } catch (_) { /* ignore */ }
  }

  return {
    dir, files, error, out,
    counts: {
      items: out ? out.商品.length : 0,
      itemImages: out ? out.商品.filter((x) => x.图片).length : 0,
      skills: skillIcons.size,
      skillTotal: out ? [...new Set(out.商品.flatMap((x) => (x.忍者 && x.忍者.技能列表 || []).map((s) => s.图标ID)).filter(Boolean))].length : 0,
      heads: headIcons.size,
      images: files.images
    }
  };
}

async function runMuyeShoppingExport(opts) {
  const { app, shell } = require('electron');
  const userData = (opts && opts.userData) || app.getPath('userData');
  let outDir = opts && opts.outDir;
  if (!outDir) {
    try {
      outDir = path.join(app.getPath('desktop'), '火影木叶购物节', '木叶购物节_' + timestamp());
    } catch (e) {
      outDir = path.join(userData, '火影木叶购物节', '木叶购物节_' + timestamp());
    }
  }
  const netlog = (opts && opts.netlog) || await waitForNetlog(userData, opts && opts.mainPid);
  const jsonl = (opts && opts.jsonl) || shop.findSessionJsonl(userData, netlog);
  const res = await exportSession({
    userData, netlog, jsonl, outDir
  });
  try { shell.showItemInFolder(res.files.json || res.dir); } catch (e) { /* ignore */ }
  return res;
}

module.exports = {
  runMuyeShoppingExport,
  exportSession,
  findActivity,
  parseMain,
  parseRewardTiers,
  buildMuyeOutput,
  buildMuyeText,
  ACTIVITY_ID,
  ACTIVITY_NAME,
  MAIN_CMD,
  REWARD_CMD
};

if (require.main === module) {
  (async () => {
    const argv = process.argv.slice(2);
    const get = (k) => {
      const i = argv.indexOf(k);
      return i >= 0 ? argv[i + 1] : '';
    };
    const sessionDir = get('--session');
    const outDir = get('--out');
    const userData = get('--user-data') || process.env.APPDATA + '/naruto-online-launcher';
    const res = await exportSession({ sessionDir, outDir, userData });
    console.log(JSON.stringify({ dir: res.dir, files: res.files, error: res.error, counts: res.counts }, null, 2));
    if (res.error) process.exit(1);
  })();
}
