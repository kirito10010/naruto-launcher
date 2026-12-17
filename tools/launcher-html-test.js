// launcher-html-test.js —— 启动器内联页面的语法守卫
//
// 背景：启动器窗口的 HTML/JS 是写在 main.js 里的模板字符串（launcherHtml）。
// 如果在里面写 `'\n'`，模板字符串会把它变成**真正的换行**，生成出来的渲染脚本就语法错误，
// 于是「设置打不开、在线人数不刷新」这类整体失效（2.6.9 就这样翻过一次车）。
//
// 这个脚本把 launcherHtml 提取出来，逐个 <script> 块做语法校验，提前拦住同类问题。
// 跑法：node tools\launcher-html-test.js
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const MAIN = path.join(__dirname, '..', 'main.js');
const results = [];
function ok(name, pass, detail) {
  results.push((pass ? 'PASS' : 'FAIL') + ' ' + name + (detail ? '  [' + detail + ']' : ''));
}

// ① 取出 launcherHtml 模板字符串（从 `const launcherHtml = \`` 到末尾的 \`;）
let src = fs.readFileSync(MAIN, 'utf8');
const start = src.indexOf('const launcherHtml = `');
if (start < 0) {
  process.stdout.write('FAIL 找不到 launcherHtml\n');
  process.exit(1);
}
const from = start + 'const launcherHtml = `'.length;
let i = from;
let end = -1;
while (i < src.length) {
  const ch = src[i];
  if (ch === '\\') { i += 2; continue; }
  if (ch === '`') { end = i; break; }
  i++;
}
ok('能定位 launcherHtml 模板字符串', end > from, 'len=' + (end - from));
const tpl = src.slice(from, end);

// ② 模板里不应出现「会被模板吃掉的反斜杠转义」——最常见的坑是 \n
const risky = [];
tpl.split('\n').forEach((line, idx) => {
  const m = /\\[nrtvfb0]/.exec(line);
  if (m) risky.push('第 ' + (idx + 1) + ' 行含 ' + JSON.stringify(m[0]) + '：' + line.trim().slice(0, 80));
});
ok('模板字符串里没有会被提前解析的 \\n / \\t 等转义', risky.length === 0, risky.slice(0, 3).join(' | '));

// ③ 逐个 <script> 块做真实语法校验（用 node 的 vm 编译，不执行）
const scripts = [];
const re = /<script>([\s\S]*?)<\/script>/g;
let m;
while ((m = re.exec(tpl)) !== null) {
  // 模板里的 ${...} 是运行时插值（如 THEMES），校验语法时替换成占位值
  let code = m[1];
  for (let k = 0; k < 5; k++) code = code.replace(/\$\{[^{}]*\}/g, '0');
  scripts.push({ code: code, raw: m[1] });
}
ok('拿到内联 <script> 块', scripts.length > 0, 'count=' + scripts.length);

let bad = 0;
scripts.forEach((item, idx) => {
  const code = item.code;

  try {
    new vm.Script(code, { filename: 'launcher-inline-' + idx + '.js' });
  } catch (e) {
    bad++;
    const stack = String(e.stack || e.message).split('\n');
    ok('内联脚本 #' + idx + ' 语法正确', false, stack.slice(0, 4).join(' ⏎ '));
    // 把出错行附近打出来，方便定位
    const at = /launcher-inline-\d+\.js:(\d+)/.exec(String(e.stack || ''));
    if (at) {
      const lines = code.split('\n');
      const ln = Number(at[1]);
      const ctx = lines.slice(Math.max(0, ln - 2), ln + 1).map((t, k) => (ln - 1 + k) + ': ' + t.slice(0, 160));
      results.push('    上下文：' + ctx.join(' ⏎ '));
    }
  }
});
if (!bad) ok('所有内联脚本语法正确', true, 'count=' + scripts.length);

// ④ 行为和回调绑定是否都在：设置入口 / 人数刷新依赖的函数必须存在
const mustHave = ['function openSheet', 'function openHelp', 'function refreshDataDir',
  "ipcRenderer.on('online-update'", 'function scanMaintenance', 'function changeDataDir'];
const missing = mustHave.filter((k) => tpl.indexOf(k) < 0);
ok('关键渲染函数都在模板里', missing.length === 0, missing.join(','));

// ⑤ main.js 本身语法正确
const chk = spawnSync(process.execPath, ['--check', MAIN], { encoding: 'utf8' });
ok('main.js 语法正确', chk.status === 0, (chk.stderr || '').split('\n')[0]);

// ⑥ 独立页面（browser.html / game.html / update.html 等）里的内联脚本也要能编译
const uiDir = path.join(__dirname, '..', 'src', 'ui');
let uiFiles = [];
try { uiFiles = fs.readdirSync(uiDir).filter((n) => /\.html$/i.test(n)); } catch (e) { /* ignore */ }
let uiBad = 0;
let uiBlocks = 0;
for (const name of uiFiles) {
  let html = '';
  try { html = fs.readFileSync(path.join(uiDir, name), 'utf8'); } catch (e) { continue; }
  const re2 = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let mm;
  while ((mm = re2.exec(html)) !== null) {
    const code = mm[1];
    if (!code.trim()) continue;
    uiBlocks++;
    try {
      new vm.Script(code, { filename: name });
    } catch (e) {
      uiBad++;
      ok(name + ' 内联脚本语法正确', false, e.message);
    }
  }
}
ok('独立页面的内联脚本语法正确', uiBad === 0, 'files=' + uiFiles.length + ' blocks=' + uiBlocks);


const failed = results.filter((x) => x.indexOf('FAIL') === 0).length;
process.stdout.write('launcher-html-test\n' + results.join('\n') + '\n\n' +
  (failed ? 'FAILED ' + failed : 'ALL PASS (' + results.length + ')') + '\n');
process.exit(failed ? 1 : 0);
