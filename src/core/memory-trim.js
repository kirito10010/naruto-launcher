'use strict';

// 后台工作集裁剪：常驻 PowerShell + 一次性 Add-Type，调用 psapi!EmptyWorkingSet。
// 只裁剪调用方传入的后台进程；失败 3 次后自动停用，不影响游戏。
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_FAILURES = 3;
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$src = @\'',
  'using System;',
  'using System.Diagnostics;',
  'using System.Runtime.InteropServices;',
  'public static class NarutoMemTrim {',
  '  [DllImport("psapi.dll", SetLastError = true)]',
  '  public static extern bool EmptyWorkingSet(IntPtr hProcess);',
  '  public static int Trim(int pid) {',
  '    try {',
  '      using (var p = Process.GetProcessById(pid)) {',
  '        if (EmptyWorkingSet(p.Handle)) return 1;',
  '        return p.HasExited ? -1 : 0;',
  '      }',
  '    } catch (ArgumentException) { return -1; }', // PID 已退出，不是 API 失败
  '    catch {',
  '      try { using (var p = Process.GetProcessById(pid)) { if (p.HasExited) return -1; } }',
  '      catch (ArgumentException) { return -1; } catch { }',
  '      return 0;',
  '    }',
  '  }',
  '}',
  '\'@',
  'Add-Type -TypeDefinition $src',
  "[Console]::Out.WriteLine('READY')",
  '[Console]::Out.Flush()',
  'while ($true) {',
  '  $line = [Console]::In.ReadLine()',
  '  if ($null -eq $line) { break }',
  '  $line = $line.Trim()',
  '  if ($line -eq "QUIT") { break }',
  '  if ($line.StartsWith("TRIM ")) {',
  '    $ok = 0',
  '    $fail = 0',
  '    $exited = 0',
  '    foreach ($part in $line.Substring(5).Split(",")) {',
  '      $id = 0',
  '      if ([int]::TryParse($part.Trim(), [ref]$id) -and $id -gt 0) {',
  '        $result = [NarutoMemTrim]::Trim($id)',
  '        if ($result -eq 1) { $ok++ } elseif ($result -eq -1) { $exited++ } else { $fail++ }',
  '      }',
  '    }',
  '    [Console]::Out.WriteLine("OK $ok $fail $exited")',
  '    [Console]::Out.Flush()',
  '  }',
  '}'
].join('\r\n');

let child = null;
let ready = false;
let starting = null;
let stopped = false;
let failures = 0;
let apiFailures = 0;
let disabledReason = '';
let scriptPath = '';
let logFn = null;
let outBuf = '';
const waiting = [];

function log(message, level) {
  if (typeof logFn !== 'function') return;
  try { logFn(message, level || 'info'); } catch (e) { /* ignore */ }
}

function popWaiting(result) {
  const item = waiting.shift();
  if (!item) return;
  clearTimeout(item.timer);
  if (result.reason === 'api') {
    // 仅“整批有效目标均 API 失败”计入；成功、部分失败、正常退出打断连续失败。
    if (result.fail === item.count && result.ok === 0 && result.exited === 0) apiFailures++;
    else apiFailures = 0;
    if (apiFailures >= MAX_FAILURES) disableService('api');
  }
  item.resolve(Object.assign({}, result, { disabled: stopped || failures >= MAX_FAILURES }));
}

function serviceResult(reason, count) {
  return { ok: 0, fail: count || 0, exited: 0, disabled: stopped || failures >= MAX_FAILURES, reason };
}

function discardChild(reason) {
  const ps = child;
  child = null;
  ready = false;
  outBuf = '';
  if (ps) { try { ps.kill(); } catch (e) { /* ignore */ } }
  while (waiting.length) {
    const item = waiting[0];
    popWaiting(serviceResult(reason, item.count));
  }
}

function disableService(reason) {
  stopped = true;
  disabledReason = reason;
  discardChild('disabled-' + reason); // 未完成的请求不是实际 API 结果，不能再次计数
  log('内存裁剪服务已停用（' + reason + '，连续失败达到 ' + MAX_FAILURES + ' 次）', 'warn');
}

function noteServiceFailure(reason) {
  failures++;
  if (failures >= MAX_FAILURES) disableService(reason);
}

function start() {
  if (ready && child) return Promise.resolve(true);
  if (starting) return starting;
  if (stopped || failures >= MAX_FAILURES) return Promise.resolve(false);
  starting = new Promise(function (resolve) {
    try {
      scriptPath = path.join(os.tmpdir(), 'naruto-memtrim-' + process.pid + '.ps1');
      fs.writeFileSync(scriptPath, SCRIPT, 'utf8');
      const ps = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath
      ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      child = ps;
      outBuf = '';
      let settled = false;
      let startupTimer = null;
      const finish = function (ok) {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        starting = null;
        if (!ok) {
          noteServiceFailure('start');
          discardChild('start');
          log('内存裁剪服务启动失败（' + failures + '/' + MAX_FAILURES + '）', 'warn');
        }
        resolve(ok);
      };

      ps.stdout.on('data', function (chunk) {
        if (child !== ps || stopped) return;
        outBuf += chunk.toString('utf8');
        let idx;
        while ((idx = outBuf.indexOf('\n')) >= 0) {
          const line = outBuf.slice(0, idx).trim();
          outBuf = outBuf.slice(idx + 1);
          if (line === 'READY') {
            ready = true;
            finish(true);
          } else if (/^OK \d+ \d+ \d+$/.test(line)) {
            const parts = line.split(/\s+/);
            const ok = Number(parts[1]), fail = Number(parts[2]), exited = Number(parts[3]);
            if (waiting.length && ok + fail + exited === waiting[0].count) {
              popWaiting({ ok, fail, exited, reason: 'api' });
            }
          }
        }
      });
      ps.stderr.on('data', function (chunk) {
        const text = chunk.toString('utf8').trim();
        if (text) log('内存裁剪 stderr：' + text.slice(0, 200), 'warn');
      });
      ps.on('error', function () {
        if (!settled) finish(false);
        else if (child === ps) { noteServiceFailure('service-error'); discardChild('service-error'); }
      });
      ps.on('exit', function () {
        if (!settled) finish(false);
        else if (child === ps) { noteServiceFailure('service-exit'); discardChild('service-exit'); }
      });
      startupTimer = setTimeout(function () { if (!settled) finish(false); }, 15000);
    } catch (e) {
      starting = null;
      noteServiceFailure('start');
      resolve(false);
    }
  }).then(function (ok) { starting = null; return ok; });
  return starting;
}

function trim(pids) {
  if (stopped || failures >= MAX_FAILURES) return Promise.resolve(serviceResult(disabledReason || 'disabled'));
  const list = [...new Set((pids || []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))];
  if (!list.length) return Promise.resolve(serviceResult('empty'));
  return start().then(function (ok) {
    if (!ok || !child) return serviceResult('start', list.length);
    return new Promise(function (resolve) {
      const item = { resolve: resolve, timer: null, count: list.length };
      item.timer = setTimeout(function () {
        const i = waiting.indexOf(item);
        if (i < 0) return;
        waiting.splice(i, 1);
        noteServiceFailure('timeout');
        // FIFO 无请求 ID；超时必须丢弃整个连接，避免迟到 stdout 配给下一批。
        discardChild('timeout');
        resolve(serviceResult('timeout', list.length));
      }, 8000);
      waiting.push(item);
      try {
        child.stdin.write('TRIM ' + list.join(',') + '\n');
      } catch (e) {
        const i = waiting.indexOf(item);
        if (i >= 0) waiting.splice(i, 1);
        clearTimeout(item.timer);
        noteServiceFailure('write');
        discardChild('write');
        resolve(serviceResult('write', list.length));
      }
    });
  });
}

function init(opts) {
  logFn = opts && opts.log ? opts.log : null;
  return true;
}

function stop() {
  stopped = true;
  disabledReason = 'stopped';
  while (waiting.length) popWaiting(serviceResult('stopped', waiting[0].count));
  if (child) {
    try { child.stdin.write('QUIT\n'); } catch (e) { /* ignore */ }
    const ps = child;
    setTimeout(function () { try { ps.kill(); } catch (e) { /* ignore */ } }, 1000);
    child = null;
  }
  ready = false;
  if (scriptPath) {
    try { fs.unlinkSync(scriptPath); } catch (e) { /* ignore */ }
    scriptPath = '';
  }
}

module.exports = {
  init,
  trim,
  stop,
  isReady: () => ready,
  _failures: () => Math.max(failures, apiFailures)
};
