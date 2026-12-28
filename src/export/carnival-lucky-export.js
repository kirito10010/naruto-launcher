// carnival-lucky-export.js —— 「超级嘉年华 · 幸运抽奖」抓包导出（独立模块）
//
// 协议（2026-12-17 样本）：
//   199458  响应：活动列表；超级嘉年华 = 800261
//   1050359 响应：
//     f1 = 状态，f2 = { f1: 活动开始, f2: 活动结束 }
//     f3 = 棋盘信息：
//       f1 / f3 / f4 / f5 = 含义未确认，原样保留
//       f2 × N = 棋盘奖励：f1 = 奖励ID，f3 = { f1: 物品ID, f2: 数量, f3: 标记 }，
//                 f4 = 保留，f5 = 名称
//       f6 = 刷新周期（1200 秒 = 20 分钟）
//     f4 = 含义未确认，原样保留
//     f5 = 累计开抽奖励：f3 × M 条，每条 f1 = 档位原始值，
//          f2 = { f1: 序号, f2: 0, f3 × 奖励物品, f4: 累计开抽次数, f5: 名称 }
//     f6 / f7 = 含义未确认，原样保留
//
// 棋盘共 16 格；1050359 只返回 11 条随机奖励，游戏内其余 5 格为固定奖金池百分比点券
// （1% / 5% / 10% / 15% / 30%，响应不单独列出；百分比与浮窗描述来自游戏内截图）。
//
// 概率：官方概率公示（A=1%、B=2%、C=3%、D=7%、E=14%、F=20%、G=30%）。
// 本盘每格中奖概率 = 该格权重 / 本盘 16 格权重合计 × 100%；5折券同理。
// 实测每盘 16 格权重合计会随棋盘变化（不是固定 100），因此公示未收录且未预记录的物品
// 不做猜测，档位/权重/概率留空（null）。
const fs = require('fs');
const path = require('path');
const shop = require('./shop-export');
const carnival = require('./carnival-export');
const { extractGameStream, waitForNetlog, frames, pb } = require('./export');

const CMD_LUCKY = 1050359;
const ACTIVITY_CMD = 199458;
const ACTIVITY_ID = 800261;
const ACTIVITY_NAME = '超级嘉年华·幸运抽奖';
const BOARD_CELLS = 16;

const SPECIAL_NAMES = { 1: '5折券', 2: '8折券', 3: '9折券' };
const POOL_FIXED = [1, 5, 10, 15, 30];
const BUILTIN_ICON_DIR = path.join(__dirname, 'assets', 'carnival');
const BUILTIN_ITEM_ICONS = {
  '1': 'coupon_5.png',
  '2': 'coupon_8.png',
  '3': 'coupon_9.png'
};
const BUILTIN_FIXED_ICONS = {
  1: 'bonus_1.png',
  5: 'bonus_5.png',
  10: 'bonus_10.png',
  15: 'bonus_15.png',
  30: 'bonus_30.png'
};
const FRAGMENT_DESC_RE = /招募[，,]?\s*升星(.+?)所需材料/;

const TIER_WEIGHTS = { A: 1, B: 2, C: 3, D: 7, E: 14, F: 20, G: 30 };
const VALID_WEIGHTS = [1, 2, 3, 7, 14, 20, 30];
const LEARNED_FILE_NAME = 'lucky-probability-learned.json';

const PUBLIC_TIERS = [
  ['G', 30, ['铃铛', '烤肉', '解印符']],
  ['F', 20, ['妙木山任选包', '中级精炼符', '试验剂']],
  ['E', 14, ['3级防御勾玉', '3级抗性勾玉', '高级精炼符', '试验保护剂', '体力药水',
    '3级忍术勾玉', '3级生命勾玉', '高级试验保护剂', '3级攻击勾玉', '修炼丸']],
  ['D', 7, ['9折券', '符咒材料包', '封印之卷', '羁绊手札任选包', '高级试验剂', '稀有宝具精粹']],
  ['C', 3, ['8折券', '雏田[夏装]碎片', '阿斯玛[夏装]碎片', '白[秽土转生]碎片',
    '凯[夏装]碎片', '大蛇丸[晓]碎片', '卡卡西[夏装]碎片']],
  ['B', 2, ['猿飞日斩[秽土转生]碎片', '千手扉间[秽土转生]碎片', '1%奖金', '5折券',
    '我爱罗[西装]碎片', '佐助[浪人]碎片', '波风水门碎片',
    '奇拉比[八尾人柱力]碎片', '宇智波斑[秽土转生·解]碎片']],
  ['A', 1, ['5%奖金', '10%奖金', '15%奖金', '30%奖金', '漩涡玖辛奈[血红辣椒]碎片',
    '宇智波鼬[和服]碎片', '小南[神之天使]碎片']]
];

const PROB_NAME_TABLE = new Map();
for (const [tier, weight, names] of PUBLIC_TIERS) {
  for (const name of names) PROB_NAME_TABLE.set(name, { tier, weight, source: 'public' });
}
const PROB_KEYS_SORTED = [...PROB_NAME_TABLE.keys()].sort((a, b) => b.length - a.length);

// 协议简称 → 公示正名（带说明时优先用说明修正；这里兜底没有说明的旧数据）
const PROB_NAME_ALIASES = {
  '小南神之天使碎片': '小南[神之天使]碎片',
  '秽土三代碎片': '猿飞日斩[秽土转生]碎片'
};

// 当前公示表已覆盖奖池全部奖励；保留 learned 文件与别名兜底用于后续手动覆盖
const LEARNED_SEED = {};
const LEARNED_SEED_BY_ID = {};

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
const bufText = (v) => (Buffer.isBuffer(v) ? v.toString('utf8').trim() : '');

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

function parseRange(buf) {
  const f = safePb(buf);
  if (!f) return null;
  const start = g(f, 1), end = g(f, 2);
  if (!isNum(start) || !isNum(end)) return null;
  return { start, end };
}

function parseItemStruct(buf) {
  const f = safePb(buf);
  if (!f) return null;
  const itemId = g(f, 1);
  if (!isNum(itemId)) return null;
  return {
    itemId,
    count: isNum(g(f, 2)) ? g(f, 2) : 1,
    flag: isNum(g(f, 3)) ? g(f, 3) : 0
  };
}

function parseReward(buf) {
  const f = safePb(buf);
  if (!f) return null;
  const it = parseItemStruct(g(f, 3));
  if (!it) return null;
  return {
    prizeId: isNum(g(f, 1)) ? g(f, 1) : null,
    itemId: it.itemId,
    count: it.count,
    flag: it.flag,
    raw4: isNum(g(f, 4)) ? g(f, 4) : null,
    name: bufText(g(f, 5))
  };
}

function parseProgress(buf) {
  const f = safePb(buf);
  if (!f) return null;
  const inner = safePb(g(f, 2));
  if (!inner) return null;
  const items = ga(inner, 3).map(parseItemStruct).filter(Boolean);
  if (!items.length) return null;
  return {
    rawSlot: isNum(g(f, 1)) ? g(f, 1) : null,
    index: isNum(g(inner, 1)) ? g(inner, 1) : null,
    draws: isNum(g(inner, 4)) ? g(inner, 4) : null,
    name: bufText(g(inner, 5)),
    items
  };
}

function parseLuckyDraw(rx) {
  const snaps = [];
  for (const [cmd, payload] of frames(rx)) {
    if (cmd !== CMD_LUCKY) continue;
    const d = shop.decodeFrame(payload);
    if (!d || !d.fields) continue;
    const f = d.fields;
    const f3 = safePb(g(f, 3));
    if (!f3) continue;
    const rewards = ga(f3, 2).map(parseReward).filter(Boolean);
    if (!rewards.length) continue;
    const f5 = safePb(g(f, 5));
    const progress = f5 ? ga(f5, 3).map(parseProgress).filter(Boolean) : [];
    snaps.push({
      range: parseRange(g(f, 2)),
      rewards,
      progress,
      refresh: {
        intervalSec: isNum(g(f3, 6)) ? g(f3, 6) : null,
        raw: {
          f3_1: isNum(g(f3, 1)) ? g(f3, 1) : null,
          f3_3: isNum(g(f3, 3)) ? g(f3, 3) : null,
          f3_4: isNum(g(f3, 4)) ? g(f3, 4) : null,
          f3_5: isNum(g(f3, 5)) ? g(f3, 5) : null,
          f3_6: isNum(g(f3, 6)) ? g(f3, 6) : null,
          f4: isNum(g(f, 4)) ? g(f, 4) : null,
          f5_1: f5 && isNum(g(f5, 1)) ? g(f5, 1) : null,
          f5_2: f5 && isNum(g(f5, 2)) ? g(f5, 2) : null,
          f6: isNum(g(f, 6)) ? g(f, 6) : null,
          f7: isNum(g(f, 7)) ? g(f, 7) : null
        }
      }
    });
  }
  if (!snaps.length) return null;
  return Object.assign({ snapshots: snaps.length }, snaps[snaps.length - 1]);
}

// 碎片物品（204xxxxx）协议里的 f5 名称有时是简称/缺方括号（如「小南神之天使碎片」「秽土三代碎片」），
// 从物品说明「招募，升星小南[神之天使]所需材料。」里取正名，统一成「XXX碎片」
function fragmentNameFromDesc(itemId, desc) {
  if (String(itemId).indexOf('204') !== 0) return '';
  const m = FRAGMENT_DESC_RE.exec(String(desc || ''));
  return m ? m[1].trim() + '碎片' : '';
}

function rewardNameOf(itemId, rawName, meta) {
  const key = String(itemId);
  const m = meta && meta.get(key);
  const fromDesc = (m && m.desc) ? fragmentNameFromDesc(itemId, m.desc) : '';
  if (fromDesc) return fromDesc;
  const base = rawName || SPECIAL_NAMES[itemId] || (m && m.name) || '';
  if (!base) return '';
  if (rawName || SPECIAL_NAMES[itemId]) return shop.displayName(itemId, base);
  return base;
}

function round4(v) {
  return Math.round(v * 10000) / 10000;
}

function stripParenSuffix(name) {
  return String(name || '').trim().replace(/[（(][^（）()]*[）)]\s*$/, '').trim();
}

function tierOfWeight(weight) {
  for (const [tier, w] of Object.entries(TIER_WEIGHTS)) {
    if (w === weight) return tier;
  }
  return '';
}

function lookupPublicProbability(name) {
  if (!name) return null;
  let value = String(name).trim();
  if (PROB_NAME_ALIASES[value]) value = PROB_NAME_ALIASES[value];
  const candidates = [value, stripParenSuffix(value)];
  for (const cand of candidates) {
    const hit = PROB_NAME_TABLE.get(cand);
    if (hit) return hit;
  }
  for (const key of PROB_KEYS_SORTED) {
    if (candidates.some((cand) => cand.includes(key))) return PROB_NAME_TABLE.get(key);
  }
  return null;
}

function resolveProbabilityInfo(name, itemId, learned) {
  const pub = lookupPublicProbability(name);
  if (pub) return pub;
  const idKey = itemId == null ? '' : String(itemId);
  if (idKey && learned) {
    const entry = learned instanceof Map ? learned.get(idKey) : learned[idKey];
    if (entry && isNum(entry.weight) && VALID_WEIGHTS.includes(entry.weight)) {
      return {
        tier: entry.tier || tierOfWeight(entry.weight),
        weight: entry.weight,
        source: entry.source || 'learned'
      };
    }
  }
  const seedKey = LEARNED_SEED_BY_ID[idKey] || PROB_NAME_ALIASES[String(name || '').trim()] || String(name || '').trim();
  const seed = LEARNED_SEED[seedKey] || LEARNED_SEED[stripParenSuffix(seedKey)];
  if (seed) return { tier: seed.tier, weight: seed.weight, source: seed.source || 'inferred' };
  return null;
}

function fixedProbabilityInfo(percent, name) {
  let pct = isNum(percent) ? percent : 0;
  if (!pct) {
    const m = /(\d+)\s*%/.exec(String(name || ''));
    if (m) pct = parseInt(m[1], 10);
  }
  if (pct === 1) return { tier: 'B', weight: 2, source: 'public' };
  if (pct === 5 || pct === 10 || pct === 15 || pct === 30) {
    return { tier: 'A', weight: 1, source: 'public' };
  }
  return null;
}

function annotateBoardProbabilities(rewards, fixedRewards, learned) {
  const newLearned = {};
  const notes = [];
  const all = [];
  const unknown = [];
  let knownSum = 0;

  for (const node of rewards) {
    const info = resolveProbabilityInfo(node.名称 || '', node.物品ID, learned);
    node.档位 = info ? info.tier : '';
    node.权重 = info ? info.weight : null;
    node.概率 = null;
    if (info) knownSum += info.weight;
    else unknown.push(node);
    all.push(node);
  }
  for (const node of fixedRewards) {
    const info = fixedProbabilityInfo(node.百分比, node.名称);
    node.档位 = info ? info.tier : '';
    node.权重 = info ? info.weight : null;
    node.概率 = null;
    if (info) knownSum += info.weight;
    else unknown.push(node);
    all.push(node);
  }

  if (unknown.length) {
    notes.push('公示概率未收录：' +
      unknown.map((x) => (x.名称 || x.物品ID) + '（物品ID ' + x.物品ID + '）').join('、') +
      '；本盘总权重不固定为 100，不自动猜测，档位/权重/概率已留空');
  }

  const unresolved = all.filter((x) => x.权重 == null);
  const totalWeight = unresolved.length === 0 ? knownSum : null;
  if (totalWeight && totalWeight > 0) {
    for (const node of all) {
      if (node.权重 != null) node.概率 = round4(node.权重 * 100 / totalWeight);
    }
  }
  const fiveNodes = all.filter((x) => String(x.名称 || '').includes('5折券'));
  let fiveDiscountProbability;
  if (!fiveNodes.length) {
    fiveDiscountProbability = 0;
  } else if (totalWeight && totalWeight > 0) {
    const fw = fiveNodes.reduce((n, x) => n + (x.权重 || 0), 0);
    fiveDiscountProbability = round4(fw * 100 / totalWeight);
  } else {
    fiveDiscountProbability = null;
  }

  return {
    totalWeight,
    fiveDiscountProbability,
    newLearned,
    notes,
    unresolvedNames: unresolved.map((x) => x.名称 || String(x.物品ID || ''))
  };
}

function loadBuiltinIcon(file) {
  try {
    const buf = fs.readFileSync(path.join(BUILTIN_ICON_DIR, file));
    return buf && buf.length ? { buf: buf, ext: 'png', url: 'builtin:' + file } : null;
  } catch (e) {
    return null;
  }
}

function loadLearnedFile(userData) {
  const p = path.join(userData, LEARNED_FILE_NAME);
  try {
    if (!fs.existsSync(p)) return { path: p, items: {} };
    const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (doc && doc.items && typeof doc.items === 'object') return { path: p, items: doc.items };
  } catch (e) { /* ignore */ }
  return { path: p, items: {} };
}

function saveLearnedFile(p, items) {
  const doc = {
    version: 1,
    updatedAt: shop.fmtTimeW(Math.floor(Date.now() / 1000)),
    items
  };
  fs.writeFileSync(p, JSON.stringify(doc, null, 2), 'utf8');
}

function buildLuckyOutput(ctx) {
  const { activity, parsed, meta, resolved, nowSec } = ctx;
  const actStart = (activity && activity.start) || (parsed.range && parsed.range.start) || null;
  const actEnd = (activity && activity.end) || (parsed.range && parsed.range.end) || null;
  const interval = parsed.refresh.intervalSec;

  const rewards = parsed.rewards.map((r, i) => {
    const key = String(r.itemId);
    const m = (meta && meta.get(key)) || {};
    const icon = resolved && resolved.get(key);
    const iconId = m.src ? Number(m.src) : r.itemId;
    return {
      序号: i + 1,
      奖励ID: r.prizeId,
      物品ID: r.itemId,
      名称: rewardNameOf(r.itemId, r.name, meta),
      数量: r.count,
      说明: m.desc || '',
      图标ID: iconId,
      图片: icon ? 'images/' + r.itemId + '.' + icon.ext : ''
    };
  });

  const progress = (parsed.progress || []).map((p, i) => {
    const items = p.items.map((it) => {
      const key = String(it.itemId);
      const m = (meta && meta.get(key)) || {};
      return {
        物品ID: it.itemId,
        名称: rewardNameOf(it.itemId, SPECIAL_NAMES[it.itemId] || '', meta) || m.name || '',
        数量: it.count
      };
    });
    return {
      序号: i + 1,
      开抽次数: p.draws,
      名称: p.name || items.map((x) => x.名称 + '×' + x.数量).join(' + '),
      奖励物品: items
    };
  });

  const missingFixed = Math.max(0, BOARD_CELLS - rewards.length);
  const fixedRewards = missingFixed > 0 ? POOL_FIXED.map((pct) => ({
    名称: '奖金池点券（' + pct + '%）',
    百分比: pct,
    数量: 1,
    格数: 1,
    说明: '可获得当前奖金池的' + pct + '%点券。',
    图片: 'images/' + BUILTIN_FIXED_ICONS[pct]
  })) : [];
  const probability = annotateBoardProbabilities(rewards, fixedRewards, ctx.learned || {});
  if (typeof ctx.onLearned === 'function' && Object.keys(probability.newLearned).length) {
    ctx.onLearned(probability.newLearned);
  }
  if (typeof ctx.onNote === 'function') {
    for (const msg of probability.notes) ctx.onNote(msg);
  }
  return {
    抓取时间: shop.fmtTimeW(nowSec),
    活动: {
      活动ID: ACTIVITY_ID,
      活动名称: (activity && activity.name) || '超级嘉年华',
      开始: shop.fmtTime(actStart),
      开始星期: shop.weekdayOf(actStart),
      结束: shop.fmtTime(actEnd),
      结束星期: shop.weekdayOf(actEnd),
      持续天数: daysBetween(actStart, actEnd)
    },
    刷新: {
      刷新周期秒: interval,
      刷新周期分钟: isNum(interval) ? Math.round(interval / 60 * 100) / 100 : null,
      说明: '协议 f3.f6 为棋盘刷新周期（1200 秒 = 20 分钟）；具体刷新倒计时以游戏内为准。重新进入幸运抽奖页签会重新请求 1050359，抓包导出取本次会话最后一次响应。',
      原始字段: parsed.refresh.raw
    },
    棋盘说明: '棋盘共 ' + BOARD_CELLS + ' 格；1050359 返回 ' + rewards.length + ' 条随机奖励' +
      (missingFixed > 0 ? '，其余 ' + missingFixed + ' 格为固定奖金池百分比点券（' +
        POOL_FIXED.map((p) => p + '%').join('、') + '），响应未单独列出，按游戏内浮窗补充' : '') + '。',
    概率说明: '按官方概率公示（A=1%、B=2%、C=3%、D=7%、E=14%、F=20%、G=30%）及本盘 16 格权重计算：本格单次抽取概率 = 权重 ÷ 本盘总权重 × 100%；5折券概率 = 本盘 5折券权重 ÷ 本盘总权重 × 100%（本盘无 5折券时为 0）；本盘总权重随棋盘变化，不固定为 100。',
    总权重: probability.totalWeight,
    '5折券概率': probability.fiveDiscountProbability,
    奖励: rewards,
    固定奖励: fixedRewards,
    累计开抽奖励: progress
  };
}

function formatPercentText(value) {
  if (value == null) return '';
  return (Math.round(value * 100) / 100) + '%';
}

function probabilityTextOf(x) {
  if (!x.档位) return '概率未知（公示未收录，已留空）';
  let text = x.档位 + '档' + x.权重 + '%';
  if (x.概率 != null) text += '，本盘' + formatPercentText(x.概率);
  return text;
}

function buildLuckyText(out, notes) {
  const L = [];
  const act = out.活动;
  L.push('火影忍者Online · 超级嘉年华 · 幸运抽奖');
  L.push('抓取时间：' + (out.抓取时间 || '（未知）'));
  L.push('');
  L.push('活动时间：' + (act.开始 || '（未取到）') + (act.开始星期 ? '（' + act.开始星期 + '）' : '') +
    ' ~ ' + (act.结束 || '（未取到）') + (act.结束星期 ? '（' + act.结束星期 + '）' : '') +
    (act.持续天数 ? '，共 ' + act.持续天数 + ' 天' : ''));
  if (out.刷新 && out.刷新.刷新周期秒 != null) {
    L.push('刷新周期：' + out.刷新.刷新周期秒 + ' 秒' +
      (out.刷新.刷新周期分钟 != null ? '（' + out.刷新.刷新周期分钟 + ' 分钟）' : ''));
  }
  if (out.棋盘说明) L.push('说明：' + out.棋盘说明);
  if (out.概率说明) L.push('概率说明：' + out.概率说明);
  const fiveProbability = out['5折券概率'];
  if (out.总权重 != null || fiveProbability != null) {
    const hasFive = (out.奖励 || []).concat(out.固定奖励 || [])
      .some((x) => String(x.名称 || '').includes('5折券'));
    let fiveText;
    if (fiveProbability != null) {
      fiveText = formatPercentText(fiveProbability) + (hasFive ? '' : '（本盘未出现5折券）');
    } else {
      fiveText = '未知（存在未收录物品，本盘总权重未知）';
    }
    L.push('本盘总权重：' + (out.总权重 != null ? out.总权重 : '未知') + '；5折券概率：' + fiveText);
  }
  L.push('');

  L.push('【棋盘奖励】' + out.奖励.length + ' 条（命令 1050359）');
  for (const x of out.奖励) {
    L.push('  ' + String(x.序号).padEnd(3) + String(x.奖励ID == null ? '-' : x.奖励ID).padEnd(5) +
      String(x.物品ID).padEnd(10) + (x.名称 || '（待补）').padEnd(26) +
      ' ×' + x.数量 +
      '，' + probabilityTextOf(x) +
      '，图片 ' + (x.图片 ? '有' : '（缺）'));
    if (x.说明) L.push('      说明：' + x.说明);
  }
  if (out.固定奖励 && out.固定奖励.length) {
    L.push('');
    L.push('【固定奖励】' + out.固定奖励.length + ' 格（奖金池百分比点券，1050359 未列出）');
    for (const x of out.固定奖励) {
      L.push('  ' + x.名称 + ' ×' + x.数量 + '（' + x.格数 + ' 格）' +
        '，' + probabilityTextOf(x));
      if (x.说明) L.push('      说明：' + x.说明);
    }
  }
  L.push('');

  if (out.累计开抽奖励 && out.累计开抽奖励.length) {
    L.push('【累计开抽奖励】' + out.累计开抽奖励.length + ' 档');
    for (const p of out.累计开抽奖励) {
      const items = (p.奖励物品 || []).map((it) => (it.名称 || it.物品ID) + '×' + it.数量).join(' + ');
      L.push('  开抽 ' + (p.开抽次数 == null ? '?' : p.开抽次数) + ' 次：' + (p.名称 || items) +
        (p.名称 && items ? '（' + items + '）' : ''));
    }
    L.push('');
  }

  if (notes && notes.length) {
    L.push('需要人工核对：');
    for (const n of notes) L.push('  ' + n);
  }
  return L.join('\r\n');
}

async function runCarnivalLuckyExport(opts) {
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
  let snapshots = 0;
  let missingIcons = [];
  let resolvedCount = 0;
  let resolved = new Map();
  let buildDirs = [];

  try {
    netlog = (opts && opts.netlog) || await waitForNetlog(userData, opts && opts.mainPid);
    jsonl = (opts && opts.jsonl) || shop.findSessionJsonl(userData, netlog);
    const stream = extractGameStream(netlog, [CMD_LUCKY, ACTIVITY_CMD]);
    stats = stream.stats || null;

    const activity = carnival.findActivity(stream.rx);
    const parsed = parseLuckyDraw(stream.rx);
    if (!parsed) {
      throw new Error('抓包里没有幸运抽奖棋盘数据（1050359 未出现）。' +
        '请确认已打开「超级嘉年华 → 幸运抽奖」，再重新抓一次。');
    }
    responseCount = stream.rx ? 1 : 0;
    snapshots = parsed.snapshots || 1;
    const allItems = parsed.rewards.map((x) => x.itemId);
    for (const p of (parsed.progress || [])) {
      for (const it of p.items) allItems.push(it.itemId);
    }
    const itemIds = [...new Set(allItems.map((x) => String(x)))];
    const idSet = new Set(itemIds);

    buildDirs = await shop.resolveBuildDirs(jsonl);
    if (!buildDirs.length) {
      buildDirs = shop.resolveFallbackBuildDirs(userData);
      if (buildDirs.length) {
        notes.push('未找到 http jsonl，已改用本地缓存资源目录：' + buildDirs[0]);
      }
    }
    const dirHints = await shop.resolveDirHints(jsonl);
    const cfg = await carnival.loadMeta(userData, buildDirs, dirHints, itemIds, cfgLog);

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
    const localIcons = await shop.loadLocalItemIcons(userData, iconIds);
    for (const [id, info] of localIcons) {
      if (!iconMap.found.has(id) || !iconMap.found.get(id).buf) iconMap.found.set(id, info);
    }
    const icons = new Map();
    for (const [id, info] of iconMap.found) if (info.buf) icons.set(String(id), info);
    resolved = new Map();
    for (const id of itemIds) {
      const src = cfg.meta.get(id).src;
      const info = (src ? icons.get(String(src)) : null) || icons.get(id);
      if (info) resolved.set(id, info);
    }
    // 折扣券和奖金池百分比图标由客户端 SWF 内置，网络抓包拿不到；用内置提取的图标补齐
    for (const [id, file] of Object.entries(BUILTIN_ITEM_ICONS)) {
      if (!resolved.has(id)) {
        const info = loadBuiltinIcon(file);
        if (info) resolved.set(id, info);
      }
    }
    for (const pct of POOL_FIXED) {
      const info = loadBuiltinIcon(BUILTIN_FIXED_ICONS[pct]);
      if (info) resolved.set('bonus_' + pct, info);
    }
    missingIcons = parsed.rewards
      .map((x) => String(x.itemId))
      .filter((id) => !resolved.has(id));
    resolvedCount = resolved.size;

    const nowSec = (activity && activity.now) || Math.floor(Date.now() / 1000);
    const learned = loadLearnedFile(userData);
    let learnedDirty = false;
    out = buildLuckyOutput({
      activity, parsed, meta: cfg.meta, resolved, nowSec,
      learned: learned.items,
      onLearned: (newItems) => {
        Object.assign(learned.items, newItems);
        learnedDirty = true;
      },
      onNote: (msg) => {
        if (notes.indexOf(msg) < 0) notes.push(msg);
      }
    });
    if (learnedDirty) {
      try {
        saveLearnedFile(learned.path, learned.items);
      } catch (e) { /* ignore */ }
    }

    if (missingIcons.length) {
      notes.push('部分奖励没有图标：' + [...new Set(missingIcons)].join(', '));
    }
  } catch (e) {
    error = (e && e.message) || String(e);
  }

  let dir = (opts && opts.outDir) || path.join(app.getPath('desktop'), '火影幸运抽奖', '幸运抽奖_' + timestamp());
  let dirNote = '';
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    dir = path.join(userData, '火影幸运抽奖', '幸运抽奖_' + timestamp());
    fs.mkdirSync(dir, { recursive: true });
    dirNote = '桌面不可写，已改为输出到：' + dir;
  }

  const files = { json: '', txt: '', diag: '', images: 0 };
  const allOut = out ? out.奖励 : [];
  const noName = allOut.filter((x) => !x.名称).map((x) => String(x.物品ID));

  if (out) {
    try {
      fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
      for (const [id, info] of resolved) {
        try {
          fs.writeFileSync(path.join(dir, 'images', id + '.' + info.ext), info.buf);
          files.images++;
        } catch (e) { /* 单张失败不影响其它 */ }
      }
    } catch (e) { /* ignore */ }

    files.json = path.join(dir, '幸运抽奖.json');
    fs.writeFileSync(files.json, JSON.stringify(out, null, 2), 'utf8');
    files.txt = path.join(dir, '幸运抽奖.txt');
    fs.writeFileSync(files.txt, buildLuckyText(out, notes), 'utf8');
  }

  const needDiag = !!error || !out || missingIcons.length || noName.length ||
    notes.length || cfgLog.some((x) => /未取到|失败|缺失/.test(x));
  if (needDiag) {
    const L = [];
    L.push('超级嘉年华·幸运抽奖导出诊断');
    L.push('时间：' + new Date().toLocaleString());
    L.push('netlog：' + (netlog || '（未找到）'));
    L.push('http jsonl：' + (jsonl || '（未找到）'));
    L.push('活动：' + (out ? out.活动.活动名称 + '（' + out.活动.活动ID + '）' : '（未解析）'));
    L.push('1050359 响应快照：' + snapshots + ' 条（取最后一条）');
    L.push('棋盘奖励：' + allOut.length + ' 条');
    L.push('图片：' + resolvedCount + '/' + (out ? new Set(allOut.map((x) => String(x.物品ID))).size : 0));
    if (out) {
      L.push('刷新周期：' + out.刷新.刷新周期秒 + ' 秒');
      L.push('本盘总权重：' + (out.总权重 != null ? out.总权重 : '未知'));
      L.push('5折券概率：' + (out['5折券概率'] != null ? out['5折券概率'] + '%' : '未知'));
      L.push('原始字段：' + JSON.stringify(out.刷新.原始字段));
    }
    if (buildDirs && buildDirs.length) L.push('候选资源目录：' + buildDirs.join(', '));
    if (cfgLog.length) L.push('配置表：' + cfgLog.join('；'));
    if (notes.length) L.push('备注：' + notes.join('；'));
    if (noName.length) L.push('没有名称的物品 ID：' + noName.join(', '));
    if (missingIcons.length) L.push('缺失图片的物品 ID：' + [...new Set(missingIcons)].join(', '));
    if (error) L.push('错误：' + error);
    if (dirNote) L.push(dirNote);
    if (stats && stats.length) {
      L.push('');
      L.push('socket 统计（按 1050359 命中、帧数排序）：');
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
  runCarnivalLuckyExport,
  parseLuckyDraw,
  parseReward,
  parseProgress,
  buildLuckyOutput,
  buildLuckyText,
  ACTIVITY_ID,
  ACTIVITY_NAME,
  CMD_LUCKY,
  BOARD_CELLS,
  SPECIAL_NAMES,
  POOL_FIXED,
  TIER_WEIGHTS,
  PUBLIC_TIERS,
  LEARNED_SEED,
  LEARNED_FILE_NAME,
  resolveProbabilityInfo,
  fixedProbabilityInfo,
  annotateBoardProbabilities,
  loadLearnedFile,
  fragmentNameFromDesc
};
