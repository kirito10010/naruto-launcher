// storage-trim-test.js —— 自动裁剪的回归测试（临时目录）
// 跑法：node tools\storage-trim-test.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const maintenance = require('../src/core/maintenance');

const results = [];
function ok(name, pass, detail) {
  results.push((pass ? 'PASS' : 'FAIL') + ' ' + name + (detail ? '  [' + detail + ']' : ''));
}

const root = path.join(os.tmpdir(), 'hyol-trim-test-' + process.pid);
try { fs.rmSync ? fs.rmSync(root, { recursive: true, force: true }) : null; } catch (e) { /* ignore */ }
fs.mkdirSync(root, { recursive: true });

function write(rel, bytes, ageHours) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, Buffer.alloc(bytes, 0x61));
  if (ageHours != null) {
    const t = Date.now() - ageHours * 3600 * 1000;
    fs.utimesSync(full, new Date(t), new Date(t));
  }
  return full;
}

// 抓包：4 份，最旧 200 小时前
write('captures/netlog-a.json', 1024, 200);
write('captures/netlog-b.json', 1024, 100);
write('captures/netlog-c.json', 1024, 2);
write('captures/netlog-d.json', 1024, 1);
// 资源缓存：3 个文件，共 3MB
write('res-cache/a.png', 1024 * 1024, 72);
write('res-cache/b.png', 1024 * 1024, 48);
write('res-cache/c.png', 1024 * 1024, 1);
// 配置表缓存：2 个文件，共 2MB
write('cfg-cache/t1.bin', 1024 * 1024, 90);
write('cfg-cache/t2.bin', 1024 * 1024, 1);
// 会话分区：Cache 可删，Cookies 必须留
write('Partitions/qq-123456/Cache/blob', 2048, 1);
write('Partitions/qq-123456/GPUCache/blob', 1024, 1);
write('Partitions/qq-123456/Cookies', 64, 1);
write('Partitions/qq-123456/Local Storage/leveldb/000001.ldb', 64, 1);
// 用户视频：不自动删
write('aoyi/videos/a.mp4', 1024 * 1024, 1000);

(async () => {
  // 用小上限验证裁剪逻辑（相当于放大的「激进」档）
  const r = await maintenance.trim(root, {
    captureKeep: 1, captureDays: 3, captureMaxMB: 300,
    resMaxMB: 1.5, cfgMaxMB: 1, partitionCache: true
  });

  const captures = fs.readdirSync(path.join(root, 'captures')).sort();
  ok('抓包只保留最新 1 份', captures.length === 1 && captures[0] === 'netlog-d.json', captures.join(','));
  ok('抓包过期/超额文件被删', !fs.existsSync(path.join(root, 'captures', 'netlog-a.json')));

  const resLeft = fs.readdirSync(path.join(root, 'res-cache')).sort();
  ok('资源缓存被压到上限以内（从最旧删）',
    resLeft.length === 1 && resLeft[0] === 'c.png', resLeft.join(','));
  const cfgLeft = fs.readdirSync(path.join(root, 'cfg-cache')).sort();
  ok('配置表缓存压到上限（删最旧）', cfgLeft.length === 1 && cfgLeft[0] === 't2.bin', cfgLeft.join(','));

  ok('分区 Cache 被清掉',
    !fs.existsSync(path.join(root, 'Partitions', 'qq-123456', 'Cache')) &&
    !fs.existsSync(path.join(root, 'Partitions', 'qq-123456', 'GPUCache')));
  ok('分区 Cookies 保留（登录态安全）',
    fs.existsSync(path.join(root, 'Partitions', 'qq-123456', 'Cookies')));
  ok('分区 Local Storage 保留',
    fs.existsSync(path.join(root, 'Partitions', 'qq-123456', 'Local Storage', 'leveldb', '000001.ldb')));
  ok('用户奥义视频不自动删', fs.existsSync(path.join(root, 'aoyi', 'videos', 'a.mp4')));
  ok('trim 返回释放字节数', r.bytes > 0, 'bytes=' + r.bytes);

  // 再次运行应当基本无事可做（幂等）
  const r2 = await maintenance.trim(root, {
    captureKeep: 1, captureDays: 3, captureMaxMB: 300,
    resMaxMB: 1.5, cfgMaxMB: 1, partitionCache: true
  });
  ok('重复执行幂等（不再删除关键数据）',
    fs.existsSync(path.join(root, 'captures', 'netlog-d.json')) &&
    fs.existsSync(path.join(root, 'Partitions', 'qq-123456', 'Cookies')), 'bytes=' + r2.bytes);

  // 抓包按会话成对保留：同一次会话的 netlog + http jsonl 必须一起保留
  const rootPair = path.join(os.tmpdir(), 'hyol-trim-pair-' + process.pid);
  try { if (fs.rmSync) fs.rmSync(rootPair, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  const wp = (rel, bytes, stamp) => {
    const full = path.join(rootPair, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.alloc(bytes, 0x63));
    if (stamp) fs.utimesSync(full, new Date(stamp), new Date(stamp));
  };
  const oldT = Date.now() - 3 * 3600 * 1000;
  const newT = Date.now() - 30 * 1000;
  wp('captures/netlog-2026-12-18T03-00-00-000Z.json', 1024, oldT);
  wp('captures/http-2026-12-18T03-00-01-000Z.jsonl', 1024, oldT + 1000);
  wp('captures/netlog-2026-12-18T04-00-00-000Z.json', 1024, newT);
  wp('captures/http-2026-12-18T04-00-01-000Z.jsonl', 1024, newT + 1000);
  await maintenance.trim(rootPair, {
    captureKeep: 1, captureDays: 3, captureMaxMB: 300,
    resMaxMB: 2, cfgMaxMB: 2, partitionCache: false
  });
  const pairLeft = fs.readdirSync(path.join(rootPair, 'captures')).sort();
  ok('抓包按会话成对保留 netlog 与 http jsonl',
    pairLeft.length === 2 &&
    pairLeft[0] === 'http-2026-12-18T04-00-01-000Z.jsonl' &&
    pairLeft[1] === 'netlog-2026-12-18T04-00-00-000Z.json', pairLeft.join(','));
  try { if (fs.rmSync) fs.rmSync(rootPair, { recursive: true, force: true }); } catch (e) { /* ignore */ }


  // ---------- 关键：真实档位（标准 / 激进）绝不能碰登录凭证与游戏设置 ----------
  const root2 = path.join(os.tmpdir(), 'hyol-trim-safe-' + process.pid);
  try { if (fs.rmSync) fs.rmSync(root2, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  const w2 = (rel, bytes) => {
    const full = path.join(root2, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.alloc(bytes, 0x62));
  };
  w2('accounts.dat', 128);
  w2('config.json', 64);
  w2('Cookies', 64);
  w2('Local Storage/leveldb/000001.ldb', 64);
  w2('Preferences', 64);
  w2('Partitions/qq-123456/Cookies', 64);
  w2('Partitions/qq-123456/Local Storage/leveldb/000002.ldb', 64);
  w2('Partitions/qq-123456/Cache/blob', 4096);
  w2('res-cache/big.png', 1024 * 1024);
  w2('captures/netlog-x.json', 1024);
  w2('aoyi/videos/v.mp4', 1024 * 1024);

  for (const profile of ['standard', 'aggressive']) {
    await maintenance.trim(root2, profile);
    const mustKeep = [
      'accounts.dat', 'config.json', 'Cookies', 'Preferences',
      'Local Storage/leveldb/000001.ldb',
      'Partitions/qq-123456/Cookies',
      'Partitions/qq-123456/Local Storage/leveldb/000002.ldb',
      'aoyi/videos/v.mp4'
    ].filter((rel) => !fs.existsSync(path.join(root2, rel)));
    ok(profile + ' 档不动登录凭证 / 配置 / 游戏设置 / 奥义视频', mustKeep.length === 0, mustKeep.join(','));
    ok(profile + ' 档保留分区内 Cache（凭据优先）',
      fs.existsSync(path.join(root2, 'Partitions', 'qq-123456', 'Cache', 'blob')));
    ok(profile + ' 档保留 2GB 以下的游戏资源缓存',
      fs.existsSync(path.join(root2, 'res-cache', 'big.png')));
  }
  try { if (fs.rmSync) fs.rmSync(root2, { recursive: true, force: true }); } catch (e) { /* ignore */ }

  try { if (fs.rmSync) fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  const failed = results.filter((x) => x.indexOf('FAIL') === 0).length;
  process.stdout.write('storage-trim-test\n' + results.join('\n') + '\n\n' +
    (failed ? 'FAILED ' + failed : 'ALL PASS (' + results.length + ')') + '\n');
  process.exit(failed ? 1 : 0);
})();
