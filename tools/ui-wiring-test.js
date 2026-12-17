// ui-wiring-test.js —— 启动器前端与主进程的接线体检
//
// 检查项：
//  1) 内联页面里每个 onclick="fn(" 都在脚本里有 function fn(
//  2) 渲染层的 ipcRenderer.invoke/send 频道，主进程都有对应 handle/on
//  3) 主进程注册了但前端再也不用的频道（提示，不算失败）
//  4) 明显已废弃的调用点是否还残留
// 跑法：node tools\ui-wiring-test.js
'use strict';

const fs = require('fs');
const path = require('path');

const MAIN = path.join(__dirname, '..', 'main.js');
const src = fs.readFileSync(MAIN, 'utf8');

const results = [];
function ok(name, pass, detail) {
  results.push((pass ? 'PASS' : 'FAIL') + ' ' + name + (detail ? '  [' + detail + ']' : ''));
}
function info(text) { results.push('INFO ' + text); }

// 抽 launcherHtml 模板
const start = src.indexOf('const launcherHtml = `');
if (start < 0) { console.log('FAIL 找不到 launcherHtml'); process.exit(1); }
const from = start + 'const launcherHtml = `'.length;
let i = from, end = -1;
while (i < src.length) {
  const ch = src[i];
  if (ch === '\\') { i += 2; continue; }
  if (ch === '`') { end = i; break; }
  i++;
}
const tpl = src.slice(from, end);

// 1) onclick 回调
const fns = new Set();
let m;
const fnRe = /function\s+([A-Za-z_$][\w$]*)\s*\(/g;
while ((m = fnRe.exec(tpl)) !== null) fns.add(m[1]);
const handlers = new Set();
const onRe = /on(?:click|change|input)="([A-Za-z_$][\w$]*)\s*\(/g;
while ((m = onRe.exec(tpl)) !== null) handlers.add(m[1]);
const missingFns = [...handlers].filter((h) => !fns.has(h));
ok('所有 onclick/onchange 回调都已定义', missingFns.length === 0, missingFns.join(','));

// 2) 渲染层 IPC → 主进程
const used = new Set();
const ipcRe = /ipcRenderer\.(?:invoke|send)\(\s*'([^']+)'/g;
while ((m = ipcRe.exec(tpl)) !== null) used.add(m[1]);
const registered = new Set();
const hRe = /ipcMain\.(?:handle|on)\(\s*'([^']+)'/g;
while ((m = hRe.exec(src)) !== null) registered.add(m[1]);
const missingIpc = [...used].filter((c) => !registered.has(c));
ok('渲染层用到的 IPC 频道主进程都已注册', missingIpc.length === 0, missingIpc.join(','));

// 3) 反向：主进程注册但前端不用（只提示）
const unusedIpc = [...registered].filter((c) => !used.has(c) && !/^set-|^flash-|^online-|^blocklist-|^apply-|^clear-|^mark-|^get-announcements|^toggle-|^open-|^max-|^min-|^close-|^window-|^maintenance-|^aoyi-|^export-|^debug-/.test(c));
if (unusedIpc.length) info('主进程注册但内联页未使用：' + unusedIpc.join(', '));

// 4) 废弃引用
const deadChannels = ['data-dir-choose', 'data-dir-install-sibling', 'data-dir-reset', 'maintenance-reveal'];
const stillUsed = deadChannels.filter((c) => used.has(c));
ok('没有仍在使用已删除的 IPC 频道', stillUsed.length === 0, stillUsed.join(','));
const deadFns = ['revealUserData', 'chooseDataDir', 'useInstallSiblingDataDir', 'resetDataDir', 'changeAutoTrim'];
const stillFn = deadFns.filter((f) => handlers.has(f));
ok('没有按钮还绑着已删除的函数', stillFn.length === 0, stillFn.join(','));

// 5) 入口一致性：设置里这几个入口必须存在
const mustHave = ['changeDataDir()', 'scanMaintenance()', 'runMaintenance()', 'openHelp('];
const lost = mustHave.filter((k) => tpl.indexOf(k) < 0);
ok('设置面板关键入口都在', lost.length === 0, lost.join(','));

// 6) 死函数提示（不影响功能，仅记录）
const deadCandidates = ['cleanupCaptures', 'cleanupElectronCache', 'cleanupUnusedSessions', 'cleanupLocalStorage'];
for (const name of deadCandidates) {
  const def = src.indexOf('function ' + name + '(');
  if (def < 0) { info('已移除：' + name); continue; }
  const calls = src.split(name).length - 1;
  if (calls <= 1) info('已定义但不再调用（死代码）：' + name);
  else results.push('FAIL ' + name + ' 仍有调用（不应被自动调用）');
}

const failed = results.filter((x) => x.indexOf('FAIL') === 0).length;
process.stdout.write('ui-wiring-test\n' + results.join('\n') + '\n\n' +
  (failed ? 'FAILED ' + failed : 'ALL PASS (' + results.filter((x) => x.indexOf('PASS') === 0).length + ')') + '\n');
process.exit(failed ? 1 : 0);
