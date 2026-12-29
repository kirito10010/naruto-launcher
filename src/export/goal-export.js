// goal-export.js —— 「目标测算」导出：从 net-log 只采集数据，不做任何预测
//
// 采集字段：区服、账号、角色名、等级、注册时间、抓取时间、战力、体力、封印之卷
// 取数来源（实测 cmd 号与字段路径，见 .comate/specs/goal-forecast/doc.md）：
//   196610 玩家信息响应：自己 uin / 区服 / 角色名 / 等级
//   655362 战力榜：找 uin == 自己 的那行，field 6 = 战力
//   196644 背包：itemId(field1) ↔ 数量(field2)
//   196608 玩家数据："自己"那条记录的 field5.field3 = 角色创建时间（注册时间）
'use strict';

const fs = require('fs');
const path = require('path');
const { extractGameStream, waitForNetlog, frames, dec, pb } = require('./export');

const CMD_BAG = 196644;
const CMD_RANK = 655362;
const CMD_PLAYER_INFO = 196610;
const CMD_MEMBER = 196608;

// 物品 id（CommonItemCFG 实测）：体力和封印之卷
const ITEM_STAMINA_50 = 10200009;   // 体力药水，恢复 50 点
const ITEM_STAMINA_10 = 10200010;   // 体力药水（小），恢复 10 点
const ITEM_SCROLL = 10800005;       // 封印之卷

const CST_OFFSET = 8 * 3600 * 1000;   // 固定按 UTC+8 换算，避开运行机器时区差异


const g = (f, n) => { for (const [fn, v] of f) if (fn === n) return v; return undefined; };
const ga = (f, n) => f.filter(([fn]) => fn === n).map(([, v]) => v);
const txt = (v) => (Buffer.isBuffer(v) ? v.toString('utf8') : v);
const safePb = (b) => { try { return Buffer.isBuffer(b) ? pb(b) : []; } catch (e) { return []; } };

// 有的帧是 TEA 加密的，有的是明文；两种都试一次
function plainOf(cmd, p) {
  const d = dec(cmd, p);
  if (d && d.length && safePb(d).length) return d;
  if (p && p.length && safePb(p).length) return p;
  return d || p;
}

// ---------- 时间格式（UTC+8，形如 2026-12-11 13:52:18，纯数值便于二次导入） ----------
function fmtMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n + CST_OFFSET);
  const p = (x) => String(x).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds());
}

const fmtSec = (sec) => fmtMs(Number(sec) * 1000);


// 目录名用的时间：2026-12-11_135218
function stampMs(ms) {
  const t = fmtMs(ms);
  return t ? t.slice(0, 10) + '_' + t.slice(11).replace(/:/g, '') : 'unknown';
}

// ---------- 各项取数 ----------
function parsePlayerInfo(payloads) {
  for (let i = payloads.length - 1; i >= 0; i--) {
    const top = safePb(plainOf(CMD_PLAYER_INFO, payloads[i]));
    if (!top.length) continue;
    const info = g(top, 2);
    if (!Buffer.isBuffer(info)) continue;
    const f = safePb(info);
    const id = safePb(g(f, 1));
    const uin = g(id, 1);
    const serId = g(id, 3);
    if (uin == null) continue;
    return {
      uin: String(uin),
      serId: serId == null ? '' : String(serId),
      roleName: txt(g(f, 3)) || '',
      level: Number(g(f, 10)) || 0,
      altId: Number(g(f, 4)) || 0
    };
  }
  return null;
}

function parsePower(payloads, uin) {
  let best = null;
  for (const p of payloads) {
    const top = safePb(plainOf(CMD_RANK, p));
    for (const row of ga(top, 2)) {
      const f = safePb(row);
      if (!f.length) continue;
      const id = safePb(g(f, 1));
      if (String(g(id, 1)) !== String(uin)) continue;
      const power = Number(g(f, 6));
      if (!Number.isFinite(power) || power <= 0) continue;
      best = {
        power: power,
        rank: Number(g(f, 2)) || 0,
        name: txt(g(f, 3)) || '',
        level: Number(g(f, 5)) || 0
      };
    }
  }
  return best;
}

function parseBag(payloads) {
  const map = new Map();
  let capacity = 0;
  for (const p of payloads) {
    const top = safePb(plainOf(CMD_BAG, p));
    if (!top.length) continue;
    const bag = g(top, 2);
    if (!Buffer.isBuffer(bag)) continue;
    const f = safePb(bag);
    const cap = Number(g(f, 1));
    if (cap) capacity = cap;
    const local = new Map();
    for (const row of ga(f, 2)) {
      // item 有两种嵌套：{1:id,2:count} 或 {1:{1:id,2:count}}，两种都兼容
      const wrap = safePb(row);
      const inner = safePb(g(wrap, 1));
      const src = inner.length ? inner : wrap;
      const id = Number(g(src, 1));
      const count = Number(g(src, 2));
      if (!id || !Number.isFinite(count)) continue;
      local.set(id, count);
    }
    if (local.size) { map.clear(); for (const [k, v] of local) map.set(k, v); }
  }
  return { items: map, capacity: capacity };
}

// 注册时间依据：196608（玩家数据）"自己"那条记录的 field5.field3 = 角色创建时间。
// 实测结构：top.2 = 容器，容器.1 = 自己那条，自己.2 = altId（与 196610.4 相同），自己.5.3 = 创建时间戳。
function parseSelfCreateAt(payloads, selfAltId) {
  for (const p of payloads) {
    const top = safePb(plainOf(CMD_MEMBER, p));
    if (!top.length) continue;
    const holder = g(top, 2);
    if (!Buffer.isBuffer(holder)) continue;
    const h = safePb(holder);
    const selfBuf = g(h, 1);
    if (!Buffer.isBuffer(selfBuf)) continue;
    const self = safePb(selfBuf);
    const altId = Number(g(self, 2)) || 0;
    const t = safePb(g(self, 5));
    const ts = Number(g(t, 3));
    if (!Number.isFinite(ts) || ts < 1262304000 || ts > 2100000000) continue;   // 2010 ~ 2036
    if (selfAltId && altId && altId !== Number(selfAltId)) continue;             // 结构对不上就别用
    return ts;
  }
  return 0;
}

// 区服名的解码：netlog 里可能出现两种转义
//   URL：sServerName=1098%E5%8C%BA%20%E5%BD%B1%C2%B7...（标准 UTF-8）
//   Cookie：sServerName=1098%u533A%20%u5F71%B7...（JS 的 %uXXXX + Latin-1 字节）
function decodeServerName(raw) {
  let s = String(raw || '');
  try {
    s = s.replace(/%u([0-9a-fA-F]{4})/g, function (m, h) { return String.fromCharCode(parseInt(h, 16)); });
    try {
      s = decodeURIComponent(s);
    } catch (e) {
      s = s.replace(/%([0-9a-fA-F]{2})/g, function (m, h) { return String.fromCharCode(parseInt(h, 16)); });
    }
  } catch (e) { /* 原样 */ }
  return s.replace(/\+/g, ' ').replace(/\s+/g, ' ').trim();
}

// 从 netlog 里找区服名：这是**本次会话自己**的网络日志，天然不会串到别的区。
// 只在 sServerID 与抓包里的区服 ID 一致时采用。
function scanNetlogServerName(netlogPath, serId) {
  const want = String(serId || '').trim();
  try {
    if (!netlogPath || !fs.existsSync(netlogPath)) return '';
    const st = fs.statSync(netlogPath);
    if (!st.isFile() || st.size > 400 * 1024 * 1024) return '';
    const text = fs.readFileSync(netlogPath, 'latin1');   // 按字节读，避免二进制内容破坏
    const re = /sServerName=([^&"\\;\s]+)/g;
    let fallback = '';
    let m;
    while ((m = re.exec(text)) !== null) {
      const raw = m[1];
      const tail = text.slice(m.index, m.index + 400);
      const idm = /sServerID=(\d+)/.exec(tail);
      const id = idm ? idm[1] : '';
      if (want && id && id !== want) continue;             // 明确是别的区
      const name = decodeServerName(raw);
      if (!name) continue;
      if (want && id === want) return name;
      if (!fallback && (!want || name.indexOf(want + '区') === 0)) fallback = name;
      if (want && !id && name.indexOf(want + '区') === 0) return name;
    }
    return want && (!fallback || fallback.indexOf(want + '区') !== 0) ? '' : fallback;
  } catch (e) {
    return '';
  }
}

// 服务器名：先看 netlog（本次会话，最准），再退回同场次 http jsonl。
//
// 注意：网络日志和 http jsonl 是**整个启动器共享**的（所有窗口/标签都写在一起），
// 同一个 QQ 在多个区都有角色时，直接取「第一个 sServerName」会串到别的区
// （实测：登 1098，导出成了 1097 区）。
// 所以必须用 196610 玩家信息里的 serId 去配对，配不上就只写「<id>区」，宁可少一个名字也不串区。
function findServerName(userData, netlogPath, serId) {
  const want = String(serId || '').trim();
  const fromNetlog = scanNetlogServerName(netlogPath, want);
  if (fromNetlog) return fromNetlog;
  try {

    const dir = path.join(userData, 'captures');
    if (!fs.existsSync(dir)) return '';
    const netlogBase = path.basename(String(netlogPath || ''));
    const day = (/netlog-(\d{4}-\d{2}-\d{2})/.exec(netlogBase) || [])[1] || '';
    const files = fs.readdirSync(dir).filter((f) => /^http-.*\.jsonl$/.test(f))
      .map((f) => ({ f: f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    // 同一天的 jsonl 优先，其次按时间倒序
    const ordered = files.filter((x) => !day || x.f.indexOf(day) >= 0).concat(
      files.filter((x) => day && x.f.indexOf(day) < 0));

    let fallback = '';
    for (const it of ordered) {
      let text = '';
      try { text = fs.readFileSync(path.join(dir, it.f), 'utf8'); } catch (e) { continue; }
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.indexOf('sServerName=') < 0) continue;
        const idm = /sServerID=(\d+)/.exec(line);
        const nm = /sServerName=([^&"\\]+)/.exec(line);
        if (!nm) continue;
        let name = nm[1];
        try { name = decodeURIComponent(name); } catch (e) { /* 原样 */ }
        if (!name) continue;
        const id = idm ? idm[1] : '';
        if (want && id === want) return name;               // 区服 ID 对上了，直接采用
        if (want && id && id !== want) continue;             // 明确是别的区，跳过
        if (!fallback && (!want || name.indexOf(want + '区') === 0)) fallback = name;
      }
    }
    return fallback;
  } catch (e) { /* ignore */ }
  return '';
}


// ---------- 导出 ----------
async function runGoalExport(opts) {
  const { app, shell } = require('electron');
  const userData = app.getPath('userData');
  const diag = [];
  const step = (msg) => {
    try { fs.appendFileSync(path.join(userData, 'goal-export.log'), '[' + new Date().toISOString() + '] ' + msg + '\n'); } catch (e) { /* ignore */ }
  };
  let out = null;
  let error = '';

  step('开始导出（mainPid=' + ((opts && opts.mainPid) || 0) + '）');

  try {
    const netlog = (opts && opts.netlog) || await waitForNetlog(userData, opts && opts.mainPid);
    step('netlog=' + netlog);
    const stream = extractGameStream(netlog, [CMD_BAG, CMD_RANK, CMD_PLAYER_INFO, CMD_MEMBER]);
    const byCmd = new Map();
    for (const [cmd, payload] of frames(stream.rx)) {
      if (!byCmd.has(cmd)) byCmd.set(cmd, []);
      byCmd.get(cmd).push(payload);
    }
    diag.push('netlog：' + netlog);
    diag.push('socket：' + (stream.id || '?') + ' 帧数=' + frames(stream.rx).length +
      ' 命中=' + [CMD_BAG, CMD_RANK, CMD_PLAYER_INFO, CMD_MEMBER]
        .map((c) => c + ':' + (byCmd.get(c) || []).length).join(' '));
    step('帧统计 ' + diag[diag.length - 1]);

    const info = parsePlayerInfo(byCmd.get(CMD_PLAYER_INFO) || []);
    if (!info) throw new Error('抓包里没有玩家信息（196610），请进游戏后再退出');

    const powerInfo = parsePower(byCmd.get(CMD_RANK) || [], info.uin);
    const bag = parseBag(byCmd.get(CMD_BAG) || []);
    if (!powerInfo) diag.push('未取到战力榜（655362），战力 / 战力排名留空');
    if (!bag.items.size) diag.push('未取到背包（196644），体力与封印之卷留空；进游戏后打开一次背包再退出');

    const bagOk = bag.items.size > 0;
    const count = (id) => (bagOk ? (bag.items.get(id) || 0) : null);
    const stamina50 = count(ITEM_STAMINA_50);
    const stamina10 = count(ITEM_STAMINA_10);
    const scroll = count(ITEM_SCROLL);
    const staminaPoints = bagOk ? stamina50 * 50 + stamina10 * 10 : null;

    const createAt = parseSelfCreateAt(byCmd.get(CMD_MEMBER) || [], info.altId);
    if (!createAt) diag.push('没有找到角色创建时间（196608），注册时间留空');

    const serverName = findServerName(userData, netlog, info.serId);
    const capturedAt = Date.now();
    diag.push('区服：ID=' + (info.serId || '?') + ' 名称=' + (serverName || '（未匹配到，按 ID 显示）'));
    step('区服 ' + diag[diag.length - 1]);


    out = {
      抓取时间: fmtMs(capturedAt),
      区服: serverName || (info.serId ? info.serId + '区' : ''),
      账号: info.uin,
      角色名: info.roleName,
      等级: info.level,
      注册时间: createAt ? fmtSec(createAt) : '',
      战力: powerInfo ? powerInfo.power : null,
      战力排名: powerInfo ? powerInfo.rank : null,
      体力: {
        '体力药水（恢复50点）': stamina50,
        '体力药水（恢复10点）': stamina10,
        合计点数: staminaPoints
      },
      封印之卷: scroll
    };

    step('取数完成：' + out.区服 + ' / ' + out.账号 + ' / 注册 ' + out.注册时间 +
      ' / 战力 ' + out.战力 + ' / 药水50 ' + stamina50 + ' / 药水10 ' + stamina10 + ' / 封印 ' + scroll);
  } catch (e) {
    error = (e && e.message) || String(e);
    step('取数失败：' + error);
  }

  // 输出：桌面 火影目标测算/目标测算_<时间>/
  const stamp = stampMs(Date.now());
  let dir = '';
  try {
    dir = path.join(app.getPath('desktop'), '火影目标测算', '目标测算_' + stamp);
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    dir = path.join(userData, '火影目标测算', '目标测算_' + stamp);
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e2) { /* ignore */ }
    step('桌面不可写，改为输出到 ' + dir);
  }
  step('输出目录 ' + dir);

  let jsonPath = '';
  if (out) {
    jsonPath = path.join(dir, '目标测算.json');
    try { fs.writeFileSync(jsonPath, JSON.stringify(out, null, 2), 'utf8'); } catch (e) { error = error || e.message; }
  }
  if (error || !out || diag.some((x) => /未取到|没有找到/.test(x))) {
    const lines = ['目标测算导出诊断', '时间：' + fmtMs(Date.now())].concat(diag);
    if (error) lines.push('错误：' + error);
    try { fs.writeFileSync(path.join(dir, '导出诊断.txt'), lines.join('\r\n'), 'utf8'); } catch (e) { /* ignore */ }
  }
  step(jsonPath ? '已写出 ' + jsonPath : ('没有生成 JSON，错误：' + error));
  try { shell.showItemInFolder(jsonPath || dir); } catch (e) { /* ignore */ }
  return { dir: dir, json: jsonPath, error: error, data: out };
}

module.exports = { runGoalExport, fmtMs, fmtSec, findServerName, parsePlayerInfo };

