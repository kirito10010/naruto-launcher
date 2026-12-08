// 游戏音量：Electron / Chromium 只提供 setAudioMuted，没有 per-webContents 音量。
// 这里用 Windows Core Audio 的 IAudioSessionControl2 / ISimpleAudioVolume，
// 只调整本启动器进程（含其 Audio Service / PPAPI 子进程）的音频会话音量，
// 不影响系统音量和其他程序。
//
// 实现方式：启动一个常驻 PowerShell，一次性 Add-Type 编译 C# 互操作代码，
// 之后通过 stdin 发送 `SET 0..100`，避免每次拖动滑杆都重新编译/启动进程。
// 与项目现有 DPAPI 一样，不引入任何原生 Node 模块或额外运行时。

'use strict'

const { spawn } = require('child_process')

let child = null
let ready = false
let started = false
let stopped = false
let wantVolume = 100
let exePath = ''
let logger = () => {}
let restartTimer = null
let stdoutBuf = ''
let stderrBuf = ''
let failures = 0
const MAX_FAILURES = 3

function clamp (v) {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return 100
  return Math.max(0, Math.min(100, n))
}

function buildScript () {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$src = @'",
    'using System;',
    'using System.Diagnostics;',
    'using System.Runtime.InteropServices;',
    '',
    'public static class NarutoAudioVolume {',
    '  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]',
    '  class MMDeviceEnumeratorComObject { }',
    '',
    '  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IMMDeviceEnumerator {',
    '    int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);',
    '    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);',
    '    int GetDevice(string id, out IMMDevice device);',
    '    int RegisterEndpointNotificationCallback(IntPtr client);',
    '    int UnregisterEndpointNotificationCallback(IntPtr client);',
    '  }',
    '',
    '  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IMMDevice {',
    '    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object interfacePointer);',
    '    int OpenPropertyStore(int access, out IntPtr properties);',
    '    int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);',
    '    int GetState(out int state);',
    '  }',
    '',
    '  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IAudioSessionEnumerator {',
    '    int GetCount(out int sessionCount);',
    '    int GetSession(int sessionIndex, out IAudioSessionControl session);',
    '  }',
    '',
    '  [ComImport, Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IAudioSessionControl {',
    '    int GetState(out int state);',
    '    int GetDisplayName(out IntPtr name);',
    '    int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string value, ref Guid eventContext);',
    '    int GetIconPath(out IntPtr path);',
    '    int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string value, ref Guid eventContext);',
    '    int GetGroupingParam(out Guid groupingParam);',
    '    int SetGroupingParam(ref Guid groupingParam, ref Guid eventContext);',
    '    int RegisterAudioSessionNotification(IntPtr newNotifications);',
    '    int UnregisterAudioSessionNotification(IntPtr newNotifications);',
    '  }',
    '',
    '  [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IAudioSessionControl2 {',
    '    int GetState(out int state);',
    '    int GetDisplayName(out IntPtr name);',
    '    int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string value, ref Guid eventContext);',
    '    int GetIconPath(out IntPtr path);',
    '    int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string value, ref Guid eventContext);',
    '    int GetGroupingParam(out Guid groupingParam);',
    '    int SetGroupingParam(ref Guid groupingParam, ref Guid eventContext);',
    '    int RegisterAudioSessionNotification(IntPtr newNotifications);',
    '    int UnregisterAudioSessionNotification(IntPtr newNotifications);',
    '    int GetSessionIdentifier(out IntPtr retVal);',
    '    int GetSessionInstanceIdentifier(out IntPtr retVal);',
    '    int GetProcessId(out uint processId);',
    '    int IsSystemSoundsSession();',
    '    int SetDuckingPreference(bool optOut);',
    '  }',
    '',
    '  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IAudioSessionManager2 {',
    '    int GetAudioSessionControl(ref Guid audioSessionGuid, int streamFlags, out IAudioSessionControl sessionControl);',
    '    int GetSimpleAudioVolume(ref Guid audioSessionGuid, int streamFlags, out ISimpleAudioVolume audioVolume);',
    '    int GetSessionEnumerator(out IAudioSessionEnumerator sessionEnum);',
    '    int RegisterSessionNotification(IntPtr sessionNotification);',
    '    int UnregisterSessionNotification(IntPtr sessionNotification);',
    '    int RegisterDuckNotification(string sessionId, IntPtr duckNotification);',
    '    int UnregisterDuckNotification(IntPtr duckNotification);',
    '  }',
    '',
    '  [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface ISimpleAudioVolume {',
    '    int SetMasterVolume(float level, ref Guid eventContext);',
    '    int GetMasterVolume(out float level);',
    '    int SetMute(bool mute, ref Guid eventContext);',
    '    int GetMute(out bool mute);',
    '  }',
    '',
    '  public static int SetVolume(int percent) {',
    '    string exe = Environment.GetEnvironmentVariable("NARUTO_AUDIO_EXE") ?? "";',
    '    if (exe.Length == 0) return 0;',
    '    string exeName = System.IO.Path.GetFileName(exe);',
    '    float level = Math.Max(0, Math.Min(100, percent)) / 100f;',
    '    var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());',
    '    IMMDevice device;',
    '    int hr = enumerator.GetDefaultAudioEndpoint(0, 0, out device);',
    '    if (hr != 0) return 0;',
    '    Guid iid = typeof(IAudioSessionManager2).GUID;',
    '    object obj;',
    '    hr = device.Activate(ref iid, 23, IntPtr.Zero, out obj);',
    '    if (hr != 0) return 0;',
    '    var mgr = (IAudioSessionManager2)obj;',
    '    IAudioSessionEnumerator sessions;',
    '    hr = mgr.GetSessionEnumerator(out sessions);',
    '    if (hr != 0) return 0;',
    '    int count;',
    '    sessions.GetCount(out count);',
    '    int changed = 0;',
    '    for (int i = 0; i < count; i++) {',
    '      IAudioSessionControl ctl;',
    '      if (sessions.GetSession(i, out ctl) != 0) continue;',
    '      var ctl2 = ctl as IAudioSessionControl2;',
    '      if (ctl2 == null) { Marshal.ReleaseComObject(ctl); continue; }',
    '      uint pid = 0;',
    '      ctl2.GetProcessId(out pid);',
    '      bool match = false;',
    '      try {',
    '        var p = Process.GetProcessById((int)pid);',
    '        match = string.Equals(p.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase) ||',
    '          string.Equals(p.ProcessName + ".exe", exeName, StringComparison.OrdinalIgnoreCase);',
    '      } catch { }',
    '      if (match) {',
    '        var vol = ctl as ISimpleAudioVolume;',
    '        if (vol != null) {',
    '          Guid ctx = Guid.Empty;',
    '          if (vol.SetMasterVolume(level, ref ctx) == 0) changed++;',
    '          Marshal.ReleaseComObject(vol);',
    '        }',
    '      }',
    '      Marshal.ReleaseComObject(ctl2);',
    '      Marshal.ReleaseComObject(ctl);',
    '    }',
    '    Marshal.ReleaseComObject(sessions);',
    '    Marshal.ReleaseComObject(mgr);',
    '    Marshal.ReleaseComObject(device);',
    '    Marshal.ReleaseComObject(enumerator);',
    '    return changed;',
    '  }',
    '}',
    "'@",
    'Add-Type -TypeDefinition $src -Language CSharp',
    '[Console]::Out.WriteLine("READY")',
    '[Console]::Out.Flush()',
    'while (($line = [Console]::In.ReadLine()) -ne $null) {',
    '  if ($line -eq "QUIT") { break }',
    '  if ($line -match "^SET (\\d{1,3})$") {',
    '    try {',
    '      $n = [int]$Matches[1]',
    '      $c = [NarutoAudioVolume]::SetVolume($n)',
    '      [Console]::Out.WriteLine("OK $c")',
    '    } catch {',
    '      [Console]::Out.WriteLine("ERR " + $_.Exception.Message)',
    '    }',
    '    [Console]::Out.Flush()',
    '  }',
    '}'
  ].join('\n')
}

function launch () {
  if (child || stopped || process.platform !== 'win32') return
  const encoded = Buffer.from(buildScript(), 'utf16le').toString('base64')
  stdoutBuf = ''
  stderrBuf = ''
  try {
    child = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', encoded
    ], {
      windowsHide: true,
      env: Object.assign({}, process.env, { NARUTO_AUDIO_EXE: exePath })
    })
  } catch (e) {
    logger('音量服务启动失败: ' + e.message, 'WARN')
    scheduleRestart()
    return
  }

  child.stdout.on('data', (d) => {
    stdoutBuf += d.toString('utf8')
    let idx
    while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, idx).trim()
      stdoutBuf = stdoutBuf.slice(idx + 1)
      if (!line) continue
      if (line === 'READY') {
        ready = true
        failures = 0
        logger('音量服务已就绪', 'INFO')
        send(wantVolume)
      } else if (line.indexOf('ERR') === 0) {
        logger('音量调整失败: ' + line, 'WARN')
      }
    }
  })

  child.stderr.on('data', (d) => {
    stderrBuf += d.toString('utf8')
    if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000)
  })

  child.on('error', (e) => {
    logger('音量服务异常: ' + e.message, 'WARN')
  })

  child.on('exit', (code) => {
    child = null
    ready = false
    if (stderrBuf.trim()) logger('音量服务退出: ' + stderrBuf.trim().slice(0, 800), 'WARN')
    if (stopped) return
    failures++
    if (failures >= MAX_FAILURES) {
      stopped = true
      logger('音量服务连续失败 ' + failures + ' 次，本次运行已停用音量调节', 'WARN')
      return
    }
    if (wantVolume !== 100) scheduleRestart()
  })
}

function scheduleRestart () {
  if (stopped || restartTimer || wantVolume === 100) return
  restartTimer = setTimeout(() => {
    restartTimer = null
    if (!stopped && !child) launch()
  }, 5000)
}

function send (pct) {
  if (!child || !ready) return
  try {
    child.stdin.write('SET ' + clamp(pct) + '\n')
  } catch (e) { /* ignore */ }
}

function start (opts) {
  if (process.platform !== 'win32') return
  if (opts && opts.exePath) exePath = opts.exePath
  if (opts && typeof opts.log === 'function') logger = opts.log
  if (started) return
  started = true
  stopped = false
  // 默认 100% 不需要辅助进程；等首次调到非 100 再启动，节省一个 PowerShell
}

function setVolume (pct) {
  wantVolume = clamp(pct)
  if (ready) send(wantVolume)
  else if (!child && !stopped && wantVolume !== 100) launch()
}

function apply () {
  setVolume(wantVolume)
}

function stop () {
  stopped = true
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null }
  if (!child) return
  try { child.stdin.write('QUIT\n') } catch (e) { /* ignore */ }
  const p = child
  setTimeout(() => { try { p.kill() } catch (e) { /* ignore */ } }, 300)
  child = null
  ready = false
}

function isReady () { return ready }

module.exports = { start, setVolume, apply, stop, isReady, clamp }
