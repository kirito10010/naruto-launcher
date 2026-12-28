// 超级嘉年华抓包解析 / 输出格式测试（不依赖抓包样本）
const assert = require('assert');
const carnival = require('../src/export/carnival-export');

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

function itemBuf(slot, itemId, count, limit, bought, price, currency, start, end) {
  const goods = Buffer.concat([num(1, itemId), num(2, count)]);
  return Buffer.concat([
    num(1, slot), bytes(2, goods), num(3, limit * 2), num(4, bought),
    num(7, price * 2), num(9, currency), num(11, start), num(12, end)
  ]);
}

function shopResp(cmd, items, start, end) {
  const container = Buffer.concat(items.map((it) => bytes(2, it)));
  const payload = Buffer.concat([
    bytes(1, Buffer.concat([num(1, 0), bytes(2, Buffer.from('success'))])),
    bytes(2, Buffer.concat([num(1, start), num(2, end)])),
    bytes(3, container),
    num(4, 0)
  ]);
  return frame(cmd, payload);
}

// 活动 199458
const ACTIVITY = 1797454800;
const ACT_END = 1798646399;
const ITEM_END = 1798059599;
const actPayload = bytes(2, Buffer.concat([
  num(1, 800261), bytes(2, Buffer.from('超级嘉年华')), num(3, ACTIVITY), num(4, ACT_END), num(5, 1)
]));
const rx = Buffer.concat([
  frame(199458, actPayload),
  shopResp(1050357, [
    itemBuf(2, 10190256, 1, 2, 0, 2125, 1, ACTIVITY, ITEM_END),
    itemBuf(4, 20400420, 1, 180, 0, 250, 1, ACTIVITY, ITEM_END)
  ], ACTIVITY, ACT_END),
  shopResp(1050358, [
    itemBuf(208, 10190903, 40, 80, 0, 390, 1, ACTIVITY, ITEM_END),
    itemBuf(200, 20400311, 1, 100, 0, 163, 1, ACTIVITY, ITEM_END)
  ], ACTIVITY, ACT_END)
]);

const activity = carnival.findActivity(rx);
assert(activity && activity.id === 800261 && activity.name === '超级嘉年华', 'activity parsed');

const parsed = carnival.parseCarnivalShop(rx);
assert(parsed && parsed.jingxuan.items.length === 2 && parsed.super.items.length === 2, 'both shops parsed');
assert.deepStrictEqual(parsed.super.items.map((x) => x.slot), [200, 208], 'items sorted by slot');
assert.strictEqual(parsed.super.items[1].count, 40, 'quantity preserved');

const ninjaOf = new Map([['20400420', {
  忍者ID: 11000420,
  来源: '悬停头像',
  头像ID: 11000420,
  技能列表: [{
    技能ID: 7001, 槽位: '奥义', 名称: '测试奥义', 图标ID: 9001,
    冷却: 1, 进场冷却: 0, 查克拉: 20,
    说明: '造成伤害', 说明标记: '造成【倒地】', 高亮: ['倒地'],
    图标: 'images/技能_9001.png'
  }]
}]]);
const out = carnival.buildCarnivalOutput({
  activity, parsed, names: {}, resolved: new Map(), meta: new Map(),
  nowSec: ACTIVITY + 3600, rewardMap: new Map(), common: new Map(), ninjaOf
});
assert.strictEqual(out.商店.length, 2);
assert.strictEqual(out.商店[0].名称, '精选集市');
assert.strictEqual(out.商店[1].名称, '超级专享');
const first = out.商店[0].商品[0];
assert.strictEqual(first.名称, '宝具精粹礼包');
assert.strictEqual(first.价格, '金币2125 或 点券2125');
assert.strictEqual(first.限购, 2);
assert.strictEqual(first.剩余, 2);
assert.strictEqual(first.结束, '2026-12-24 04:59:59');
assert.deepStrictEqual(first.价格选项.map((o) => o.货币), ['金币', '点券']);
const scrolls = out.商店[1].商品[1];
assert.strictEqual(scrolls.名称, '秘卷残页');
assert.strictEqual(scrolls.数量, 40);
assert.strictEqual(scrolls.价格, '金币390 或 点券390');

const txt = carnival.buildCarnivalText(out, []);
assert(txt.includes('【精选集市】2 件') && txt.includes('【超级专享】2 件'), 'text sections');
assert(txt.includes('宝具精粹礼包') && txt.includes('×40'), 'text item details');

assert.strictEqual(out.商店[0].商品[1].忍者.技能列表[0].名称, '测试奥义');
assert(txt.includes('测试奥义') && txt.includes('images/技能_9001.png') && txt.includes('造成【倒地】'), 'text skill details');
console.log('carnival-export-test passed');
