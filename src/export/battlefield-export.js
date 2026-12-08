// battlefield-export.js —— 「战场的召唤」兑换商店抓包导出（独立模块）
//
// 协议（2026-11-20 样本）：
//   1050097 响应：f2 是嵌套对象
//     f2.f1 / f2.f2 = 两个数值（含义未确认，原样保留）
//     f2.f3         = 活动结束时间
//     f2.f8 × 9     = 波风之力阵营商品
//     f2.f9 × 9     = 宇智波之力阵营商品
//   商品对象：f1=价格（活动材料数量），f2={f1:物品ID,f2:数量,f3:槽位}，f3=限购，f4=已购
//
// 兑换货币是活动贡献材料「波风之力 / 宇智波之力」，没有物品 ID 与名称；
// 导出按阵营命名，不写成元宝/点券。
const fs = require('fs');
const path = require('path');
const shop = require('./shop-export');
const { buildSkillBlocksWithId, collectSkillIcons } = require('./caiqi-export');
const { extractGameStream, waitForNetlog, frames, pb } = require('./export');

const CMD = 1050097;
const ACTIVITY_CMD = 199458;
const ACTIVITY_ID = 800106;
const ACTIVITY_NAME = '战场的召唤';

const FACTIONS = [
  { field: 8, name: '波风之力', hero: '波风水门' },
  { field: 9, name: '宇智波之力', hero: '带土[假面男]' }
];

// 本活动两个忍者碎片的固定对应（悬停头像 ID）；找不到时再按悬停顺序兜底。
const NINJA_SEED = {
  20400214: 11004411,   // 波风水门
  20400210: 11010401    // 带土[假面男]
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

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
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
        serverNow: isNum(g(f, 12)) ? g(f, 12) : null
      };
    }
  }
  return null;
}

function parseItem(buf) {
  const it = safePb(buf);
  if (!it) return null;
  const goods = safePb(g(it, 2));
  if (!goods) return null;
  const itemId = g(goods, 1);
  if (!isNum(itemId)) return null;
  return {
    price: isNum(g(it, 1)) ? g(it, 1) : null,
    itemId,
    count: isNum(g(goods, 2)) ? g(goods, 2) : 1,
    slot: isNum(g(goods, 3)) ? g(goods, 3) : null,
    limit: isNum(g(it, 3)) ? g(it, 3) : null,
    bought: isNum(g(it, 4)) ? g(it, 4) : 0
  };
}

// 同一条 1050097 可能多次返回；按 阵营+槽位 合并，后到覆盖先到。
function parseBattlefieldShop(rx) {
  const rows = [];
  for (const [cmd, payload] of frames(rx)) {
    if (cmd !== CMD) continue;
    const d = shop.decodeFrame(payload);
    if (!d || !d.fields) continue;
    const sub = safePb(g(d.fields, 2));
    if (!sub) continue;
    rows.push({
      raw1: isNum(g(sub, 1)) ? g(sub, 1) : null,
      raw2: isNum(g(sub, 2)) ? g(sub, 2) : null,
      end: isNum(g(sub, 3)) ? g(sub, 3) : null,
      groups: FACTIONS.map((fac) => ({
        field: fac.field,
        name: fac.name,
        hero: fac.hero,
        items: ga(sub, fac.field).map(parseItem).filter(Boolean)
      }))
    });
  }
  if (!rows.length) return null;

  const merged = new Map();
  for (const row of rows) {
    for (const grp of row.groups) {
      for (const it of grp.items) {
        const key = grp.field + ':' + (isNum(it.slot) ? it.slot : it.itemId);
        merged.set(key, { group: grp, item: it });
      }
    }
  }
  const groups = FACTIONS.map((fac) => {
    const items = [];
    for (const v of merged.values()) if (v.group.field === fac.field) items.push(v.item);
    items.sort((a, b) => (a.slot || 0) - (b.slot || 0));
    return { field: fac.field, name: fac.name, hero: fac.hero, items };
  });
  const last = rows[rows.length - 1];
  return { raw1: last.raw1, raw2: last.raw2, end: last.end, groups };
}

async function loadMeta(userData, buildDirs, dirHints, itemIds, cfgLog) {
  let common = new Map();
  let archive = new Map();
  let fashion = new Map();
  let propItems = new Map();
  let rewardMap = new Map();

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

  const meta = new Map();
  for (const id of itemIds) {
    const c = common.get(id);
    const a = archive.get(id);
    const f = fashion.get(id);
    const p = propItems.get(id);
    let desc = c && c.desc
      ? (c.extraDesc ? c.desc + ' ' + c.extraDesc : c.desc)
      : ((a && a.desc) || (f && f.desc) || (p && p.desc) || '');
    if (!desc && p) desc = p.desc || '';
    meta.set(id, {
      name: (c && c.name) || (f && f.name) || (a && a.name) || (p && p.name) || '',
      archiveName: (a && a.name) || '',
      src: (c && c.src) || '',
      desc: desc || '',
      rewardId: (c && c.rewardId) || ''
    });
  }
  return { common, rewardMap, meta };
}

function buildBattlefieldOutput(ctx) {
  const { activity, parsed, names, resolved, meta, nowSec, rewardMap, common, ninjaOf } = ctx;
  const end = (activity && activity.end) || parsed.end;
  const groups = parsed.groups.map((grp) => ({
    名称: grp.name,
    代表忍者: grp.hero,
    商品: grp.items.map((it) => {
      const key = String(it.itemId);
      const m = meta.get(key) || {};
      const name = shop.displayName(it.itemId, m.name || names[key] || m.archiveName || '');
      const iconId = m.src ? Number(m.src) : it.itemId;
      const icon = resolved.get(key);
      const node = {
        阵营: grp.name,
        槽位: it.slot,
        物品ID: it.itemId,
        名称: name,
        数量: it.count,
        说明: m.desc || '',
        图标ID: iconId,
        图片: icon ? 'images/' + it.itemId + '.' + icon.ext : '',
        价格: it.price,
        价格文本: it.price == null ? '' : (it.price + ' ' + grp.name),
        货币: grp.name,
        限购: it.limit,
        已购: it.bought,
        剩余: isNum(it.limit) ? Math.max(0, it.limit - (it.bought || 0)) : null
      };
      const drops = shop.buildDrops(m.rewardId, rewardMap, common);
      if (drops) node.掉落 = drops;
      const nj = ninjaOf && ninjaOf.get(key);
      if (nj) node.忍者 = nj;
      return node;
    })
  }));

  return {
    抓取时间: shop.fmtTimeW(nowSec),
    活动: {
      活动ID: ACTIVITY_ID,
      活动名称: (activity && activity.name) || ACTIVITY_NAME,
      结束: shop.fmtTime(end),
      结束星期: shop.weekdayOf(end)
    },
    货币说明: '波风之力 / 宇智波之力为活动贡献材料（每天提交贡献获得），不是元宝或点券；材料没有物品 ID 与名称。',
    原始字段: {
      f1: parsed.raw1,
      f2: parsed.raw2,
      备注: 'f2.f1 / f2.f2 含义未确认，原样保留'
    },
    阵营: groups
  };
}

function buildBattlefieldText(out, notes) {
  const L = [];
  L.push('火影忍者Online · 战场的召唤');
  L.push('抓取时间：' + (out.抓取时间 || '（未知）'));
  L.push('');
  L.push('活动时间：' + (out.活动.结束 ? '截至 ' + out.活动.结束 + '（' + out.活动.结束星期 + '）' : '（未取到）'));
  L.push('兑换货币：波风之力 / 宇智波之力（活动贡献材料，不是元宝/点券）');
  L.push('（【】= 游戏内高亮词；技能图标见 images/技能_<图标ID>.png）');
  L.push('');

  for (const grp of out.阵营) {
    L.push('【' + grp.名称 + '】' + grp.商品.length + ' 件（代表忍者：' + grp.代表忍者 + '）');
    for (const x of grp.商品) {
      L.push('  ' + String(x.槽位).padEnd(6) + String(x.物品ID).padEnd(10) + (x.名称 || '（待补）').padEnd(28) +
        ' ×' + x.数量 +
        '  价格 ' + (x.价格文本 || '?') +
        (x.限购 != null ? '，限购 ' + x.剩余 + '/' + x.限购 : '') +
        '，图片 ' + (x.图片 ? '有' : '（缺）'));
      if (x.说明) L.push('      说明：' + x.说明);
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

  const total = out.阵营.reduce((n, g) => n + g.商品.length, 0);
  const img = out.阵营.reduce((n, g) => n + g.商品.filter((x) => x.图片).length, 0);
  L.push('共 ' + total + ' 件；图片 ' + img + '/' + total);
  if (notes && notes.length) {
    L.push('');
    L.push('需要人工核对：');
    for (const n of notes) L.push('  ' + n);
  }
  return L.join('\r\n');
}

async function runBattlefieldExport(opts) {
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
  let skillIcons = new Map();
  let skillIconTotal = 0;

  try {
    netlog = (opts && opts.netlog) || await waitForNetlog(userData, opts && opts.mainPid);
    jsonl = (opts && opts.jsonl) || shop.findSessionJsonl(userData, netlog);
    const stream = extractGameStream(netlog, [CMD, ACTIVITY_CMD]);
    stats = stream.stats || null;

    const activity = findActivity(stream.rx);
    const parsed = parseBattlefieldShop(stream.rx);
    if (!parsed) {
      throw new Error('抓包里没有战场的召唤兑换商店数据（1050097 未出现）。请确认已打开「战场的召唤 → 兑换商店」。');
    }
    responseCount = stream.rx ? 1 : 0;
    const groupsWithItems = parsed.groups.filter((g) => g.items.length);
    if (!groupsWithItems.length) throw new Error('1050097 响应里没有商品（f8/f9 均为空）。');
    const allItems = [];
    for (const g of parsed.groups) for (const it of g.items) allItems.push(it);
    const itemIds = allItems.map((x) => String(x.itemId));
    const idSet = new Set(itemIds);
    const names = shop.loadNames(userData);

    buildDirs = await shop.resolveBuildDirs(jsonl);
    const dirHints = await shop.resolveDirHints(jsonl);
    const cfg = await loadMeta(userData, buildDirs, dirHints, itemIds, cfgLog);

    // ---------- 忍者技能 / 技能图标 ----------
    const ninjaOf = new Map();
    const fragIds = itemIds.filter((id) => id.indexOf('204') === 0);
    if (fragIds.length) {
      const nsGot = await shop.loadNinjaSkills(userData, buildDirs, dirHints);
      const stGot = await shop.loadSkillStates(userData, buildDirs, dirHints);
      const skGot = await shop.loadSkills(userData, buildDirs, stGot.words, dirHints);
      cfgLog.push('忍者技能=' + (nsGot.map.size ? nsGot.map.size + '条/' + nsGot.from : '未取到'));
      cfgLog.push('技能表=' + (skGot.map.size ? skGot.map.size + '条/' + skGot.from : '未取到'));

      for (const id of fragIds) {
        const ninjaId = NINJA_SEED[Number(id)];
        if (!ninjaId) continue;
        const blocks = buildSkillBlocksWithId(nsGot.map.get(String(ninjaId)), skGot.map);
        if (!blocks) continue;
        for (const s of blocks) {
          const def = skGot.map.get(String(s.技能ID));
          s.图标ID = def && def.iconId ? def.iconId : s.技能ID;
        }
        ninjaOf.set(id, { 忍者ID: Number(ninjaId), 来源: '固定映射', 技能列表: blocks });
      }

      const skillIds = new Set();
      for (const info of ninjaOf.values()) {
        for (const s of (info.技能列表 || [])) if (s.图标ID) skillIds.add(String(s.图标ID));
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
    // 图标以物品表 <src> 为准（客户端加载的是 src.png）；物品自身 ID 只作 src 缺失/取不到时的兜底。
    for (const id of itemIds) {
      const src = cfg.meta.get(id).src;
      const info = (src ? icons.get(String(src)) : null) || icons.get(id);
      if (info) resolved.set(id, info);
    }
    missingIcons = itemIds.filter((id) => !resolved.has(id));
    resolvedCount = resolved.size;

    const nowSec = (activity && activity.serverNow) || Math.floor(Date.now() / 1000);
    out = buildBattlefieldOutput({
      activity, parsed, names, resolved, meta: cfg.meta, nowSec,
      rewardMap: cfg.rewardMap, common: cfg.common, ninjaOf
    });

    // 名称缓存
    let namesDirty = false;
    for (const x of allItems) {
      const k = String(x.itemId);
      const nm = shop.displayName(k, cfg.meta.get(k).name || cfg.meta.get(k).archiveName || '');
      if (!(k in names)) { names[k] = nm; namesDirty = true; }
      else if (!names[k] && nm) { names[k] = nm; namesDirty = true; }
    }
    if (namesDirty) shop.saveNames(userData, names);
  } catch (e) {
    error = (e && e.message) || String(e);
  }

  let dir = (opts && opts.outDir) || path.join(app.getPath('desktop'), '火影战场的召唤', '战场的召唤_' + timestamp());
  let dirNote = '';
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    dir = path.join(userData, '火影战场的召唤', '战场的召唤_' + timestamp());
    fs.mkdirSync(dir, { recursive: true });
    dirNote = '桌面不可写，已改为输出到：' + dir;
  }

  const files = { json: '', txt: '', diag: '', images: 0 };
  const noName = out ? out.阵营.flatMap((g) => g.商品.filter((x) => !x.名称).map((x) => String(x.物品ID))) : [];
  const noDesc = out ? out.阵营.flatMap((g) => g.商品.filter((x) => !x.说明).map((x) => String(x.物品ID))) : [];
  const noIcon = out ? out.阵营.flatMap((g) => g.商品.filter((x) => !x.图片).map((x) => String(x.物品ID))) : [];

  if (out) {
    try {
      fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
      for (const [id, info] of resolved) {
        try {
          fs.writeFileSync(path.join(dir, 'images', id + '.' + info.ext), info.buf);
          files.images++;
        } catch (e) { /* 单张失败不影响其它 */ }
      }
      for (const [id, info] of skillIcons) {
        try {
          fs.writeFileSync(path.join(dir, 'images', '技能_' + id + '.' + info.ext), info.buf);
        } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }

    files.json = path.join(dir, '战场的召唤.json');
    fs.writeFileSync(files.json, JSON.stringify(out, null, 2), 'utf8');
    files.txt = path.join(dir, '战场的召唤.txt');
    fs.writeFileSync(files.txt, buildBattlefieldText(out, notes), 'utf8');
  }

  const needDiag = !!error || !out || missingIcons.length || noName.length || noDesc.length ||
    notes.length || skillIcons.size < skillIconTotal || cfgLog.some((x) => /未取到|失败|缺失/.test(x));
  if (needDiag) {
    const L = [];
    L.push('战场的召唤导出诊断');
    L.push('时间：' + new Date().toLocaleString());
    L.push('netlog：' + (netlog || '（未找到）'));
    L.push('http jsonl：' + (jsonl || '（未找到）'));
    L.push('活动：' + (out ? out.活动.活动名称 + '（' + out.活动.活动ID + '）' : '（未解析）'));
    L.push('1050097 响应：' + responseCount + ' 条');
    L.push('商品数：' + (out ? out.阵营.reduce((n, g) => n + g.商品.length, 0) : 0));
    L.push('图片：' + resolvedCount + '/' + (out ? out.阵营.reduce((n, g) => n + g.商品.length, 0) : 0));
    L.push('技能图标：' + skillIcons.size + '/' + skillIconTotal);
    if (out) {
      L.push('阵营：' + out.阵营.map((g) => g.名称 + ' ' + g.商品.length).join(' / '));
      L.push('原始字段：f1=' + out.原始字段.f1 + ' f2=' + out.原始字段.f2 + '（含义未确认）');
    }
    if (buildDirs && buildDirs.length) L.push('候选资源目录：' + buildDirs.join(', '));
    if (cfgLog.length) L.push('配置表：' + cfgLog.join('；'));
    if (notes.length) L.push('备注：' + notes.join('；'));
    if (noName.length) L.push('没有名称的物品 ID：' + noName.join(', '));
    if (noDesc.length) L.push('没有说明的物品 ID：' + noDesc.join(', '));
    if (missingIcons.length) L.push('缺失图片的物品 ID：' + missingIcons.join(', '));
    if (error) L.push('错误：' + error);
    if (dirNote) L.push(dirNote);
    if (stats && stats.length) {
      L.push('');
      L.push('socket 统计（按 1050097 命中、帧数排序）：');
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
    count: out ? out.阵营.reduce((n, g) => n + g.商品.length, 0) : 0,
    images: files.images,
    error
  };
}

module.exports = {
  runBattlefieldExport,
  findActivity,
  parseBattlefieldShop,
  buildBattlefieldOutput,
  buildBattlefieldText,
  ACTIVITY_ID,
  ACTIVITY_NAME
};
