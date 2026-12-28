// 超级嘉年华·幸运抽奖抓包解析 / 输出格式测试（不依赖抓包样本）
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const lucky = require('../src/export/carnival-lucky-export');

// 内置图标资源随源码打包（折扣券 1/2/3、奖金池百分比 1/5/10/15/30）
for (const f of ['coupon_5.png', 'coupon_8.png', 'coupon_9.png',
  'bonus_1.png', 'bonus_5.png', 'bonus_10.png', 'bonus_15.png', 'bonus_30.png']) {
  assert(fs.existsSync(path.join(__dirname, '..', 'src', 'export', 'assets', 'carnival', f)), 'missing asset ' + f);
}

function varint(n) {
  const out = [];
  while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128); }
  out.push(n);
  return Buffer.from(out);
}
const num = (k, v) => Buffer.concat([varint((k << 3) | 0), varint(v)]);
const bytes = (k, b) => Buffer.concat([varint((k << 3) | 2), varint(b.length), b]);

function frame(cmd, payload) {
  const h = Buffer.alloc(36);
  h[0] = 0x09;
  h[1] = 0x01;
  h.writeUInt16BE(payload.length, 2);
  h.writeUInt32BE(cmd, 4);
  return Buffer.concat([h, payload]);
}

const item = (itemId, qty, flag) => Buffer.concat([num(1, itemId), num(2, qty), num(3, flag)]);
const reward = (prizeId, itemId, qty, name) => Buffer.concat([
  num(1, prizeId), bytes(3, item(itemId, qty, 0)), num(4, 1), bytes(5, Buffer.from(name))
]);
const progressEntry = (slot, idx, itemBufs, draws, name) => {
  const inner = Buffer.concat([
    num(1, idx), num(2, 0)
  ].concat(itemBufs.map((b) => bytes(3, b))).concat([
    num(4, draws), bytes(5, Buffer.from(name))
  ]));
  return Buffer.concat([num(1, slot), bytes(2, inner)]);
};

const START = 1797454800;
const END = 1798646399;
const boardRewards = [
  reward(27, 20400255, 1, '千手扉间[秽土转生]'),
  reward(2, 2, 1, '8折券'),
  reward(21, 10800038, 3, '烤肉'),
  reward(31, 20400254, 1, '秽土三代'),
  reward(7, 40704301, 1, '3级忍术勾玉'),
  reward(32, 20400339, 1, '阿斯玛[夏装]'),
  reward(13, 10840053, 5, '铃铛'),
  reward(5, 40702301, 1, '3级攻击勾玉'),
  reward(23, 10190519, 1, '羁绊手札任选包'),
  reward(24, 20400323, 1, '我爱罗[西装]'),
  reward(3, 3, 1, '9折券')
];
const board = Buffer.concat([
  num(1, 0)
].concat(boardRewards.map((b) => bytes(2, b))).concat([
  num(3, 0), num(4, 2), num(5, 0), num(6, 1200)
]));
const progress = Buffer.concat([
  num(1, 16), num(2, 0),
  bytes(3, progressEntry(20, 100, [item(10191405, 5, 0)], 10, '妙木山任选（内含10）')),
  bytes(3, progressEntry(400, 104, [item(1, 1, 0), item(10190261, 40, 0)], 200, '5折券+高级试验剂'))
]);
const payload = Buffer.concat([
  bytes(1, Buffer.concat([num(1, 0), bytes(2, Buffer.from('success'))])),
  bytes(2, Buffer.concat([num(1, START), num(2, END)])),
  bytes(3, board),
  num(4, 1428),
  bytes(5, progress),
  num(6, 0),
  num(7, 200)
]);
const rx = frame(1050359, payload);

const parsed = lucky.parseLuckyDraw(rx);
assert(parsed, '1050359 parsed');
assert.strictEqual(parsed.rewards.length, 11);
assert.strictEqual(parsed.rewards[0].prizeId, 27);
assert.strictEqual(parsed.rewards[0].itemId, 20400255);
assert.strictEqual(parsed.rewards[0].name, '千手扉间[秽土转生]');
assert.strictEqual(parsed.rewards[2].count, 3);
assert.strictEqual(parsed.refresh.intervalSec, 1200);
assert.strictEqual(parsed.refresh.raw.f4, 1428);
assert.strictEqual(parsed.progress.length, 2);
assert.strictEqual(parsed.progress[0].draws, 10);
assert.strictEqual(parsed.progress[1].items.length, 2);

const meta = new Map([
  ['20400255', { name: '', desc: '招募，升星千手扉间[秽土转生]所需材料。', src: '' }],
  ['20400254', { name: '', desc: '招募，升星猿飞日斩[秽土转生]所需材料。', src: '' }],
  ['10800038', { name: '烤肉', desc: '使用后获得经验。', src: '' }],
  ['10191405', { name: '妙木山任选包', desc: '', src: '' }],
  ['10190261', { name: '高级试验剂', desc: '', src: '' }]
]);
const out = lucky.buildLuckyOutput({
  activity: { id: 800261, name: '超级嘉年华', start: START, end: END, now: START + 3600 },
  parsed, meta, resolved: new Map(), nowSec: START + 3600
});
assert.strictEqual(out.活动.开始, '2026-12-17 05:00:00');
assert.strictEqual(out.刷新.刷新周期秒, 1200);
assert.strictEqual(out.刷新.刷新周期分钟, 20);
assert.strictEqual(out.奖励.length, 11);
assert.strictEqual(out.奖励[0].名称, '千手扉间[秽土转生]碎片');
assert.strictEqual(out.奖励[1].名称, '8折券');
assert.strictEqual(out.奖励[3].名称, '猿飞日斩[秽土转生]碎片');
assert.strictEqual(out.奖励[2].数量, 3);
assert.strictEqual(out.固定奖励.length, 5);
assert.deepStrictEqual(out.固定奖励.map((x) => x.百分比), [1, 5, 10, 15, 30]);
assert.strictEqual(out.固定奖励[0].名称, '奖金池点券（1%）');
assert.strictEqual(out.固定奖励[0].说明, '可获得当前奖金池的1%点券。');
assert.strictEqual(out.固定奖励[0].图片, 'images/bonus_1.png');
assert.strictEqual(out.固定奖励[4].名称, '奖金池点券（30%）');
assert.strictEqual(out.固定奖励[4].说明, '可获得当前奖金池的30%点券。');
assert.strictEqual(out.固定奖励[4].图片, 'images/bonus_30.png');
assert.strictEqual(out.累计开抽奖励[0].开抽次数, 10);
assert.strictEqual(out.累计开抽奖励[1].奖励物品[0].名称, '5折券');

// 已知物品带档位/权重；本盘合计 120，概率按归一化计算（2/120 等）
assert.strictEqual(out.奖励[0].档位, 'B');
assert.strictEqual(out.奖励[0].权重, 2);
assert.strictEqual(out.奖励[0].概率, 1.6667);
assert.strictEqual(out.奖励[1].档位, 'C');
assert.strictEqual(out.奖励[2].档位, 'G');
assert.strictEqual(out.奖励[2].权重, 30);
assert.strictEqual(out.奖励[3].档位, 'B');
assert.strictEqual(out.奖励[3].权重, 2);
assert.strictEqual(out.奖励[3].概率, 1.6667);
assert.strictEqual(out.固定奖励[0].档位, 'B');
assert.strictEqual(out.固定奖励[0].权重, 2);
assert.strictEqual(out.固定奖励[1].档位, 'A');
assert.strictEqual(out.总权重, 120);
assert.strictEqual(out['5折券概率'], 0);

// 已知物品按本盘权重合计归一化（本盘合计 120，概率按 权重/120 计算）
const todayRewards = [
  { 名称: '小南[神之天使]碎片', 物品ID: 20400248 },
  { 名称: '8折券', 物品ID: 2 },
  { 名称: '3级防御勾玉', 物品ID: 40703301 },
  { 名称: '猿飞日斩[秽土转生]碎片', 物品ID: 20400254 },
  { 名称: '漩涡玖辛奈[血红辣椒]碎片', 物品ID: 20400244 },
  { 名称: '阿斯玛[夏装]碎片', 物品ID: 20400339 },
  { 名称: '卡卡西[夏装]碎片', 物品ID: 20400336 },
  { 名称: '铃铛', 物品ID: 10840053 },
  { 名称: '妙木山任选包（内含5）', 物品ID: 10191406 },
  { 名称: '高级精炼符', 物品ID: 12300010 },
  { 名称: '我爱罗[西装]碎片', 物品ID: 20400323 }
];
const todayFixed = lucky.POOL_FIXED.map((pct) => ({
  名称: '奖金池点券（' + pct + '%）', 百分比: pct, 数量: 1, 格数: 1
}));
const todayResolved = lucky.annotateBoardProbabilities(todayRewards, todayFixed, {});
assert.strictEqual(todayResolved.totalWeight, 99);
assert.strictEqual(todayResolved.fiveDiscountProbability, 0);
assert.strictEqual(todayRewards[3].档位, 'B');
assert.strictEqual(todayRewards[3].权重, 2);
assert.strictEqual(todayRewards[3].概率, 2.0202);
assert.strictEqual(todayRewards[6].档位, 'C');
assert.strictEqual(todayRewards[6].概率, 3.0303);
assert.deepStrictEqual(todayResolved.newLearned, {});

// 公示表补充项：解印符 G30、卡卡西 C3、奇拉比 B2、宇智波斑 B2
assert.deepStrictEqual(lucky.resolveProbabilityInfo('解印符', 10840001, {}), { tier: 'G', weight: 30, source: 'public' });
assert.deepStrictEqual(lucky.resolveProbabilityInfo('卡卡西[夏装]碎片', 20400336, {}), { tier: 'C', weight: 3, source: 'public' });
assert.deepStrictEqual(lucky.resolveProbabilityInfo('奇拉比[八尾人柱力]碎片', 20400256, {}), { tier: 'B', weight: 2, source: 'public' });
assert.deepStrictEqual(lucky.resolveProbabilityInfo('宇智波斑[秽土转生·解]碎片', 20400329, {}), { tier: 'B', weight: 2, source: 'public' });

// 全新未知物品：本盘总权重不固定为 100，不自动猜测，档位/权重/概率留空且全部概率为 null
const unknownRewards = todayRewards.map((x) => Object.assign({}, x));
unknownRewards[3].名称 = '测试新忍者B碎片';
unknownRewards[3].物品ID = 29990002;
unknownRewards[6].名称 = '测试新忍者A碎片';
unknownRewards[6].物品ID = 29990001;
const unknownFixed = lucky.POOL_FIXED.map((pct) => ({
  名称: '奖金池点券（' + pct + '%）', 百分比: pct, 数量: 1, 格数: 1
}));
const unknownRes = lucky.annotateBoardProbabilities(unknownRewards, unknownFixed, {});
assert.strictEqual(unknownRes.totalWeight, null);
assert.strictEqual(unknownRewards[3].档位, '');
assert.strictEqual(unknownRewards[3].权重, null);
assert.strictEqual(unknownRewards[3].概率, null);
assert.strictEqual(unknownRewards[6].权重, null);
assert.strictEqual(unknownRewards[0].概率, null);
assert.deepStrictEqual(unknownRes.newLearned, {});
assert(unknownRes.notes.some((n) => n.includes('29990002') && n.includes('不自动猜测')));

// 5折券概率 = 5折券权重 / 本盘总权重
const fiveBoard = [
  { 名称: '5折券', 物品ID: 1 },
  { 名称: '漩涡玖辛奈[血红辣椒]碎片', 物品ID: 20400244 },
  { 名称: '宇智波鼬[和服]碎片', 物品ID: 20400245 },
  { 名称: '小南[神之天使]碎片', 物品ID: 20400248 },
  { 名称: '奇拉比[八尾人柱力]碎片', 物品ID: 20400256 }
];
const fiveFixed = lucky.POOL_FIXED.map((pct) => ({
  名称: '奖金池点券（' + pct + '%）', 百分比: pct, 数量: 1, 格数: 1
}));
const fiveRes = lucky.annotateBoardProbabilities(fiveBoard, fiveFixed, {});
assert.strictEqual(fiveRes.totalWeight, 13);
assert.strictEqual(fiveRes.fiveDiscountProbability, 15.3846);
assert.strictEqual(fiveBoard[0].概率, 15.3846);
assert.strictEqual(fiveBoard[4].档位, 'B');

// 理论最优棋盘：5折券 + 3 个 A 档随机碎片 + 其余 7 个 B 档随机奖励，总权重 25，单抽 5折券概率 8%
const bestBoard = [
  { 名称: '5折券', 物品ID: 1 },
  { 名称: '漩涡玖辛奈[血红辣椒]碎片', 物品ID: 20400244 },
  { 名称: '宇智波鼬[和服]碎片', 物品ID: 20400245 },
  { 名称: '小南[神之天使]碎片', 物品ID: 20400248 },
  { 名称: '猿飞日斩[秽土转生]碎片', 物品ID: 20400254 },
  { 名称: '千手扉间[秽土转生]碎片', 物品ID: 20400255 },
  { 名称: '奇拉比[八尾人柱力]碎片', 物品ID: 20400256 },
  { 名称: '宇智波斑[秽土转生·解]碎片', 物品ID: 20400329 },
  { 名称: '佐助[浪人]碎片', 物品ID: 20400317 },
  { 名称: '我爱罗[西装]碎片', 物品ID: 20400323 },
  { 名称: '波风水门碎片', 物品ID: 20400214 }
];
const bestRes = lucky.annotateBoardProbabilities(bestBoard, fiveFixed, {});
assert.strictEqual(bestRes.totalWeight, 25);
assert.strictEqual(bestRes.fiveDiscountProbability, 8);

// 本地 learned 记录可覆盖预记录
const learned = { '20400336': { name: '卡卡西[夏装]碎片', tier: 'C', weight: 3 } };
const learnedRes = lucky.resolveProbabilityInfo('卡卡西[夏装]碎片', 20400336, learned);
assert.strictEqual(learnedRes.tier, 'C');
assert.strictEqual(learnedRes.weight, 3);
assert.strictEqual(lucky.fragmentNameFromDesc(20400248, '招募，升星小南[神之天使]所需材料。'), '小南[神之天使]碎片');

// 公示未收录：档位留空、权重/概率为 null，5折券概率仍为 0
const blankRewards = [
  { 名称: '完全不认识的新奖励', 物品ID: 29990009 },
  { 名称: '铃铛', 物品ID: 10840053 },
  { 名称: '5折券', 物品ID: 1 }
];
const blankFixed = lucky.POOL_FIXED.map((pct) => ({
  名称: '奖金池点券（' + pct + '%）', 百分比: pct, 数量: 1, 格数: 1
}));
const blankRes = lucky.annotateBoardProbabilities(blankRewards, blankFixed, {});
assert.strictEqual(blankRewards[0].档位, '');
assert.strictEqual(blankRewards[0].权重, null);
assert.strictEqual(blankRewards[0].概率, null);
assert.strictEqual(blankRes.totalWeight, null);
assert.strictEqual(blankRes.fiveDiscountProbability, null);
assert(blankRes.notes.some((n) => n.includes('不自动猜测')));

const txt = lucky.buildLuckyText(out, []);
assert(txt.includes('刷新周期：1200 秒（20 分钟）'));
assert(txt.includes('千手扉间[秽土转生]碎片'));
assert(txt.includes('【固定奖励】5 格'));
assert(txt.includes('奖金池点券（1%） ×1'));
assert(txt.includes('可获得当前奖金池的30%点券。'));
assert(txt.includes('B档2%，本盘1.67%'));
assert(txt.includes('开抽 200 次：5折券+高级试验剂（5折券×1 + 高级试验剂×40）'));

console.log('carnival-lucky-export-test passed');
