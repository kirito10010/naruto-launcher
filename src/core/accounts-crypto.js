// accounts-crypto.js —— 账号文件加密（Windows DPAPI）
//
// Electron 11 没有 safeStorage，项目也不允许引入原生模块，
// 这里用系统自带 DPAPI（CurrentUser 作用域）通过 PowerShell 加解密。
//
// 两条硬约束（2.6.5 定的根因）：
//  1) 脚本必须能在 Windows 7 默认环境跑：只有 PowerShell 2.0 + .NET 3.5。
//     Stream.CopyTo 是 .NET 4.0 才有的方法，Win7 上调不通；而 PowerShell 里
//     「方法不存在」属于**非终止性错误**：脚本继续往下跑，最后的 Flush 成功，
//     于是退出码仍是 0、stdout 却是空串。旧实现只看退出码 → 把空串当成功 →
//     accounts.dat 只写入文件头 → 下次启动 JSON.parse('') 抛
//     「Unexpected end of JSON input」→ 就是玩家看到的那两个弹窗。
//     现在统一用 Read/Write 循环（.NET 2.0 就有），脚本内 try/catch + exit 1，
//     并且把「空输出」一律判成失败。
//  2) 脚本必须用 -EncodedCommand（UTF-16LE base64）传：-Command 直接拼中文/引号
//     会被系统代码页（中文 Windows 是 GBK）搞坏。
//
// stdin/stdout 一律按原始字节读写，不能走 [Console]::In/Out（原因同上）。
'use strict';

const { spawn, spawnSync } = require('child_process');

// 载荷用带标记的 ASCII 帧写到 stdout：
// PowerShell 的「成功输出流」会混进 stdout（例如 $null.Length 会打出 "0"），
// 只判断「非空」不够，必须能识别出真正的那一段。
const ENC_MARK = 'DPAPIv1:';
const DEC_MARK = 'PLAINv1:';

const DPAPI_ENC_PS = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  Add-Type -AssemblyName System.Security',
  '  $stdin = [Console]::OpenStandardInput()',
  '  $ms = New-Object System.IO.MemoryStream',
  '  $buf = New-Object byte[] 8192',
  '  while (($n = $stdin.Read($buf, 0, $buf.Length)) -gt 0) { $ms.Write($buf, 0, $n) }',
  '  $data = $ms.ToArray()',
  "  if ($data.Length -eq 0) { throw 'empty input' }",
  "  $e = [Security.Cryptography.ProtectedData]::Protect($data, $null, 'CurrentUser')",
  "  $bytes = [Text.Encoding]::ASCII.GetBytes('" + ENC_MARK + "' + [Convert]::ToBase64String($e))",
  '  $out = [Console]::OpenStandardOutput()',
  '  $out.Write($bytes, 0, $bytes.Length)',
  '  $out.Flush()',
  '} catch {',
  "  [Console]::Error.Write('DPAPI protect failed: ' + $_.Exception.Message)",
  '  exit 1',
  '}'
].join('\n');

const DPAPI_DEC_PS = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  Add-Type -AssemblyName System.Security',
  '  $stdin = [Console]::OpenStandardInput()',
  '  $ms = New-Object System.IO.MemoryStream',
  '  $buf = New-Object byte[] 8192',
  '  while (($n = $stdin.Read($buf, 0, $buf.Length)) -gt 0) { $ms.Write($buf, 0, $n) }',
  '  $s = [Text.Encoding]::ASCII.GetString($ms.ToArray()).Trim()',
  "  if ($s.Length -eq 0) { throw 'empty input' }",
  '  $e = [Convert]::FromBase64String($s)',
  "  $b = [Security.Cryptography.ProtectedData]::Unprotect($e, $null, 'CurrentUser')",
  "  $bytes = [Text.Encoding]::ASCII.GetBytes('" + DEC_MARK + "' + [Convert]::ToBase64String($b))",
  '  $out = [Console]::OpenStandardOutput()',
  '  $out.Write($bytes, 0, $bytes.Length)',
  '  $out.Flush()',
  '} catch {',
  "  [Console]::Error.Write('DPAPI unprotect failed: ' + $_.Exception.Message)",
  '  exit 1',
  '}'
].join('\n');


const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

function psArgs(script) {
  return POWERSHELL_ARGS.concat(['-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]);
}

// 空输出 = 失败：PowerShell 2.0 的「方法不存在」是终止不了进程的，退出码可能是 0
function checkResult(r) {
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const errText = r.stderr ? r.stderr.toString('utf8').trim() : '';
    throw new Error(errText || ('powershell 退出码 ' + r.status));
  }
  const text = r.stdout ? r.stdout.toString('utf8') : '';
  if (!text.trim()) throw new Error('PowerShell 没有返回数据（DPAPI 不可用或被安全软件拦截）');
  return text;
}

function run(script, input) {
  if (process.platform !== 'win32') throw new Error('DPAPI 仅支持 Windows');
  const r = spawnSync('powershell.exe', psArgs(script), {
    input: Buffer.isBuffer(input) ? input : Buffer.from(String(input == null ? '' : input), 'utf8'),
    encoding: null,
    windowsHide: true,
    timeout: 20000,
    maxBuffer: 16 * 1024 * 1024
  });
  return checkResult(r);
}

// 从 stdout 里取出带标记的那一段；没有标记就说明这次调用没真跑成
function extractMarker(text, marker) {
  const raw = String(text == null ? '' : text);
  const i = raw.indexOf(marker);
  if (i < 0) throw new Error('PowerShell 没有返回期望的数据（缺少 ' + marker + '，可能被安全软件拦截）');
  const b64 = raw.slice(i + marker.length).trim();
  if (!b64) throw new Error('PowerShell 返回了空数据（' + marker + '）');
  return b64;
}

function protect(text) {
  return extractMarker(run(DPAPI_ENC_PS, text), ENC_MARK);
}

function unprotect(base64) {
  const b64 = extractMarker(run(DPAPI_DEC_PS, base64), DEC_MARK);
  return Buffer.from(b64, 'base64').toString('utf8');
}


// 异步加密：账号保存不再阻塞主进程（同步跑 PowerShell 约 0.3~0.6 秒）
function protectAsync(text) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') { reject(new Error('DPAPI 仅支持 Windows')); return; }
    const child = spawn('powershell.exe', psArgs(DPAPI_ENC_PS), { windowsHide: true });
    const out = [];
    const err = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch (e) { /* ignore */ }
      reject(new Error('DPAPI 加密超时'));
    }, 20000);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(Buffer.concat(err).toString('utf8').trim() || ('powershell 退出码 ' + code)));
        return;
      }
      const text2 = Buffer.concat(out).toString('utf8');
      try {
        resolve(extractMarker(text2, ENC_MARK));
      } catch (e2) {
        reject(e2);
      }
    });
    child.stdin.on('error', () => { /* ignore */ });
    child.stdin.end(Buffer.from(text, 'utf8'));
  });
}

module.exports = {
  DPAPI_ENC_PS: DPAPI_ENC_PS,
  DPAPI_DEC_PS: DPAPI_DEC_PS,
  psArgs: psArgs,
  checkResult: checkResult,
  extractMarker: extractMarker,
  run: run,
  protect: protect,
  unprotect: unprotect,
  protectAsync: protectAsync
};
