// goal-export-test.js —— 目标测算「区服」归属的回归测试
//
// 背景：网络日志 / http jsonl 是整个启动器共享的，同一个 QQ 在多个区都有角色时，
// 直接取第一个 sServerName 会串区（实测：登 1098，导出成 1097）。
// 现在必须用 196610 玩家信息里的区服 ID 去配对；配不上宁可只写「<id>区」也不串。
//
// 跑法：node tools\goal-export-test.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { findServerName } = require('../src/export/goal-export');

const results = [];
function ok(name, pass, detail) {
  results.push((pass ? 'PASS' : 'FAIL') + ' ' + name + (detail ? '  [' + detail + ']' : ''));
}

const root = path.join(os.tmpdir(), 'hyol-goal-test-' + process.pid);
const cap = path.join(root, 'captures');
fs.mkdirSync(cap, { recursive: true });

const enc = (s) => encodeURIComponent(s);
function line(id, name) {
  // 真实形状：sServerName 在前、sServerID 在后
  return JSON.stringify({
    type: 'req',
    url: 'https://game.huoying.qq.com/main.html?sFrom=qqgame&zone_id=' + id +
      '&sServerName=' + enc(name) + '&sServerID=' + id + '&iUseQQConnect=1'
  });
}

// 两个区混在同一个 jsonl 里（多标签/多窗口时的真实情况）：1097 在前
fs.writeFileSync(path.join(cap, 'http-2026-12-13T01-00-00-000Z.jsonl'),
  [line('1097', '1097区 影·镜面袭者'), line('1098', '1098区 影·起爆粘土')].join('\n') + '\n', 'utf8');

const netlogSameDay = path.join(cap, 'netlog-2026-12-13T01-00-00-000Z.json');

// 1) 登 1098 → 必须取 1098 的名字，而不是文件里更靠前的 1097
ok('按区服 ID 配对（不会串到 1097）',
  findServerName(root, netlogSameDay, '1098') === '1098区 影·起爆粘土',
  findServerName(root, netlogSameDay, '1098'));

// 2) 登 1097 → 取 1097
ok('区服 1097 时取到 1097',
  findServerName(root, netlogSameDay, '1097') === '1097区 影·镜面袭者',
  findServerName(root, netlogSameDay, '1097'));

// 3) 抓包里的区服 ID 在 jsonl 里没有 → 返回空（调用方只写「1099区」），绝不串区
ok('ID 对不上时不返回别的区名',
  findServerName(root, netlogSameDay, '1099') === '',
  JSON.stringify(findServerName(root, netlogSameDay, '1099')));

// 4) 没有 sServerID 的老格式：名字以「1098区」开头才采用
const cap2 = path.join(root, 'captures2');
fs.mkdirSync(cap2, { recursive: true });
const root2 = path.join(os.tmpdir(), 'hyol-goal-test2-' + process.pid);
fs.mkdirSync(path.join(root2, 'captures'), { recursive: true });
fs.writeFileSync(path.join(root2, 'captures', 'http-2026-12-13T02-00-00-000Z.jsonl'),
  JSON.stringify({ url: 'https://game.huoying.qq.com/main.html?sServerName=' + enc('1098区 影·起爆粘土') }) + '\n', 'utf8');
ok('无 sServerID 时按「<id>区」前缀兜底',
  findServerName(root2, path.join(root2, 'captures', 'netlog-2026-12-13T02-00-00-000Z.json'), '1098') === '1098区 影·起爆粘土',
  findServerName(root2, path.join(root2, 'captures', 'netlog-2026-12-13T02-00-00-000Z.json'), '1098'));
ok('无 sServerID 且前缀不符时不采用',
  findServerName(root2, path.join(root2, 'captures', 'netlog-2026-12-13T02-00-00-000Z.json'), '1099') === '',
  JSON.stringify(findServerName(root2, path.join(root2, 'captures', 'netlog-2026-12-13T02-00-00-000Z.json'), '1099')));

// 5) 没有 captures 目录 → 空，不抛
ok('没有抓包目录时返回空且不抛错',
  findServerName(path.join(root, 'nope'), netlogSameDay, '1098') === '');

// 6) netlog 优先：直接读本次会话的网络日志（URL 是标准 UTF-8 编码）
const nlog = path.join(cap, 'netlog-2026-12-13T03-00-00-000Z.json');
fs.writeFileSync(nlog, [
  JSON.stringify({ params: { url: 'https://game.huoying.qq.com/main.html?sServerName=' + enc('1097区 影·镜面袭者') + '&sServerID=1097' } }),
  JSON.stringify({ params: { url: 'https://game.huoying.qq.com/main.html?sServerName=' + enc('1098区 影·起爆粘土') + '&sServerID=1098' } })
].join('\n') + '\n', 'utf8');
ok('netlog 里按 ID 取到 1098',
  findServerName(root, nlog, '1098') === '1098区 影·起爆粘土', findServerName(root, nlog, '1098'));
ok('netlog 里按 ID 取到 1097',
  findServerName(root, nlog, '1097') === '1097区 影·镜面袭者', findServerName(root, nlog, '1097'));

// 7) Cookie 形式（%uXXXX + Latin-1 字节）也能解出来
const nlog2 = path.join(cap, 'netlog-2026-12-13T04-00-00-000Z.json');
fs.writeFileSync(nlog2, JSON.stringify({
  params: { headers: ['cookie: lastLoginServerList=1098; sServerName=1098%u533A%20%u5F71%B7%u8D77%u7206%u7C98%u571F; sServerID=1098'] }
}) + '\n', 'utf8');
ok('Cookie 形式的 %uXXXX 也能解码',
  findServerName(root, nlog2, '1098') === '1098区 影·起爆粘土', findServerName(root, nlog2, '1098'));

// 8) netlog 里只有别的区 → 不能串
const nlog3 = path.join(cap, 'netlog-2026-12-13T05-00-00-000Z.json');
fs.writeFileSync(nlog3, JSON.stringify({
  params: { url: 'https://game.huoying.qq.com/main.html?sServerName=' + enc('1097区 影·镜面袭者') + '&sServerID=1097' }
}) + '\n', 'utf8');
const rootIso = path.join(os.tmpdir(), 'hyol-goal-test-iso-' + process.pid);
fs.mkdirSync(path.join(rootIso, 'captures'), { recursive: true });
fs.copyFileSync(nlog3, path.join(rootIso, 'captures', path.basename(nlog3)));
ok('netlog 只有 1097 时，登 1098 不会串成 1097',
  findServerName(rootIso, path.join(rootIso, 'captures', path.basename(nlog3)), '1098') === '',
  JSON.stringify(findServerName(rootIso, path.join(rootIso, 'captures', path.basename(nlog3)), '1098')));


try { if (fs.rmSync) fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
try { if (fs.rmSync) fs.rmSync(root2, { recursive: true, force: true }); } catch (e) { /* ignore */ }
try { if (fs.rmSync) fs.rmSync(rootIso, { recursive: true, force: true }); } catch (e) { /* ignore */ }


const failed = results.filter((x) => x.indexOf('FAIL') === 0).length;
process.stdout.write('goal-export-test\n' + results.join('\n') + '\n\n' +
  (failed ? 'FAILED ' + failed : 'ALL PASS (' + results.length + ')') + '\n');
process.exit(failed ? 1 : 0);
