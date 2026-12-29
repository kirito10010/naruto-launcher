'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const usage = require('../src/core/account-usage');
const a = {qq:'123456', lastZoneId:'1098', windowName:'手动备注'};
const b = {qq:'123456', lastZoneId:'1114'};
const c = {qq:'168888', lastZoneId:'1098'};
const d = {qq:'168888', lastZoneId:'1114'};
const accounts = [a,b,c,d];
const profile = {uin:'123456', serId:'1098', roleName:'『示例』小雪❤️'};
const guest = {};
assert.deepStrictEqual(usage.favorites(accounts),[a,b,c]);
assert.ok(!usage.fromPage(guest,accounts,profile));
usage.enter(guest,a);
usage.enter(guest,a);
assert.equal(a.launchCount,1);
assert.equal(a.roleName,profile.roleName);
assert.equal(a.windowName,'手动备注');
assert.equal(usage.roleFor(a,'1114'),'');
assert.ok(!usage.applyProfile(b,profile));
assert.ok(!usage.applyProfile(c,profile));
assert.ok(!usage.fromPage(guest,accounts,{...profile,roleName:'\n'}));
assert.ok(!usage.fromPage(guest,[b,c,d],{...profile,roleName:'已删除'}));
assert.ok(usage.fromPage(guest,accounts,{...profile,roleName:'改名❤️'}));
assert.equal(a.windowName,'手动备注');
assert.equal(usage.roleFor(a,'1098'),'改名❤️');
usage.enter({},d);
usage.enter({},d);
assert.deepStrictEqual(usage.favorites(accounts),[d,a,b]);
assert.deepStrictEqual(accounts,[a,b,c,d]);
assert.equal(usage.favorites(JSON.parse(JSON.stringify(accounts)))[0].launchCount,2);
console.log('PASS account usage and display name isolation');

const game = fs.readFileSync(require.resolve('../src/ui/game.html'),'utf8');
new vm.Script(game.match(/<script>([\s\S]*?)<\/script>/)[1]);
const preload = fs.readFileSync(require.resolve('../src/ui/flash-tune-preload.js'),'utf8');
const handler = preload.slice(preload.indexOf('  if (ipcRenderer && location.origin'),preload.indexOf('  var sentReasons'));
const listeners = {};
const addEventListener = (type,fn) => { listeners[type]=fn; };
const host = {addEventListener, showBangBang() { return 'panel'; }};
const reports = [];
vm.runInNewContext(handler, {window:host, URL, location:new URL('https://game.huoying.qq.com/main.html?sServerID=1098'),
  document:{addEventListener}, ipcRenderer:{send:(channel,data)=>reports.push({channel,data})}});
listeners.DOMContentLoaded();
listeners.load();
assert.equal(host.showBangBang('123456',1114,'其他区'),'panel');
assert.equal(host.showBangBang('123456',1098,encodeURIComponent(profile.roleName)),'panel');
assert.equal(reports.length,1);
assert.equal(reports[0].channel,'game-role-display');
assert.equal(reports[0].data.roleName,profile.roleName);
console.log('PASS game display callback');

// A fresh game document can reuse the exact URL in the same tab.
const {EventEmitter} = require('events');
const tab = Object.assign(new EventEmitter(), {isDestroyed:()=>false});
const url = 'https://game.huoying.qq.com/main.html?sServerID=1098';
const callbacks = [];
const login = {qq:'123456', lastZoneId:'1098'};
const source = fs.readFileSync(require.resolve('../main.js'),'utf8');
let resolved = 0;
vm.runInNewContext(source.match(/function attachCredentialCapture\([\s\S]*?\n\}/)[0] +
  '\nattachCredentialCapture(tab);', {
  tab, accountUsage:usage, setTimeout:fn=>callbacks.push(fn),
  captureCredentialFromGuest:view=>{ resolved++; assert.strictEqual(usage.enter(view,login),true); }
});
require('../src/core/role-hud').createMonitor({onNavigate:usage.beginNavigation}).attach(tab);
function loadGame() {
  tab.emit('did-start-navigation', {}, url, false, true);
  tab.emit('did-frame-navigate', {}, url);
  tab.emit('did-navigate', {}, url);
}
loadGame();
loadGame(); // redirect before the original document resolved
callbacks.splice(0).forEach(fn=>fn());
assert.equal(resolved,1);
tab.emit('did-start-navigation', {}, url, true, true);
tab.emit('did-navigate-in-page', {}, url, true);
assert.equal(callbacks.length,0);
loadGame();
callbacks.splice(0).forEach(fn=>fn());
assert.equal(resolved,2);
assert.equal(login.launchCount,1);
assert.strictEqual(usage.enter(tab,login),undefined);
console.log('PASS same URL, stale callback, duplicate navigation and re-entry');

// Verify the optional login watcher without starting a capture or opening any files.
async function verifyWatcherCleanup() {
  const timers = new Set();
  const sandbox = {
    module:{}, Buffer,
    require:id=>id==='fs' ? {promises:{open:async()=>({stat:async()=>({size:0}), close:async()=>{}})}} : {},
    setTimeout:fn=>{timers.add(fn);return fn;}, clearTimeout:fn=>timers.delete(fn)
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/export/role-reader'),'utf8'),sandbox);
  const reader = sandbox.module.exports.createRoleReader('',()=>assert.fail('Unexpected profile'));
  const second = {isDestroyed:()=>false};
  reader.watchLogin(tab,login);
  reader.watchLogin(second,b);
  await new Promise(setImmediate);
  assert.equal(timers.size,1);
  reader.stop(tab);
  assert.equal(timers.size,1);
  reader.stop(second);
  assert.equal(timers.size,0);
  reader.watchLogin(tab,login);
  reader.stop(tab);
  await new Promise(setImmediate);
  assert.equal(timers.size,0);
  console.log('PASS multi-tab cleanup, including a stop during asynchronous read');
}
verifyWatcherCleanup().catch(err=>{console.error(err);process.exitCode=1;});

// Optional: verify incremental reading against the existing exporter on a
// user-supplied, completed capture. Do not print account or role details.
async function verifySample(file) {
  const {extractGameStream, frames} = require('../src/export/export');
  const {parsePlayerInfo} = require('../src/export/goal-export');
  const {createRoleReader} = require('../src/export/role-reader');
  const expected = parsePlayerInfo(frames(extractGameStream(file,[196610]).rx)
    .filter(([cmd]) => cmd === 196610).map(([,payload])=>payload));
  assert.ok(expected && expected.uin && expected.serId && expected.roleName,'No player profile');
  const sample = {qq:expected.uin, lastZoneId:expected.serId, windowName:'自定义'};
  let seen = 0;
  const reader = createRoleReader(file, info => {
    if (usage.applyProfile(sample,info)) seen++;
  });
  await reader.readNew();
  assert.ok(seen && sample.roleName===expected.roleName,'Incremental name must match the exported player');
  assert.equal(sample.windowName,'自定义');
  const before = seen;
  await reader.readNew();
  assert.equal(seen,before);
  console.log('PASS capture replay and automatic role name');
}
if (process.argv[2]) verifySample(process.argv[2]).catch(e => { console.error(e.message); process.exitCode=1; });
