'use strict';
const {app, nativeImage, BrowserWindow} = require('electron');
const assert = require('assert');
const {createMonitor, recognize, locate, readName} = require('../src/core/role-hud');
const accountUsage = require('../src/core/account-usage');
const fs = require('fs');
const vm = require('vm');
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
app.commandLine.appendSwitch('force-device-scale-factor','1');
app.disableHardwareAcceleration();
async function run() {
  const image = nativeImage.createFromPath(require('path').resolve(process.argv[2]));
  const guest = image.crop({x:0,y:46,width:380,height:105});
  const hud = locate(guest,'1098');
  assert.ok(hud,'HUD not located');
  const lines = await recognize(hud.strips);
  const name = readName(hud,'1098', lines);
  assert.equal(name,'『泠』馆长❤️');
  assert.equal(readName(hud,'1099',lines),'');
  assert.equal(locate(nativeImage.createEmpty(),'1098'),null);
  console.log('PASS local OCR: zone, name, punctuation and emoji');
  for (const w of [475,570,760]) {
    const scaled = locate(guest.resize({width:w}),'1098');
    assert.ok(scaled);
    const result = await recognize(scaled.strips);
    assert.equal(readName(scaled,'1098',result),name);
  }
  const pixels = guest.toBitmap();
  pixels.fill(0, 34*380*4, 50*380*4);
  const emptyBar = locate(nativeImage.createFromBitmap(pixels,guest.getSize()),'1098');
  assert.ok(emptyBar,'No stamina bar');
  assert.equal(readName(emptyBar,'1098',await recognize(emptyBar.strips)), name);
  console.log('PASS 125%, 150%, 200% and empty stamina');

  // Run the ordinary account code with a real Chromium surface and no capture
  // service. Only the display-name IPC endpoints are replaced with test spies.
  const win = new BrowserWindow({width:540,height:240,useContentSize:true,frame:false,webPreferences:{backgroundThrottling:false,contextIsolation:true}});
  const wc = win.webContents;
  await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(
    `<style>body{margin:0}</style><img src="${guest.toDataURL()}">`));
  win.show();
  wc.invalidate();
  await wait(550);
  const account = {qq:'1234567',lastZoneId:'1098', windowName:''};
  const other = {...account, lastZoneId:'1114'};
  const accounts = [other, account];
  const source = fs.readFileSync(require.resolve('../main.js'),'utf8');
  const extract = pattern => source.match(pattern)[0];
  let saved = 0, changed = 0, recognized = 0;
  const ctx = {accountUsage, accounts, guest:wc, account, process, roleReader:null, isQuitting:false, accountsStorageLocked:false,
    getGameWindowForGuest:()=>({guests:[wc]}), saveAccounts:()=>saved++, broadcastAccountsChanged:()=>changed++,
    roleHud:createMonitor({delay:100, current:accountUsage.isCurrent, save:(view,data)=>ctx.syncDisplayName(view,data),
      onNavigate:accountUsage.beginNavigation, ocr:(...args)=>{recognized++; return recognize(...args);},
      warn: console.warn})};
  const enter = extract(/const needsName = accountUsage.enter[^;]+;[\s\S]*?\n    \}/);
  vm.runInNewContext(extract(/function syncDisplayName\([\s\S]*?\n\}/)+`\nfunction enter(){${enter}}`,ctx);
  const navigate = () => wc.emit('did-start-navigation', {}, 'https://game.huoying.qq.com/main.html?sServerID=1098',false,true);
  ctx.roleHud.attach(wc);
  ctx.enter();
  navigate();
  ctx.enter();
  ctx.enter();
  for (let i=0; i<120 && !changed; i++) await wait(100);
  assert.equal(saved,1);
  assert.equal(changed,1);
  assert.equal(accountUsage.roleFor(account,'1098'), name);
  assert.equal(account.windowName,'');
  assert.equal(other.roleName,undefined);
  assert.equal(account.launchCount,1);
  assert.equal(recognized,1);
  console.log('PASS first login with redirect: Chromium view -> OCR -> save -> notification');
  navigate();
  ctx.enter();
  ctx.syncDisplayName(wc,{uin:account.qq,serId:'1098',roleName:name});
  ctx.roleHud.activate(wc);
  ctx.enter();
  await wait(280);
  assert.equal(recognized,1);
  assert.equal(saved,1);
  navigate();
  ctx.enter();
  ctx.syncDisplayName(wc,{uin:account.qq,serId:'1098',roleName:'改名测试'});
  assert.equal(account.roleName,'改名测试');
  assert.equal(saved,2);
  navigate();
  ctx.enter();
  for (let i=0; i<120 && saved<3; i++) await wait(100);
  assert.equal(account.roleName,name);
  assert.equal(saved,3);
  assert.equal(account.launchCount,1);
  ctx.roleHud.activate(wc);
  await wait(280);
  assert.equal(recognized,2);
  console.log('PASS same name stops OCR, re-login updates renamed role, one launch count');
  const hidden = new (require('events').EventEmitter)();
  let visible = false;
  Object.assign(hidden, {isDestroyed:()=>false, getZoomFactor:()=>1, invalidate:()=>{},
    capturePage:async () => visible ? guest : nativeImage.createEmpty()});
  let deferred = false, resumed = false;
  const background = createMonitor({delay:5, current:()=>true, save:()=>{resumed=true;},
    warn:()=>{deferred=true;}, ocr:async()=>lines});
  background.attach(hidden);
  background.start(hidden,account);
  for (let i=0;i<50 && !deferred;i++) await wait(50);
  assert.ok(deferred && !resumed);
  visible = true;
  background.activate(hidden);
  await wait(150);
  assert.ok(resumed);
  console.log('PASS background tab retry');
  for (const change of ['manual','zone','navigate']) {
    let started = false;
    delete account.roleName;
    account.windowName = '';
    account.lastZoneId = '1098';
    const monitor = createMonitor({delay:20,current:accountUsage.isCurrent, save:()=>saved++,warn:console.warn,
      ocr:async () => {
        started = true;
        if (change === 'manual') account.windowName = '我自己写的';
        if (change === 'zone') account.lastZoneId = '1114';
        if (change === 'navigate') wc.emit('did-start-navigation', {}, 'about:blank',false,true);
        return lines;
      }});
    monitor.attach(wc);
    monitor.start(wc,account);
    for (let i=0; i<40 && !started; i++) await wait(50);
    assert.ok(started);
    assert.equal(saved,3);
    monitor.stop(wc);
  }
  win.destroy();
  console.log('PASS manual edit, zone change and stale navigation');
}
app.whenReady().then(run).then(()=>app.exit(0),err=>{console.error(err.stack);app.exit(1);});
