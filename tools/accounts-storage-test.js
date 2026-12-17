// accounts-storage-test.js —— 账号文件 DPAPI 加密的回归测试
//
// 起因：Win7 玩家一开启动器就弹「账号文件无法解密 / 账号加密保存失败」，
// 错误文本都是 `Unexpected end of JSON input`。
// 根因：DPAPI 的 PowerShell 脚本用了 .NET 4.0 才有的 Stream.CopyTo，
// Win7（PowerShell 2.0 + .NET 3.5）上「方法不存在」是**非终止性错误**：
// 脚本继续跑，最后 Flush 成功 → 退出码 0 + stdout 空 → 被当成成功 →
// accounts.dat 只写入文件头 → 下次启动 JSON.parse('') 抛错。
//
// 这个脚本验证：
//   1) 新脚本在正常输入上 round-trip 一致；
//   2) 「退出码 0 + 空输出」这种伪成功确实存在，并且新实现会把它判成失败；
//   3) 空输入 / 空密文一律报错（不会再写出只有文件头的文件）；
//   4) 空载荷 accounts.dat 走到的是 JSON.parse('') 那条错误（与玩家反馈一致）。
//
// 跑法：node tools\accounts-storage-test.js
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('../src/core/accounts-crypto');

const results = [];
function ok(name, pass, detail) {
  results.push((pass ? 'PASS' : 'FAIL') + ' ' + name + (detail ? '  [' + detail + ']' : ''));
}

// 1) 正常 round-trip
let enc = '';
try {
  enc = crypto.protect(JSON.stringify([{ id: 'a1', qq: '3025863517', qqPwd: '中文密码' }], null, 2));
} catch (e) {
  enc = '';
  ok('DPAPI 加密', false, e.message);
}
ok('DPAPI 加密返回非空 base64', !!enc && /^[A-Za-z0-9+/=]+$/.test(enc.trim()), 'len=' + enc.length);
let dec = '';
try {
  dec = crypto.unprotect(enc);
} catch (e) {
  dec = '';
  ok('DPAPI 解密', false, e.message);
}
ok('DPAPI 解密 round-trip 一致（含中文）',
  dec.indexOf('3025863517') >= 0 && dec.indexOf('中文密码') >= 0, 'len=' + dec.length);

// 2) 「退出码 0 + stdout 里没有我们的载荷」这种伪成功确实存在（旧实现就是这么被坑的）
const silentFailPs = [
  '$ms = New-Object System.IO.MemoryStream',
  '$ms.NoSuchMethodOnMemoryStream()',   // 非终止性错误
  '$bytes = $null',
  '$null.Length',
  '$out = [Console]::OpenStandardOutput()',
  '$out.Flush()'
].join('\n');
const silent = spawnSync('powershell.exe', crypto.psArgs(silentFailPs), { encoding: null, windowsHide: true });
const silentOut = silent.stdout ? silent.stdout.toString('utf8') : '';
ok('PowerShell 非终止性错误会「退出码 0 + 没有有效载荷」',
  silent.status === 0 && silentOut.indexOf('DPAPIv1:') < 0,
  'status=' + silent.status + ' stdout=' + JSON.stringify(silentOut.slice(0, 20)));
let rejected = false;
try {
  crypto.extractMarker(silentOut, 'DPAPIv1:');
} catch (e) {
  rejected = true;
}
ok('新实现按标记校验输出（伪成功会被判成失败）', rejected);
rejected = false;
try {
  crypto.extractMarker('  \r\n', 'DPAPIv1:');
} catch (e) {
  rejected = true;
}
ok('只有空白的 stdout 同样被判成失败', rejected);

// 3) 空输入 / 空密文必须报错，不能静默返回空串
let emptyInRejected = false;
try { crypto.protect(''); } catch (e) { emptyInRejected = true; }
ok('空输入拒绝加密', emptyInRejected);
let emptyCipherRejected = false;
try { crypto.unprotect(''); } catch (e) { emptyCipherRejected = true; }
ok('空密文拒绝解密', emptyCipherRejected);

// 4) 空载荷最终表现就是玩家截图里的那条错误
let parseMsg = '';
try { JSON.parse(''); } catch (e) { parseMsg = e.message; }
ok('JSON.parse(\'\') 的错误文本与截图一致', /Unexpected end of JSON input/i.test(parseMsg), parseMsg);


const failed = results.filter((x) => x.indexOf('FAIL') === 0).length;
process.stdout.write('accounts-storage-test\n' + results.join('\n') + '\n\n' +
  (failed ? 'FAILED ' + failed : 'ALL PASS (' + results.length + ')') + '\n');
process.exit(failed ? 1 : 0);
