// data-dir-test.js —— 数据目录迁移的回归测试（临时目录 + 临时注册表键，不碰真实数据）
// 跑法：node tools\data-dir-test.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const dataDir = require('../src/core/data-dir');

const REG_KEY = 'HKCU\\Software\\NarutoOnlineLauncherTest-' + process.pid;
const opts = { regKey: REG_KEY };

const results = [];
function ok(name, pass, detail) {
  results.push((pass ? 'PASS' : 'FAIL') + ' ' + name + (detail ? '  [' + detail + ']' : ''));
}

function tmp(name) {
  const dir = path.join(os.tmpdir(), 'hyol-datadir-test', name + '-' + process.pid);
  try { if (fs.rmSync) fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}
function exists(p) { return fs.existsSync(p); }

function cleanupRegistry() {
  try { spawnSync('reg.exe', ['delete', REG_KEY, '/f'], { windowsHide: true }); } catch (e) { /* ignore */ }
}
cleanupRegistry();

// ---------- 1) 正常迁移（指针写注册表 → 旧目录整个删掉） ----------
const src = tmp('src');
const dst = path.join(os.tmpdir(), 'hyol-datadir-test', 'dst-' + process.pid);
try { if (fs.rmSync) fs.rmSync(dst, { recursive: true, force: true }); } catch (e) { /* ignore */ }
write(path.join(src, 'config.json'), '{"a":1}');
write(path.join(src, 'accounts.dat'), 'HYOL-ACC-1:xxx');
write(path.join(src, 'Partitions', 'qq-123456', 'Cookies'), 'cookie');
write(path.join(src, 'Partitions', 'qq-123456', 'Cache', 'blob'), 'cache-should-be-skipped');
write(path.join(src, 'captures', 'netlog-big.json'), 'x'.repeat(2048));
write(path.join(src, 'res-cache', 'a.png'), 'png');
write(path.join(src, 'lockfile'), '');

const r1 = dataDir.migrate(src, dst, Object.assign({ defaultDir: src }, opts));
ok('迁移成功', r1.ok, r1.ok ? ('files=' + r1.files) : r1.error);
ok('关键文件到位', exists(path.join(dst, 'config.json')) && exists(path.join(dst, 'accounts.dat')));
ok('登录态目录到位（Partitions/.../Cookies）', exists(path.join(dst, 'Partitions', 'qq-123456', 'Cookies')));
ok('可再生成的大缓存被跳过',
  !exists(path.join(dst, 'captures')) && !exists(path.join(dst, 'res-cache')) &&
  !exists(path.join(dst, 'Partitions', 'qq-123456', 'Cache')));
ok('旧目录被整个删掉（不留 data-dir.json / lockfile）', !exists(src), exists(src) ? fs.readdirSync(src).join(',') : '(removed)');
const st1 = dataDir.readState(dst, opts);
ok('注册表指针指向新目录', dataDir.samePath(st1.dir, dst) && st1.source === 'registry', st1.dir + ' / ' + st1.source);

// ---------- 2) 目标非空 → 拒绝 ----------
const busy = tmp('busy');
write(path.join(busy, 'other.txt'), 'x');
const r2 = dataDir.migrate(dst, busy, Object.assign({ defaultDir: src }, opts));
ok('目标目录非空被拒绝', !r2.ok && /不是空的/.test(r2.error), r2.error);
ok('拒绝后目标目录原样', exists(path.join(busy, 'other.txt')));

// ---------- 3) 目标在当前目录里 → 拒绝 ----------
const r3 = dataDir.migrate(dst, path.join(dst, 'inner'), Object.assign({ defaultDir: src }, opts));
ok('目标在当前目录内部被拒绝', !r3.ok, r3.error);

// ---------- 4) 迁回默认：目标只有指针文件时允许 ----------
const back = tmp('back');
write(path.join(back, dataDir.BOOT_NAME), '{}');   // 老版本留下的指针文件，允许被覆盖
const r4 = dataDir.migrate(dst, back, Object.assign({ defaultDir: back }, opts));
ok('只有旧指针文件的目标目录可迁入（恢复默认）', r4.ok, r4.ok ? '' : r4.error);
ok('迁回后关键文件在默认位置', exists(path.join(back, 'config.json')));
ok('迁回后旧目录被删除', !exists(dst), exists(dst) ? fs.readdirSync(dst).join(',') : '(removed)');

// ---------- 5) 老版本「文件指针」自动搬到注册表，旧目录清掉 ----------
cleanupRegistry();
const legacy = tmp('legacy');
const legacyTarget = tmp('legacy-target');
write(path.join(legacyTarget, 'config.json'), '{"legacy":1}');
write(path.join(legacy, dataDir.BOOT_NAME), JSON.stringify({ dir: legacyTarget, pending: '' }));
write(path.join(legacy, 'lockfile'), '');
const s5 = dataDir.resolveStartup(legacy, opts);
ok('resolveStartup 认老文件指针', dataDir.samePath(s5.dir, legacyTarget) && !s5.error, s5.error || s5.dir);
ok('老文件指针已写入注册表', dataDir.samePath(dataDir.readState(legacy, opts).dir, legacyTarget));
ok('老目录（含 lockfile）被整体清掉', !exists(legacy), exists(legacy) ? fs.readdirSync(legacy).join(',') : '(removed)');

// ---------- 6) pending 触发迁移 ----------
const d6 = tmp('resolve');
write(path.join(d6, 'config.json'), '{"x":1}');
const t6 = path.join(os.tmpdir(), 'hyol-datadir-test', 'resolve-target-' + process.pid);
try { if (fs.rmSync) fs.rmSync(t6, { recursive: true, force: true }); } catch (e) { /* ignore */ }
dataDir.writeState(d6, { dir: '', pending: t6 }, opts);
const s6 = dataDir.resolveStartup(d6, opts);
ok('resolveStartup 完成待迁移并返回新目录',
  dataDir.samePath(s6.dir, t6) && s6.migrated === true && !s6.error, s6.error || s6.dir);
ok('迁移后旧目录不再存在', !exists(d6));

// ---------- 7) 已迁到自定义目录 + 旧目录还有残留 → 只删旧目录，新目录必须原样 ----------
cleanupRegistry();
const resid = tmp('residue');
const keepTarget = tmp('keep-target');
write(path.join(keepTarget, 'config.json'), '{"keep":1}');
write(path.join(keepTarget, 'accounts.dat'), 'HYOL-ACC-1:keep');
write(path.join(resid, dataDir.BOOT_NAME), JSON.stringify({ dir: keepTarget, pending: '' }));
write(path.join(resid, 'lockfile'), '');
const sResid = dataDir.resolveStartup(resid, opts);
ok('旧目录残留时：解析到自定义目录', dataDir.samePath(sResid.dir, keepTarget), sResid.error || sResid.dir);
ok('旧目录被清理（residue / lockfile 都没了）', !exists(resid),
  exists(resid) ? fs.readdirSync(resid).join(',') : '(removed)');
ok('新目录数据完好（config.json / accounts.dat 都还在）',
  exists(path.join(keepTarget, 'config.json')) && exists(path.join(keepTarget, 'accounts.dat')));

// ---------- 7.5) 指针损坏 ----------
cleanupRegistry();
const d7 = tmp('bad');
write(path.join(d7, dataDir.BOOT_NAME), '{ broken json');
const s7 = dataDir.resolveStartup(d7, opts);
ok('指针损坏时回默认目录且不抛错', dataDir.samePath(s7.dir, d7) && !s7.error, s7.error);


// ---------- 8) 指针指向的目录已不存在（卸载残留）→ 必须回默认，且不能自动重建那个目录 ----------
cleanupRegistry();
const d8 = tmp('fallback');
const gone = path.join(d8, 'gone');
dataDir.writeState(d8, { dir: gone, pending: '' }, opts);
const s8 = dataDir.resolveStartup(d8, opts);
ok('指针目录不存在时回到默认位置', dataDir.samePath(s8.dir, d8), s8.dir + ' | ' + s8.error);
ok('不会自动重建那个不存在的目录（避免「默认目录被改」的错觉）', !exists(gone));
ok('失效指针已被清掉', !dataDir.readRegistry(opts.regKey).dir && !exists(path.join(d8, dataDir.BOOT_NAME)),
  JSON.stringify(dataDir.readRegistry(opts.regKey)));

// ---------- 9) 指针目录存在但不是启动器数据 → 同样回默认 ----------
cleanupRegistry();
const d9 = tmp('notours');
const alien = tmp('alien');
write(path.join(alien, 'readme.txt'), 'not launcher data');
dataDir.writeState(d9, { dir: alien, pending: '' }, opts);
const s9 = dataDir.resolveStartup(d9, opts);
ok('目录里没有启动器数据时回默认', dataDir.samePath(s9.dir, d9), s9.dir + ' | ' + s9.error);
ok('别人的目录不会被当成数据目录', !dataDir.samePath(s9.dir, alien));


cleanupRegistry();
const failed = results.filter((x) => x.indexOf('FAIL') === 0).length;
process.stdout.write('data-dir-test\n' + results.join('\n') + '\n\n' +
  (failed ? 'FAILED ' + failed : 'ALL PASS (' + results.length + ')') + '\n');
process.exit(failed ? 1 : 0);
