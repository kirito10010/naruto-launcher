// Electron 11 with synthetic accounts and a loopback event stream, no external services.
const { app, BrowserWindow, ipcMain, screen } = require('electron');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const dir = path.resolve(__dirname, '..');
const screenshots = process.argv.includes('--screenshots');
app.on('window-all-closed', () => {});
const source = fs.readFileSync(path.join(dir, 'main.js'), 'utf8');
const extract = pattern => source.match(pattern)[0];
const config = {gameEntry: 'qqgame'};
const noop = () => {};
let action, game, launches = 0, debugOpens = 0;
ipcMain.on('launch-game', (event, data) => { game = data; launches++; });
ipcMain.on('open-debug-console', () => { debugOpens++; });
ipcMain.on('set-game-entry', (event, value) => { config.gameEntry = value; });
const context = {
  fs, path, require, __dirname: dir, BrowserWindow, ipcMain, screen, config,
  log: console.log, currentTheme: 'mint', isQuitting: false, CURRENT_VERSION: require('../package.json').version,
  getResourcePath: (...parts) => path.join(dir, 'resources', ...parts),
  shortcuts: require('../src/core/shortcuts'), getUiScale: () => 1,
  accountUsage: require('../src/core/account-usage'),
  normalizeGameEntry: v => v, normalizeUiScale: () => 1, normalizeFlashQuality: () => 'low',
  normalizeCaptureMode: () => 'off', captureModeForUi: 'off',
  getRenderConfig: () => ({width:1792,height:1008,options:[{w:1792,h:1008}]}),
  online: {getLast: () => ({fire: 1286, mini: 36})}, flushLauncherToasts: noop,
  launcherWindow: null, saveConfig: () => { config.theme = context.currentTheme; },
  aoyiManagerWindow: null, debugCenter: {refreshTheme: noop}, saveAccounts: noop, accountsStorageLocked: false,
  getAccountZones: () => [], gameWindows: [],
  accounts: ['木叶之风','千山暮雪','风间一叶','<测试>'].map((name,i) => ({
    id: String(i), windowName:name, qq:`123456789${i}`, lastZoneId:`S${i%2+1}`, launchAll:i%2===0
  })),
  updateAccount(id, qq, password, windowName) {
    assert.equal(qq,undefined);
    assert.equal(password,undefined);
    context.accounts.find(a => a.id === id).windowName = windowName;
  },
  createGameWindow: (url,name,user,opts) => { action = opts.homeAction; }
};
const functions = ['hexToRgba','isLightHex','mixWhite','applyUiScaleToWindow','broadcastAccountsChanged',
  'normalizeTheme','themeDelivery','availableTheme','regularTheme','receiveTheme','changeTheme','getThemeColors','getUiTheme'];
const code = [
  extract(/const THEMES = \{[\s\S]*?\n\};/),
  extract(/const THEME_ALIAS = .*?;/),
  extract(/ipcMain.on\('launcher-event-key'[\s\S]*?ipcMain.on\('set-theme'[\s\S]*?\n  \}\);/),
  ...functions.map(name => extract(new RegExp('function '+name+'\\([\\s\\S]*?\\n\\}'))),
  extract(/function applyLauncherSize\([\s\S]*?function createLauncherWindow\([\s\S]*?\n\}/),
  extract(/function showLauncherWindow\([\s\S]*?\n\}/),
  // Exercise a second ordinary choice without shipping duplicate artwork.
  `regularBanners.add('regular-test'); launcherBanners.set('regular-test',launcherBanners.get('konoha-01'));`,
  'createLauncherWindow();'
].join('\n');
let revision = 'a', requests = 0, offline = false, feed;
const server = require('http').createServer((req, res) => {
  assert.equal(req.url, '/api/launcher-events');
  res.writeHead(200, {'Content-Type':'text/event-stream', 'Access-Control-Allow-Origin':'*'});
  feed = res;
  push({bannerId:'konoha-01',newsVersion:revision});
});
function push(data) { feed.write('data: '+JSON.stringify(data)+'\n\n'); }
ipcMain.handle('get-announcements', () => {
  requests++;
  if (offline) return {ok:false};
  return {newsVersion:revision,eventsUrl:'http://127.0.0.1:'+server.address().port,announcements: [
  {type:'update',title:'新版界面更新',content:'游戏入口可在首页切换。\n快捷键可在设置中心修改。',createdAt: Date.now()},
  {type:'event',title:'周末活动预告'+revision,createdAt:Date.now()-1000},
  {title:'维护时间说明',createdAt:Date.now()-2000},
  {type:'guide',title:'快捷键设置',createdAt:Date.now()-3000},
  {type:'other',title:'<资讯>',createdAt:Date.now()-4000}
]}; });
ipcMain.handle('flash-status', () => null);
ipcMain.handle('data-dir-info', () => ({}));
ipcMain.handle('get-shortcuts', () => context.shortcuts.getList({}));
ipcMain.handle('mark-announcements-read', () => true);
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
function firstShow(win) {
  assert.strictEqual(win.isVisible(),false);
  let loaded = false, painted = false;
  win.webContents.once('did-finish-load', () => { loaded = true; });
  win.once('ready-to-show', () => { painted = true; });
  return new Promise((resolve,reject) => {
    const timeout = setTimeout(() => reject(new Error('Launcher not shown')),5000);
    win.once('show', () => {
      clearTimeout(timeout);
      if (loaded && painted) resolve();
      else reject(new Error('Launcher visible before first paint'));
    });
  });
}
async function run() {
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  vm.runInNewContext(code, context);
  const win = context.launcherWindow;
  const wc = win.webContents;
  wc.on('console-message', (_,level,text,line) => {
    if (level >= 2) console.log(line, text.slice(0,200));
  });
  const js = expr => wc.executeJavaScript(expr);
  const center = selector => js(`(() => {
    const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return {x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2)};
  })()`);
  async function mouse(from, to = from) {
    wc.sendInputEvent({type:'mouseMove', ...from});
    wc.sendInputEvent({type:'mouseDown', button:'left', clickCount:1, ...from});
    wc.sendInputEvent({type:'mouseMove', modifiers:['leftButtonDown'], ...to});
    wc.sendInputEvent({type:'mouseUp', button:'left', clickCount:1, ...to});
    await wait(100);
  }
  async function key(keyCode) {
    wc.sendInputEvent({type:'keyDown', keyCode});
    wc.sendInputEvent({type:'keyUp', keyCode});
    await wait(60);
  }
  const click = async selector => {
    await js(`document.querySelector('${selector}').click()`);
    await wait(100);
  };
  async function checkDialog(selector, minWidth) {
    assert.ok(await js(`(() => {
      const card = document.querySelector('${selector}');
      const r = card.getBoundingClientRect();
      return r.width >= ${minWidth} && r.height > 0 && r.top >= 16 && r.bottom <= innerHeight - 16 &&
        r.left >= 16 && r.right <= innerWidth - 16 && card.scrollWidth <= card.clientWidth &&
        card.scrollHeight <= card.clientHeight + 1;
    })()`), selector + ' should fit the wide window without clipping');
  }
  await firstShow(win);
  await wait(600);
  if (screenshots) fs.mkdirSync(path.join(dir, '.comate'), {recursive:true});
  const shot = async name => {
    if (screenshots) {
      const img = await wc.capturePage();
      fs.writeFileSync(path.join(dir, '.comate', name+'.png'),img.toPNG());
    }
  };
  assert.equal(await js('document.body.classList.contains("wide")'),true);
  assert.equal(await js('document.querySelectorAll("#commonAccounts .account").length'),3);
  assert.equal(await js('document.querySelector("#fireCount").textContent'),'1286');
  assert.equal(await js('document.querySelectorAll(".notice").length'),3);
  assert.equal(await js('Array.from(document.querySelectorAll("#recentNews .news-type"), x=>x.textContent).join(",")'),'版本更新,活动前瞻,公告');
  assert.ok(await js('getComputedStyle(document.querySelector(".hero")).backgroundImage.length>100'));
  await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
  await shot('launcher-home');
  const checkHome = async () => assert.ok(await js(`(() => {
    const home = document.querySelector('.home');
    return home.scrollWidth <= home.clientWidth && home.scrollHeight <= home.clientHeight + 1
      && document.querySelector('.hero').getBoundingClientRect().left === home.getBoundingClientRect().left
      && document.querySelector('.hero .meta').getBoundingClientRect().bottom < document.querySelector('.launch').getBoundingClientRect().top
      && Array.from(document.querySelectorAll('.dashboard section > div, #modern nav span, .hero .meta'))
        .every(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1);
  })()`), 'Home content should not overflow');
  await checkHome();
  const originalZoom = wc.getZoomFactor();
  wc.setZoomFactor(originalZoom * 1.2);
  await wait(120);
  await checkHome();
  await shot('launcher-compact');
  wc.setZoomFactor(originalZoom);
  await wait(120);
  const bannerId = () => js('document.querySelector(".hero").dataset.bannerId');
  assert.equal(await bannerId(), 'konoha-01');
  const before = requests;
  for (let i=0; i<60 && !feed; i++) await wait(50);
  assert.ok(feed, 'Mock launcher event stream did not connect');
  push({bannerId:'new-year-01'});
  push({bannerId:'spring-01'});
  await wait(250);
  assert.equal(await bannerId(),'konoha-01', 'Unscheduled holiday artwork must not override the regular banner');
  push({bannerId:'regular-test'});
  for (let i=0;i<30 && config.bannerId!=='regular-test';i++) await wait(50);
  assert.equal(await bannerId(),'regular-test');
  push({bannerId:'konoha-01'});
  for (let i=0;i<30 && config.bannerId!=='konoha-01';i++) await wait(50);
  assert.equal(await bannerId(),'konoha-01');
  assert.equal(config.bannerId,'konoha-01');
  push({bannerId:'missing-id'});
  await wait(100);
  assert.equal(await bannerId(),'konoha-01');
  assert.equal(requests,before);
  push({bannerId:'regular-test'});
  push({bannerId:'konoha-01'});
  await wait(200);
  assert.equal(await bannerId(),'konoha-01');
  push({bannerId:'new-year-01'});
  revision = 'b';
  push({newsVersion:revision});
  await wait(300);
  assert.ok(await js('document.querySelector("#recentNews").textContent.includes("预告b")'));
  await js(`document.querySelector("#commonAccounts strong").textContent = "长窗口名称".repeat(12)`);
  assert.ok(await js(`(() => {
    const name = document.querySelector("#commonAccounts strong");
    return name.scrollWidth > name.clientWidth &&
      name.nextElementSibling.getBoundingClientRect().right <= name.parentElement.getBoundingClientRect().right + 1;
  })()`));
  wc.send('accounts-changed');
  await wait(100);
  assert.equal(await js('document.querySelector("#commonAccounts strong").textContent'),'木叶之风');
  const multiPoint = await center('#modern .multi');
  assert.equal(await js('document.querySelectorAll("#modern .multi").length'), 1);
  const entryPoint = await center('.channel .sel-btn');
  await mouse(entryPoint);
  assert.equal(await js('getComputedStyle(document.querySelector(".channel .sel-btn")).outlineStyle'),'none');
  assert.equal(await js('document.querySelectorAll("#homeEntry-options.open .sel-opt").length'),2);
  assert.ok(await js('document.querySelector("#homeEntry-options").getBoundingClientRect().left > document.querySelector(".launch").getBoundingClientRect().right'));
  await wait(130);
  await shot('launcher-entry');
  await mouse(await center('#homeEntry-options .sel-opt:last-child'));
  assert.equal(config.gameEntry,'official');
  await mouse(entryPoint);
  await key('Up');
  await key('Enter');
  assert.equal(config.gameEntry,'qqgame');
  await mouse(entryPoint);
  await key('Escape');
  assert.ok(await js('!document.querySelector(".sel-menu.open")'));
  await mouse(entryPoint);
  await mouse(await center('#homeEntry-options .sel-opt:last-child'));
  assert.equal(config.gameEntry,'official');
  assert.equal(await js('document.body.dataset.page'),'home');
  assert.equal(await js('document.querySelector(".titlebar #btnDebug").offsetWidth'),0);
  assert.equal(await js('document.querySelectorAll("#modern [data-action=debug]").length'),1);
  await mouse(await center('#modern footer [data-action=debug]'));
  assert.equal(debugOpens,1);
  await mouse(await center('#modern [data-action=entryHelp]'));
  await wait(150);
  await checkDialog('#helpCard.open',560);
  assert.equal(await js('document.querySelector("#helpTitle").textContent'),'游戏入口说明');
  assert.equal(await js('document.activeElement.id'),'btnHelpClose');
  await key('Tab');
  assert.equal(await js('document.activeElement.id'),'helpBody');
  await key('Tab');
  assert.equal(await js('document.activeElement.id'),'btnHelpClose');
  await shot('launcher-help');
  await click('#btnHelpClose');
  assert.equal(await js('document.activeElement.dataset.action'),'entryHelp');
  assert.ok(await js('!document.querySelector("#helpMask.open")'));
  await js(`openHelp('cache')`);
  await wait(250);
  await checkDialog('#helpCard.open',560);
  assert.ok(await js(`(() => {
    const body = document.querySelector('#helpBody');
    const close = document.querySelector('#btnHelpClose');
    const top = close.getBoundingClientRect().top;
    body.scrollTop = body.scrollHeight;
    return body.scrollTop > 0 && close.getBoundingClientRect().top === top;
  })()`));
  await click('#btnHelpClose');
  await click('#modern footer [data-action=ban]');
  await wait(150);
  await checkDialog('#banCard.open',500);
  assert.ok(await js(`document.activeElement.id === "banTarget" &&
    document.querySelector("#banContactType").offsetWidth >= 110 &&
    document.querySelector("#banContactValue").offsetWidth >= 280`));
  await shot('launcher-ban');
  await click('#banTabUnban');
  assert.equal(await js('document.getElementById("banTitle").textContent'),'账号解禁申请');
  await click('#banSubmit');
  assert.ok(await js('!!document.querySelector("#banTabUnban.active") && !!document.querySelector("#banMsg.err").textContent'));
  await checkDialog('#banCard.open',500);
  await shot('launcher-unban');
  await click('#btnBanClose');
  assert.ok(await js('!document.querySelector("#banMask.open")'));
  await click('#modern [data-action=start]');
  assert.equal(game.url,'https://huoying.qq.com/');
  await mouse(await center('#modern nav [data-action=mini]'));
  assert.equal(launches,1);
  assert.equal(await js('document.body.dataset.page'),'mini');
  const miniReady = () => js(`getComputedStyle(document.querySelector(".mini"), "::before").backgroundImage.length > 100`);
  for (let i=0;i<30 && !(await miniReady());i++) await wait(50);
  assert.ok(await js(`(() => {
    window.testMiniArt = getComputedStyle(document.querySelector('.mini'), '::before').backgroundImage;
    return window.testMiniArt !== getComputedStyle(document.querySelector('.hero')).backgroundImage;
  })()`));
  assert.ok(await js(`document.querySelector('#modern nav [aria-current="page"]').dataset.action === 'mini' &&
    document.querySelector('#modern .home').hidden && document.querySelector('#modern .accounts').hidden &&
    document.querySelector('#modern .mini').offsetHeight > 400 &&
    getComputedStyle(document.querySelector('#modern .mini'), '::before').backgroundImage.length > 100`));
  assert.equal(await js('document.querySelector("#miniOnline").textContent'),'36');
  wc.send('online-update',{fire:1286,mini:42});
  await wait(60);
  assert.equal(await js('document.querySelector("#miniCount").textContent'),'42');
  assert.equal(await js('document.querySelector("#miniOnline").textContent'),'42');
  await shot('launcher-mini');
  await mouse(await center('#modern .mini [data-action=startMini]'));
  assert.equal(launches,2);
  assert.equal(game.launcherId,'4399');
  assert.equal(game.url,'https://www.4399.com/');
  await click('#modern nav [data-action=home]');
  assert.ok(await js('document.querySelector("#modern .mini").hidden && document.querySelector(".dashboard").offsetHeight > 0'));
  assert.equal(await js('document.querySelector("#homeEntry").value'),'official');
  await click('#modern .notice');
  assert.equal(await js('Array.from(document.querySelectorAll("#noticeBody .news-type"), x=>x.textContent).join(",")'),'版本更新,活动前瞻,公告,实用指南,其他资讯');
  assert.ok(await js('document.body.dataset.page==="news" && !document.querySelector("#noticeMask.open") && noticeCard.offsetHeight>400'));
  await shot('launcher-news');
  assert.ok(await js(`parseFloat(getComputedStyle(noticeCard).paddingLeft) >= 16`));
  offline = true;
  revision = 'c';
  push({newsVersion:revision});
  await wait(100);
  assert.ok(await js('document.querySelector("#noticeBody").textContent.includes("预告b")'));
  offline = false;
  wc.send('launcher-sync',{newsVersion:revision});
  await wait(150);
  assert.ok(await js('document.querySelector("#noticeBody").textContent.includes("预告c")'));
  assert.ok(await js('Array.from(document.querySelectorAll("#modern nav span")).every(el=>el.scrollWidth<=el.clientWidth)'));
  await click('#modern nav [data-action=accounts]');
  await shot('launcher-accounts');
  const box = '.zone .account[data-index="0"] input';
  await mouse(await center(box));
  assert.ok(await js(`document.activeElement === document.querySelector('${box}') &&
    document.querySelector(".zone-toggle small").title === '已选 1 / 2'`));
  await mouse(await center(box));
  assert.equal(await js('document.querySelectorAll(".zone").length'),2);
  assert.equal(await js('document.querySelector(".zone-toggle small").textContent'),'2 个账号');
  assert.equal(await js('document.querySelector(".zone-toggle small").title'),'已选 2 / 2');
  await mouse(await center('.zone-toggle'));
  assert.equal(await js('document.querySelectorAll(".zone-rows[hidden]").length'),1);
  await shot('launcher-folded');
  await click('.fold-all');
  assert.equal(await js('document.querySelectorAll(".zone-rows[hidden]").length'),2);
  assert.equal(await js('document.querySelector(".fold-all").textContent'),'全部展开');
  await click('#modern [data-action=order]');
  assert.ok(await js('document.querySelector(".fold-all").hidden'));
  await click('#modern [data-action=order]');
  wc.send('accounts-changed');
  await wait(100);
  assert.equal(await js('document.querySelectorAll(".zone-rows[hidden]").length'),2);
  assert.equal(await js('document.querySelectorAll(".zone input:checked").length'),2);
  await click('.fold-all');
  assert.equal(await js('document.querySelectorAll(".zone-rows[hidden]").length'),0);
  async function reorder(fromIndex, toIndex, mode = 'drop') {
    const point = index => center(`.accounts .account[data-index="${index}"] .identity`);
    const from = await point(fromIndex);
    wc.sendInputEvent({type:'mouseMove', ...from});
    wc.sendInputEvent({type:'mouseDown', button:'left', clickCount:1, ...from});
    await wait(mode === 'short' ? 30 : 410);
    assert.equal(await js('!!document.querySelector(".list.dragging .lifted")'), mode !== 'short');
    const to = await point(toIndex);
    wc.sendInputEvent({type:'mouseMove', modifiers:['leftButtonDown'], ...to});
    await wait(60);
    if (mode === 'escape') await key('Escape');
    if (mode === 'drop') await shot('launcher-reorder');
    wc.sendInputEvent({type:'mouseUp', button:'left', clickCount:1, ...to});
    await wait(150);
    assert.ok(await js('!document.querySelector(".lifted, .dragging") && Array.from(document.querySelectorAll(".list .account")).every(row=>!row.style.transform)'));
  }
  const orderIds = () => context.accounts.map(a=>a.id).join(',');
  await reorder(0,2,'short');
  assert.equal(orderIds(),'0,1,2,3');
  await reorder(0,2,'escape');
  assert.equal(orderIds(),'0,1,2,3');
  await reorder(0,3);
  assert.equal(orderIds(),'1,2,3,0');
  await reorder(3,0);
  assert.equal(orderIds(),'0,1,2,3');
  const extra = Array.from({length:10}, (_,i)=>({id:'e'+i, qq:'123456789'+i, lastZoneId:'S3'}));
  context.accounts.push(...extra);
  wc.send('accounts-changed');
  await wait(110);
  const start = await center('.accounts .list .account .identity');
  const end = {x:start.x,y:await js('Math.floor(document.querySelector(".accounts .list").getBoundingClientRect().bottom)-3')};
  wc.sendInputEvent({type:'mouseDown', button:'left', clickCount:1, ...start});
  await wait(410);
  wc.sendInputEvent({type:'mouseMove', modifiers:['leftButtonDown'], ...end});
  await wait(550);
  assert.ok(await js('document.querySelector(".accounts .list").scrollTop > 0'));
  wc.sendInputEvent({type:'mouseUp', button:'left', clickCount:1, ...end});
  await wait(150);
  assert.ok(context.accounts.findIndex(a=>a.id==='0')>6);
  context.accounts = context.accounts.filter(a=>!extra.includes(a)).sort((a,b)=>a.id-b.id);
  wc.send('accounts-changed');
  await wait(110);
  await click('#modern [data-action=order]');
  assert.ok(await js('document.querySelector(".zone .identity").textContent.includes("123**7890")'));
  await click('.zone .account[data-index="2"] [data-action=edit]');
  assert.equal(action,undefined);
  await checkDialog('#accountEditor[open]',460);
  const outside = await center('#modern nav [data-action=accounts]');
  await mouse(await center('#accountEditor input[name=qq]'),outside);
  assert.ok(await js('document.querySelector("#accountEditor[open]") && document.activeElement.name==="qq"'));
  await mouse(await center('#accountEditor header'));
  assert.ok(await js('!!document.querySelector("#accountEditor[open]")'));
  await mouse(await center('#accountEditor input[name=windowName]'),outside);
  assert.ok(await js('document.activeElement.name==="windowName"'));
  await shot('launcher-edit');
  await js('document.querySelector("#accountEditor input[name=windowName]").value="已修改"');
  await click('#accountEditor [type=submit]');
  assert.equal(context.accounts[2].windowName,'已修改');
  await click('.accounts [data-action=add]');
  await checkDialog('#accountEditor[open]',460);
  assert.equal(await js('document.activeElement.name'),'qq');
  await shot('launcher-add');
  await mouse(outside);
  assert.ok(await js('!document.querySelector("#accountEditor")'));
  await click('.accounts [data-action=add]');
  await key('Escape');
  assert.ok(await js('!document.querySelector("#accountEditor")'));
  assert.equal(action,undefined);
  await click('#modern [data-action=order]');
  await click('#allAccounts');
  assert.equal(context.accounts.filter(a => a.launchAll).length,4);
  await reorder(0,1);
  assert.equal(context.accounts[0].id,'1');
  await click('#modern .list [data-action=enter]');
  assert.equal(action.id,'1');
  context.accountUsage.enter({},context.accounts[3]);
  context.accounts[3].roleZone = context.accounts[3].lastZoneId;
  context.accounts[3].roleName = '自动名❤️';
  wc.send('accounts-changed');
  await wait(120);
  assert.equal(await js('document.querySelector("#commonAccounts strong").textContent'),'<测试>');
  context.accounts[3].windowName = '';
  wc.send('accounts-changed');
  await wait(120);
  assert.equal(await js('document.querySelector("#commonAccounts strong").textContent'),'自动名❤️');
  await click('#commonAccounts [data-action=enter]');
  assert.equal(action.id,'3');
  assert.equal(orderIds(),'1,0,2,3');
  assert.deepStrictEqual(await center('#modern .multi'),multiPoint);
  await mouse(multiPoint);
  assert.equal(action.action,'multi');
  await click('#modern [data-action=settings]');
  await wait(300);
  await shot('launcher-settings');
  assert.ok(await js('document.body.dataset.page==="settings" && !document.querySelector("#sheetMask.open") && sheet.offsetHeight>400'));
  assert.ok(await js(`Array.from(document.querySelectorAll(".classic-entry")).every(el => !el.offsetHeight)
    && parseFloat(getComputedStyle(sheet).paddingLeft) >= 16
    && !document.querySelector('#secShortcuts + .sheet-group .row button:last-child').offsetHeight`));
  await click('#settingSections button:nth-child(3)');
  await shot('launcher-display');
  await mouse(await center('[aria-controls="qualitySel-options"]'));
  assert.ok(await js('!!document.querySelector("#qualitySel-options.open .active")'));
  await shot('launcher-quality');
  await key('Escape');
  assert.ok(await js('Math.abs(document.querySelectorAll("#sheet .sec-title")[2].getBoundingClientRect().top - document.querySelector("#sheet .sheet-body").getBoundingClientRect().top - 8) < 2'));
  await click('#settingSections button:last-child');
  assert.ok(await js('document.querySelector("#sheet .sheet-body").scrollTop>0'));
  assert.ok(await js('document.querySelectorAll("#sheet #shortcutList .editable").length>1'));
  await shot('launcher-shortcuts');
  await click('#sheet .sc-key.editable');
  assert.ok(await js('shortcutCaptureId && document.querySelector("#sheet .sc-key.editable").textContent.includes("按下")'));
  await js('document.querySelectorAll("#sheet .sc-key.editable")[1].click()');
  assert.ok(await js('document.querySelectorAll("#sheet .sc-key.editable")[1].textContent.includes("按下")'));
  await key('Escape');
  assert.equal(await js('shortcutCaptureId'),'');
  await click('#sheet .sc-key.editable');
  await click('#settingSections button:first-child');
  assert.equal(await js('shortcutCaptureId'),'');
  wc.send('open-settings','shortcuts');
  await wait(150);
  assert.ok(await js('!shortcutSheet.classList.contains("open") && document.querySelector("#secShortcuts").getBoundingClientRect().top < 250'));
  await click('#modern [data-action=home]');
  await wait(300);
  await click('#modern [data-action=classic]');
  const classicScenes = new Set();
  for (const theme of await js('Object.keys(THEMES).filter(key => !THEMES[key].event)')) {
    wc.send('theme-changed', theme);
    await wait(screenshots ? 170 : 50);
    const image = await js(`(async () => {
      const art = document.querySelector('.classic-scene');
      const box = art.getBoundingClientRect();
      const css = getComputedStyle(art);
      if (box.height < 150 || css.pointerEvents !== 'none' ||
          box.top < art.previousElementSibling.getBoundingClientRect().bottom - 1 ||
          box.bottom > art.nextElementSibling.getBoundingClientRect().top + 1) return '';
      const img = new Image();
      img.src = css.backgroundImage.slice(5,-2);
      await img.decode();
      return img.src;
    })()`);
    assert.ok(image, 'Classic scenery must fit: ' + theme);
    classicScenes.add(image);
    await shot('classic-' + theme);
  }
  assert.equal(classicScenes.size,10);
  wc.send('theme-changed','mint');
  await wait(120);
  await shot('launcher-classic');
  assert.ok(await js('document.querySelector(".tb-actions #useModern").offsetWidth > 0'));
  assert.ok(await js(`document.querySelector(".titlebar #btnDebug").offsetWidth > 0 &&
    document.querySelector("#modern footer [data-action=debug]").offsetWidth === 0 &&
    document.querySelector("#helpCard").offsetWidth <= 320 && document.querySelector("#banCard").offsetWidth <= 350`));
  await click('#btnDebug');
  assert.equal(debugOpens,2);
  await click('#btnAnnouncement');
  assert.equal(await js('document.querySelector("#noticeBody .news-type").textContent'),'版本更新');
  await js('closeNotice()');
  assert.equal(config.launcherLayout,'classic');
  assert.equal(await js('document.querySelector("#gameEntrySel").value'),'official');
  wc.send('theme-changed','newyear','newyear');
  await wait(320);
  await js(`Promise.all([noticeCard, noticeMask].flatMap(el =>
    el.getAnimations().map(animation => animation.finished))).then(() => true)`);
  assert.equal(await js('getComputedStyle(noticeCard).opacity'), '0');
  await wait(150);
  await shot('classic-newyear');
  assert.ok(await js(`getComputedStyle(document.querySelector('.classic-scene')).opacity === '1'
    && getComputedStyle(document.querySelector('.classic-scene')).backgroundImage.includes('XII')`));
  wc.send('theme-changed','spring','spring');
  await wait(260);
  await shot('classic-spring');
  assert.ok(await js(`getComputedStyle(document.querySelector('.classic-scene')).backgroundImage.includes('ellipse')`));
  wc.send('theme-changed','newyear','newyear');
  await wait(150);
  const classicBan = '#btnBanPanel';
  await mouse(await center(classicBan));
  await wait(220);
  await shot('classic-ban');
  assert.equal(await js('document.activeElement.id'), 'banTarget');
  await click('#banTabUnban');
  await click('#banSubmit');
  assert.ok(await js(`(() => {
    const card = document.getElementById('banCard');
    const row = card.querySelector('.ban-contact-row');
    return card.scrollWidth <= card.clientWidth && card.scrollHeight <= card.clientHeight + 1
      && row.scrollWidth <= row.clientWidth && card.querySelector('#banMsg.err')
      && card.querySelector('#banHint').textContent.includes('一致')
      && card.querySelector('#banReasonLabel').textContent.includes('可选');
  })()`));
  await shot('classic-unban');
  await key('Escape');
  assert.ok(await js(`document.activeElement === document.querySelector('${classicBan}')`));
  await click('#btnSettings');
  await wait(350);
  await shot('classic-newyear-settings');
  assert.ok(await js(`(() => {
    const offer = document.getElementById('activityChoice');
    const grid = document.getElementById('themeGrid');
    const badges = Array.from(grid.children, el => getComputedStyle(el,'::before').backgroundImage);
    return offer.offsetHeight > 0 && offer.scrollWidth <= offer.clientWidth
      && offer.getBoundingClientRect().top >= document.querySelector('#sheet .sheet-body').getBoundingClientRect().top
      && grid.getBoundingClientRect().bottom < innerHeight
      && offer.getBoundingClientRect().bottom < grid.getBoundingClientRect().top
      && getComputedStyle(offer,'::before').backgroundImage !== 'none'
      && new Set(badges).size === 10 && !badges.includes('none');
  })()`));
  wc.send('theme-changed','spring','spring');
  await wait(200);
  assert.equal(await js(`document.querySelector('#activityChoice strong').textContent`),'新年 · 木叶灯市');
  assert.ok(await js(`getComputedStyle(document.querySelector('#activityChoice'),'::before').backgroundImage.includes('ellipse')`));
  await shot('classic-spring-settings');
  wc.send('theme-changed','mint','');
  await wait(120);
  assert.ok(await js('document.querySelector("#activityChoice").hidden'));
  assert.ok(await js('!!document.querySelector("#shortcutSheet #shortcutList .editable")'));
  assert.ok(await js('sheet.classList.contains("open") && document.querySelector(".classic-entry").offsetHeight>0'));
  await click('#btnSheetClose');
  assert.equal(win.getContentSize()[0],360);
  await click('#useModern');
  assert.equal(config.launcherLayout,'modern');
  assert.ok(win.getContentSize()[0]>360);
  assert.equal(await js('document.querySelector(".titlebar #btnDebug").offsetWidth'),0);
  const palettes = new Set();
  const scenes = new Set();
  const scene = () => js('getComputedStyle(document.querySelector(".rail-scene")).backgroundImage');
  const checkScene = async () => assert.ok(await js(`(async () => {
    const art = document.querySelector('.rail-scene');
    const image = new Image();
    image.src = getComputedStyle(art).backgroundImage.slice(5,-2);
    await image.decode();
    const box = art.getBoundingClientRect();
    return box.height > 0 && box.top >= art.previousElementSibling.getBoundingClientRect().bottom - 1
      && box.bottom <= art.nextElementSibling.getBoundingClientRect().top + 1
      && art.parentElement.scrollWidth <= art.parentElement.clientWidth;
  })()`), 'Rail art must decode and fit between navigation and actions');
  for (const key of await js('Object.keys(THEMES).filter(key => !THEMES[key].event)')) {
    wc.send('theme-changed',key);
    await wait(screenshots ? 200 : 50);
    await checkScene();
    scenes.add(await scene());
    palettes.add(await js('["#modern aside","#modern",".launch"].map(s=>getComputedStyle(document.querySelector(s)).backgroundColor).join(":")'));
    await shot('theme-' + key);
  }
  assert.equal(scenes.size,10);
  assert.equal(palettes.size,10);
  assert.equal(await js('getComputedStyle(document.querySelector(".launch")).backgroundImage'), 'none');
  assert.equal(await js('document.querySelectorAll(".hero .launch svg").length'), 1);
  assert.ok(await js(`Array.from(document.querySelectorAll("#themeGrid .theme-card")).every(x =>
    x.tagName === "BUTTON" && !!x.getAttribute("aria-label") && !!x.getAttribute("aria-pressed"))`));
  assert.equal(await js('document.querySelectorAll("#themeGrid .theme-card[aria-pressed=true]").length'),1);
  assert.ok(await js('document.querySelector("#activityChoice").hidden'));
  push({bannerId:'konoha-01'});
  await wait(350);
  push({eventKey:'newyear:100'});
  await wait(450);
  assert.equal(config.theme,'newyear');
  assert.equal(await bannerId(),'new-year-01');
  assert.equal(config.bannerId,'konoha-01');
  await checkScene();
  assert.ok(!scenes.has(await scene()));
  assert.ok(await js(`['.titlebar', '.rail-scene'].every((s,i) => {
    const style = getComputedStyle(document.querySelector(s), i ? '::after' : '::before');
    return style.pointerEvents === 'none' && style.animationIterationCount === '1'
      && (matchMedia('(prefers-reduced-motion: reduce)').matches
        ? style.animationName === 'none' : style.animationName.startsWith('midnight-'));
  })`), 'Midnight effects must finish, ignore clicks and respect reduced motion');
  await shot('event-home');
  wc.setZoomFactor(originalZoom * 1.2);
  await wait(120);
  await checkHome();
  await checkScene();
  await shot('event-compact');
  wc.setZoomFactor(originalZoom);
  await wait(120);
  await click('#modern nav [data-action=accounts]');
  await shot('event-accounts');
  await click('#modern nav [data-action=mini]');
  assert.ok(await js(`window.testMiniArt === getComputedStyle(document.querySelector('.mini'), '::before').backgroundImage`));
  await shot('event-mini');
  await click('#modern nav [data-action=settings]');
  await js('document.querySelector("#sheet .sheet-body").scrollTop=0');
  await wait(250);
  async function checkThemePicker(active) {
    assert.ok(await js(`(() => {
      const offer = document.getElementById('activityChoice');
      const grid = document.getElementById('themeGrid');
      const rect = el => el.getBoundingClientRect();
      const [tag, name] = Array.from(offer.children, rect);
      const banner = rect(offer);
      const cards = Array.from(grid.children, rect);
      // Electron may round CSS dimensions to fractional pixels at non-integer zoom.
      return Math.abs(banner.height - 56) < 1 && banner.bottom < rect(grid).top
        && offer.getAttribute('aria-pressed') === '${active}'
        && getComputedStyle(offer, '::after').content.includes('✓') === ${active}
        && tag.left >= banner.left && tag.right < name.left && name.right < banner.right - 40
        && Math.abs(tag.top + tag.height / 2 - name.top - name.height / 2) < 1
        && tag.top >= banner.top && name.bottom <= banner.bottom
        && grid.querySelectorAll('[aria-pressed=true]').length === ${active ? 0 : 1}
        && cards.length === 10 && cards[4].top === cards[0].top && cards[5].top > cards[0].bottom
        && cards[9].right <= rect(grid).right + 1;
    })()`), 'Activity label, title, checkmark and regular themes must not overlap');
  }
  await checkThemePicker(true);
  assert.ok(await js(`getComputedStyle(document.querySelector('#sheet .sec-title'), '::before').flexBasis === 'auto'`),
    'Snow crystal should not be squeezed to the regular 4px marker');
  await shot('event-settings');
  await click('#themeGrid [data-theme=mint]');
  assert.ok(scenes.has(await scene()));
  assert.equal(await js(`getComputedStyle(document.querySelector('.rail-scene'), '::after').animationName`),'none');
  await checkThemePicker(false);
  await shot('event-settings-mint');
  wc.setZoomFactor(originalZoom * 1.2);
  await wait(120);
  await shot('event-settings-compact');
  await checkThemePicker(false);
  wc.setZoomFactor(originalZoom);
  await wait(120);
  await click('#themeGrid [data-theme=sky]');
  push({eventKey:'newyear:100'});
  await wait(400);
  assert.equal(await bannerId(),'konoha-01');
  assert.equal(config.theme,'sky');
  await click('#activityChoice');
  assert.equal(config.theme,'newyear');
  await click('#themeGrid [data-theme=night]');
  context.receiveTheme('newyear:100');
  assert.equal(config.theme,'night');
  context.receiveTheme('newyear:101');
  assert.equal(config.theme,'newyear');
  push({eventKey:'spring:102'});
  for (let i=0;i<40 && await bannerId()!=='spring-01';i++) await wait(50);
  assert.equal(config.theme,'spring');
  assert.equal(await bannerId(),'spring-01');
  assert.equal(config.bannerId,'konoha-01');
  assert.ok(context.getThemeColors().spring);
  await checkThemePicker(true);
  assert.ok(await js(`getComputedStyle(document.querySelector('#activityChoice'),'::before').backgroundImage.includes('ellipse')`));
  await shot('spring-settings');
  await click('#themeGrid [data-theme=night]');
  context.receiveTheme('spring:102');
  assert.equal(config.theme,'night');
  await click('#activityChoice');
  assert.equal(config.theme,'spring');
  await click('#modern nav [data-action=home]');
  await wait(450);
  await checkHome();
  await checkScene();
  await shot('spring-home');
  wc.setZoomFactor(originalZoom * 1.2);
  await wait(180);
  await checkHome();
  await shot('spring-compact');
  wc.setZoomFactor(originalZoom);
  await click('#modern nav [data-action=settings]');
  context.receiveTheme('none:103');
  context.receiveTheme('newyear:101');
  context.receiveTheme('unknown:103');
  await wait(150);
  assert.equal(config.theme,'night');
  assert.ok(await js('document.querySelector("#activityChoice").hidden'));
  await click('#modern nav [data-action=home]');
  wc.send('theme-changed','night');
  context.accounts = [];
  wc.send('accounts-changed');
  await wait(200);
  assert.ok(await js('document.querySelector("#modern.dark .multi").disabled'));
  assert.ok(await js(`getComputedStyle(document.querySelector(".hero h1")).color
    .match(/\\d+/g).every(channel => Number(channel) > 200)`));
  await checkHome();
  await shot('launcher-night');
  assert.ok(await js('document.querySelector("#commonAccounts [data-action=add]") !== null'));
  const originalWc = wc.id;
  let pageLoads = 0;
  win.webContents.on('did-start-loading', () => { pageLoads++; });
  win.close();
  await wait(150);
  assert.equal(win.isDestroyed(), false);
  assert.equal(win.isVisible(), false);
  assert.equal(context.launcherWindow, win);
  const started = Date.now();
  assert.equal(context.showLauncherWindow(), win);
  assert.equal(win.isVisible(), true);
  const reopenMs = Date.now() - started;
  await wait(120);
  assert.equal(win.webContents.id, originalWc);
  assert.equal(pageLoads, 0);
  assert.equal(await js('document.querySelector(".hero").dataset.bannerId'), 'konoha-01');
  console.log('INFO tray restore ms:', reopenMs);
  await click('#modern [data-action=classic]');
  win.destroy();
  vm.runInNewContext('createLauncherWindow()', context);
  const reopened = context.launcherWindow;
  await firstShow(reopened);
  assert.equal(reopened.getContentSize()[0],360);
  assert.ok(await reopened.webContents.executeJavaScript('document.querySelector("#modern").hidden'));
  reopened.destroy();
  config.launcherLayout = 'modern';
  offline = true;
  config.bannerId = 'new-year-01'; // A legacy regular banner must not expose seasonal artwork offline.
  vm.runInNewContext('createLauncherWindow()', context);
  const cached = context.launcherWindow;
  await firstShow(cached);
  assert.equal(await cached.webContents.executeJavaScript('document.querySelector(".hero").dataset.bannerId'), 'konoha-01');
  context.isQuitting = true;
  cached.close();
  await wait(100);
  assert.equal(cached.isDestroyed(), true);
  assert.equal(context.launcherWindow, null);
  context.isQuitting = false;
  // Rehydrate saved preferences in a new context with no launcher window.
  const restart = saved => {
    const state = {
      config: JSON.parse(JSON.stringify(saved)), currentTheme: 'mint',
      saveConfig: () => { state.config.theme = state.currentTheme; },
      log: noop, launcherWindow: null, gameWindows: [], aoyiManagerWindow: null,
      debugCenter: {refreshTheme: noop}
    };
    vm.runInNewContext([
      extract(/const THEMES = \{[\s\S]*?\n\};/),
      extract(/const THEME_ALIAS = .*?;/),
      ...functions.map(name => extract(new RegExp('function '+name+'\\([\\s\\S]*?\\n\\}'))),
      extract(/currentTheme = normalizeTheme\(config.theme\);[\s\S]*?\n      \}/)
    ].join('\n'), state);
    return state;
  };
  const manual = restart({theme:'sky', regularTheme:'sky', eventKey:'newyear:201'});
  manual.receiveTheme('newyear:201');
  assert.equal(manual.currentTheme,'sky');
  assert.equal(manual.availableTheme(),'newyear');
  manual.receiveTheme('newyear:202');
  const active = restart(manual.config);
  assert.equal(active.currentTheme,'newyear');
  assert.equal(active.getThemeColors().newyear,true);
  active.receiveTheme('none:203');
  assert.equal(active.currentTheme,'sky');
  assert.equal(active.availableTheme(),'');
  const firstDelivery = restart({theme:'night'});
  firstDelivery.receiveTheme('newyear:204');
  assert.equal(firstDelivery.config.theme,'newyear');
  assert.equal(firstDelivery.config.regularTheme,'night');
  context.fs = {
    ...fs,
    readFileSync(file, encoding) {
      if (file.endsWith('launcher-modern.css')) throw new Error('模拟资源缺失');
      return fs.readFileSync(file, encoding);
    }
  };
  vm.runInNewContext('createLauncherWindow()', context);
  const fallback = context.launcherWindow;
  await firstShow(fallback);
  assert.equal(fallback.getContentSize()[0],360);
  assert.equal(await fallback.webContents.executeJavaScript('document.querySelectorAll(".game-card").length'),2);
  console.log('PASS launcher-layout-test');
}
app.whenReady().then(run).then(()=>app.exit(0),e=>{console.error(String(e.stack).slice(0,650)); app.exit(1);});
setTimeout(()=>app.exit(2),screenshots ? 45000 : 30000);
