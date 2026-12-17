// quality-frame-test.js —— 验证 Flash 画质补丁的覆盖范围
//
// 背景：手动登录（账号密码 / 扫码 / 快捷登录）后游戏常落在 iframe 里，
// 而 <webview>/BrowserWindow 的 preload 默认**只在主 frame 执行**，
// 于是 iframe 内的 Flash 保持页面自带的 quality="high"（右键「品质」显示高）。
//
// 这个脚本用两个不同源的本地页面复现并验证修复：
//   1) 不开 nodeIntegrationInSubFrames：iframe 里 preload 不执行（复现缺口）
//   2) 开启：iframe 里 preload 执行，innerHTML 路径与属性赋值路径的画质都被改成 low
//
// 跑法（PowerShell）：
//   Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
//   .\node_modules\.bin\electron.cmd tools\quality-frame-test.js
'use strict';

const http = require('http');
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain } = require('electron');


const LOG = path.join(__dirname, '..', '.comate', 'tmp-quality-run.log');
try { fs.writeFileSync(LOG, '', 'utf8'); } catch (e) { /* ignore */ }
function trace(msg) {
  try { fs.appendFileSync(LOG, new Date().toISOString() + ' ' + msg + '\n'); } catch (e) { /* ignore */ }
}


const PRELOAD = path.join(__dirname, '..', 'src', 'ui', 'flash-tune-preload.js');
const results = [];
function ok(name, pass, detail) {
  results.push((pass ? 'PASS' : 'FAIL') + ' ' + name + (detail ? '  [' + detail + ']' : ''));
}

const HOST_HTML = `<!doctype html><meta charset="utf-8"><body>
<script>
window.__results = null;
window.__tags = [];
window.addEventListener('message', function (e) {
  var s = String(e.data || '');
  window.__results = s;
  try { window.__tags.push(JSON.parse(s).tag); } catch (err) { /* ignore */ }
});
var f = document.createElement('iframe');
f.src = 'http://localhost:PORT2/frame.html';
f.style.cssText = 'width:400px;height:300px';
document.body.appendChild(f);
</script></body>`;


const FRAME_HTML = `<!doctype html><meta charset="utf-8"><body><div id="box"></div><div id="swfbox"></div>
<!-- 解析期就写死的 embed：补丁来不及介入，只能靠加载后重建节点 -->
<embed id="e0" type="application/x-shockwave-flash" src="z.swf" quality="high" wmode="window" width="8" height="8">
<!-- <object> 的画质在 <param> 里 -->
<object id="o1" type="application/x-shockwave-flash" data="o.swf" width="8" height="8">
  <param name="movie" value="o.swf"><param name="quality" value="high"><param name="wmode" value="window">
</object>
<script>
function pick() {
  var out = { probe: !!window.__flashTuneQuality, quality: window.__flashTuneQuality || null };
  try { out.q0 = document.getElementById('e0').getAttribute('quality'); } catch (e) { out.q0 = 'ERR'; }
  try {
    var obj = document.getElementById('o1');
    var p = obj && obj.querySelector('param[name="quality"]');
    out.q3 = p ? p.getAttribute('value') : null;
  } catch (e) { out.q3 = 'ERR'; }
  try {
    var g = document.getElementById('entry');
    var gp = g && g.querySelector('param[name="quality"]');
    out.qg = gp ? gp.getAttribute('value') : null;
  } catch (e) { out.qg = 'ERR'; }
  return out;
}
var out = pick();
try {
  document.getElementById('box').innerHTML =
    '<embed id="e1" type="application/x-shockwave-flash" src="a.swf" quality="high" wmode="window" width="8" height="8">';
  out.q1 = document.getElementById('e1').getAttribute('quality');
} catch (e) { out.q1 = 'ERR:' + e.message; }
try {
  var e2 = document.createElement('embed');
  e2.setAttribute('type', 'application/x-shockwave-flash');
  e2.setAttribute('src', 'b.swf');
  e2.quality = 'high';
  document.body.appendChild(e2);
  out.q2 = e2.getAttribute('quality');
} catch (e) { out.q2 = 'ERR:' + e.message; }
// 火影 main.html 的真实形状：swfobject 建出来的 object 里根本没有 quality 这个 param，
// 只有嵌套 <embed quality="high"> —— Chromium 只认 param，于是永远按默认「高」跑。
try {
  document.getElementById('swfbox').innerHTML =
    '<object data="entry.swf" type="application/x-shockwave-flash" id="entry" width="100%" height="100%">' +
      '<param name="allowFullScreen" value="true">' +
      '<param name="allowScriptAccess" value="always">' +
      '<param name="allowFullScreenInteractive" value="true">' +
      '<param name="wmode" value="direct">' +
      '<param name="bgcolor" value="#000000">' +
      '<embed src="entry.swf" type="application/x-shockwave-flash" quality="high" wmode="direct" ' +
        'id="entry" name="entry" allowscriptaccess="always" width="100%" height="100%">' +
    '</object>';
  var g2 = document.getElementById('entry');
  var gp2 = g2 && g2.querySelector('param[name="quality"]');
  out.qg = gp2 ? gp2.getAttribute('value') : null;
} catch (e) { out.qg = 'ERR:' + e.message; }
function post(tag) {
  var r = pick();
  r.tag = tag;
  r.q1 = out.q1; r.q2 = out.q2;
  try { parent.postMessage(JSON.stringify(r), '*'); } catch (e) {}
}
post('immediate');
setTimeout(function () { post('after-fixup'); }, 4000);
</script></body>`;



function serve(html) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function runCase(name, subFrames) {
  const hostSrv = await serve(HOST_HTML);
  const frameSrv = await serve(FRAME_HTML);
  const p1 = hostSrv.address().port;
  const p2 = frameSrv.address().port;
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: PRELOAD,
      plugins: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: !!subFrames,
      webSecurity: false
    }
  });
  let payload = null;
  try {
    await win.loadURL('data:text/html;charset=utf-8,' +
      encodeURIComponent(HOST_HTML.replace('PORT2', String(p2))));
    // 等「重建之后」的那次上报（fixup 在 800ms / 2500ms 各跑一次）
    for (let i = 0; i < 60; i++) {
      await wait(200);
      payload = await win.webContents.executeJavaScript('window.__results').catch(() => null);
      let tag = null;
      try { tag = JSON.parse(payload).tag; } catch (e) { tag = null; }
      if (tag === 'after-fixup') break;
    }
  } catch (e) {
    payload = null;
  }

  try { win.destroy(); } catch (e) { /* ignore */ }
  hostSrv.close();
  frameSrv.close();
  return { payload: payload, p1: p1 };
}

// 复现生产路径：<webview> + 主进程 will-attach-webview（webpreferences 属性串不接受
// nodeIntegrationInSubFrames，必须在主进程改，否则 iframe 里没有 preload）
async function runWebviewCase(subFramesInMain) {
  const frameSrv = await serve(FRAME_HTML);
  const p2 = frameSrv.address().port;
  const hostSrv = await serve(HOST_HTML.replace('PORT2', String(p2)));
  const p1 = hostSrv.address().port;
  const win = new BrowserWindow({
    show: false,
    webPreferences: { webviewTag: true, nodeIntegration: true, contextIsolation: false }
  });
  if (subFramesInMain) {
    win.webContents.on('will-attach-webview', (e, webPreferences) => {
      webPreferences.nodeIntegrationInSubFrames = true;
    });
  }
  let guest = null;
  win.webContents.on('did-attach-webview', (e, g) => { guest = g; });
  const host = `<body style="margin:0"><script>
var wv = document.createElement('webview');
wv.setAttribute('plugins', '');
wv.setAttribute('partition', 'persist:qtest-' + ${subFramesInMain ? '"on"' : '"off"'});
wv.setAttribute('preload', ${JSON.stringify(PRELOAD.replace(/\\/g, '/'))});
wv.setAttribute('webpreferences', 'allowRunningInsecureContent=yes,webSecurity=no,nativeWindowOpen=no,backgroundThrottling=no');
wv.setAttribute('style', 'width:700px;height:500px');
wv.src = 'about:blank';
document.body.appendChild(wv);
setTimeout(function () { wv.loadURL('http://127.0.0.1:${p1}/host.html'); }, 400);
</script></body>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(host));
  let payload = null;
  for (let i = 0; i < 40; i++) {
    await wait(200);
    if (!guest || guest.isDestroyed()) continue;
    payload = await guest.executeJavaScript('window.__results').catch(() => null);
    let tag = null;
    try { tag = JSON.parse(payload).tag; } catch (e) { tag = null; }
    if (tag === 'after-fixup') break;
  }
  try { win.destroy(); } catch (e) { /* ignore */ }
  hostSrv.close();
  frameSrv.close();
  return payload;
}

app.on('window-all-closed', () => { /* 手动退出 */ });


// 和 main.js 一样提供同步画质通道：preload 会在每个 frame 里 sendSync 取当前画质
ipcMain.on('flash-quality-sync', (event) => { event.returnValue = 'low'; });
ipcMain.on('flash-quality-applied', () => { /* 测试里不需要记录 */ });


app.whenReady().then(async () => {
  trace('ready');
  const lines = [];

  const off = await runCase('off', false);
  trace('case off done: ' + String(off.payload).slice(0, 200));
  let d0 = null;
  try { d0 = JSON.parse(off.payload); } catch (e) { d0 = null; }
  ok('不开 nodeIntegrationInSubFrames 时 iframe 里 preload 不执行（复现原缺口）',
    !!d0 && d0.probe === false, off.payload || 'no message');
  ok('不开时 iframe 内的 quality 保持页面自带的 high', !!d0 && d0.q1 === 'high', d0 ? ('q1=' + d0.q1) : '');

  const on = await runCase('on', true);
  trace('case on done: ' + String(on.payload).slice(0, 200));
  let d1 = null;
  try { d1 = JSON.parse(on.payload); } catch (e) { d1 = null; }
  ok('开启后 iframe 里 preload 执行', !!d1 && d1.probe === true, on.payload || 'no message');
  ok('开启后 innerHTML 路径的 quality 被改成 low', !!d1 && d1.q1 === 'low', d1 ? ('q1=' + d1.q1) : '');
  ok('开启后属性赋值路径的 quality 被改成 low', !!d1 && d1.q2 === 'low', d1 ? ('q2=' + d1.q2) : '');
  ok('解析期写死的 <embed> 被重建后变 low', !!d1 && d1.q0 === 'low', d1 ? ('q0=' + d1.q0 + ' tag=' + d1.tag) : '');
  ok('<object> 的 <param quality> 被改成 low', !!d1 && d1.q3 === 'low', d1 ? ('q3=' + d1.q3) : '');
  ok('swfobject 形状（object 缺 quality param）被补成 low', !!d1 && d1.qg === 'low', d1 ? ('qg=' + d1.qg) : '');

  // 生产路径：<webview>
  const wvOff = await runWebviewCase(false);
  let e0 = null;
  try { e0 = JSON.parse(wvOff); } catch (err) { e0 = null; }
  ok('<webview> 未开 subFrames 时 iframe 里没有 preload（复现线上问题）',
    !!e0 && e0.probe === false, wvOff || 'no message');

  const wvOn = await runWebviewCase(true);
  let e1 = null;
  try { e1 = JSON.parse(wvOn); } catch (err) { e1 = null; }
  ok('<webview> 经 will-attach-webview 开 subFrames 后 iframe 里 preload 执行',
    !!e1 && e1.probe === true, wvOn || 'no message');
  ok('<webview> + subFrames：object 的 quality param 变 low',
    !!e1 && e1.qg === 'low' && e1.q3 === 'low' && e1.q0 === 'low',
    e1 ? ('qg=' + e1.qg + ' q3=' + e1.q3 + ' q0=' + e1.q0) : '');




  const failed = results.filter((x) => x.indexOf('FAIL') === 0).length;
  lines.push('quality-frame-test');
  lines.push.apply(lines, results);
  lines.push('');
  lines.push(failed ? ('FAILED ' + failed) : 'ALL PASS (' + results.length + ')');
  process.stdout.write(lines.join('\n') + '\n');
  app.exit(failed ? 1 : 0);
}).catch((e) => {
  process.stdout.write('ERROR ' + (e && e.stack || e) + '\n');
  app.exit(1);
});
