// Electron 11: electron tools/admin-layout-test.js [--screenshots | --serve]
// Serve the unmodified single HTML file. Never load the server app or its storage.
'use strict';

const { app, BrowserWindow, nativeImage } = require('electron');
const assert = require('assert').strict;
const fs = require('fs');
const http = require('http');
const path = require('path');

const root = path.resolve(__dirname, '..');
const html = path.join(root, 'server-app', 'index.html');
const images = path.join(root, 'images');
const gallery = require(path.join(images, 'banners.json'));
const holidays = { newyear: 'new-year-01', spring: 'spring-01' };
const eventSchedule = require('../server-app/event-schedule');
const items = gallery.items;
const preview = require('../server-app/banner-preview')(nativeImage, (res, code) => {
  res.writeHead(code);
  res.end();
});
const serve = process.argv.includes('--serve');
const screenshots = process.argv.includes('--screenshots');
const output = path.join(root, '.comate');
const sizes = [[1864, 1031], [1100, 700], [960, 600], [920, 720], [720, 550]];
// 北京已跨日，UTC 仍在前一天；模拟页交互预览则跟随真实时钟。
const eventNow = serve ? Date.now() : Date.UTC(2026, 11, 29, 16, 1);
const day = offset => new Date(eventNow + 8 * 3600000 + offset * 86400000).toISOString().slice(0, 10);

app.on('window-all-closed', () => {}); // The next size gets a fresh window.
app.commandLine.appendSwitch('force-device-scale-factor', '1');

function fixtures() {
  const now = Date.UTC(2026, 11, 29, 8);
  const recent = Array.from({ length: 20 }, (_, i) => ({
    ts: now - (19 - i) * 600000, uniqueClients: 320 + i,
    fire: { actual: 740 + 3 * i }, mini: { actual: 35 + i }
  }));
  const uin = '900000001';
  return {
    recent, bannerId: gallery.defaultId, eventKey: 'newyear:' + now,
    schedules: [
      { eventId: 'newyear', start: day(2), end: day(4) },
      { eventId: 'spring', start: day(37), end: day(43) }
    ],
    scheduleVersion: 0, scheduledEventId: '', eventPosts: [],
    announcements: ['维护时间说明', '新版功能介绍', '迎新活动预告', '快捷键指南'].map((title, i) => ({
      id: `demo-${i}`, title, type: ['notice', 'update', 'event', 'guide'][i],
      content: '本条为管理页布局预览数据，不会对外发布。', createdAt: now - i * 3600000, enabled: i !== 3
    })),
    entries: [
      { uin, reason: '模拟违规记录', expiresAt: 0, enabled: true },
      { uin: '900000002', reason: '已停用的示例', expiresAt: 0, enabled: false }
    ],
    requests: [{ uin, type: 'unban', reason: '模拟复核申请', status: 'pending', createdAt: now,
      contactType: 'qq', contactValue: uin }],
    logs: [{ uin, action: 'ban', reason: '模拟违规记录', operatorName: '演示管理员', createdAt: now }],
    mail: { host: 'smtp.example.invalid', port: 465, secure: true, username: 'demo@example.invalid',
      to: 'review@example.invalid', fallbackTo: 'backup@example.invalid', passwordSet: false }
  };
}

// All changes live only in this fixture. No cookies, login credentials, SMTP or forwarding.
function api(method, route, data, body, port) {
  const { recent, entries, announcements, requests, logs, mail } = data;
  switch (`${method} ${route}`) {
    case 'GET /api/admin/session': return { authed: true, local: true, setupRequired: false };
    case 'GET /api/overview':
      return { running: true, port, recent, clients: 339, active10m: { clients: 412 },
        fire: { actual: 797 }, mini: { actual: 54 }, blocked: entries.filter(e => e.enabled).length,
        blocklistVersion: 12 };
    case 'GET /api/admin/announcements': return { announcements };
    case 'POST /api/admin/announcements': {
      const { id, title, content, type, enabled } = body;
      const item = { id: id || `demo-${Date.now()}`, title, content, type, enabled, createdAt: Date.now() };
      data.announcements = [item, ...announcements.filter(a => a.id !== item.id)];
      return { announcement: item };
    }
    case 'POST /api/admin/announcements/delete':
      data.announcements = announcements.filter(a => a.id !== body.id);
      return {};
    case 'GET /api/admin/blocklist': return { entries, version: 12 };
    case 'POST /api/admin/blocklist':
      data.entries = [body, ...entries.filter(e => e.uin !== body.uin)];
      return {};
    case 'POST /api/admin/blocklist/delete':
      data.entries = entries.filter(e => e.uin !== body.uin);
      return {};
    case 'GET /api/admin/banrequests': return { requests };
    case 'GET /api/admin/banlogs': return { logs };
    case 'GET /api/admin/mail': return { mail: { ...mail, publicUrl: `http://127.0.0.1:${port}` } };
    case 'GET /api/admin/banners': return { items, bannerId: data.bannerId, eventKey: data.eventKey };
    case 'POST /api/admin/banners':
      if (!items.some(i => i.id === body.bannerId && !i.eventId)) return { ok: false, error: '不可选主图' };
      data.bannerId = body.bannerId;
      return { bannerId: data.bannerId };
    case 'GET /api/admin/event':
    case 'POST /api/admin/event': {
      if (method === 'POST') {
        data.eventPosts.push(body);
        const result = eventSchedule.change(data, body, serve ? Date.now() : eventNow);
        if (result.error) return { ok: false, error: result.error };
        Object.assign(data, result.patch);
      }
      const { eventKey, schedules, scheduleVersion } = data;
      return { eventKey, schedules, scheduleVersion };
    }
    default: return null;
  }
}

let data = fixtures();
const server = http.createServer(async (req, res) => {
  function send(status, type, value) {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(value);
  }
  const json = (status, value) => send(status, 'application/json; charset=utf-8', JSON.stringify(value));
  try {
    const port = server.address().port;
    const origin = `http://127.0.0.1:${port}`;
    const url = new URL(req.url, origin);
    if (req.headers.host !== `127.0.0.1:${port}` || (req.headers.origin && req.headers.origin !== origin)) {
      return json(403, { ok: false });
    }
    if (req.method === 'GET' && ['/', '/admin', '/admin/'].includes(url.pathname)) {
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'");
      return send(200, 'text/html; charset=utf-8', fs.readFileSync(html));
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/banner-preview') {
      const item = items.find(entry => entry.id === url.searchParams.get('id'));
      if (!item) return json(404, { ok:false });
      return await preview(req, res, path.join(images, item.file));
    }
    let text = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 256 * 1024) return json(413, { ok: false });
    }
    const result = api(req.method, url.pathname, data, text ? JSON.parse(text) : {}, port);
    if (!result) return json(404, { ok: false, error: '未模拟此接口' });
    json(200, { ok: true, ...result });
  } catch (err) {
    console.error(err.message);
    json(500, { ok: false, error: '模拟请求失败' });
  }
});

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(label, check) {
  const deadline = Date.now() + 5000;
  do {
    if (await check()) return;
    await delay(40);
  } while (Date.now() < deadline);
  throw new Error(`等待超时：${label}`);
}

// Runs in the renderer. Check scroll containers as well as the viewport: overflow:hidden
// on the outer page must not mask a clipped table or inaccessible pager.
function overviewLayout() {
  const rows = [...document.querySelectorAll('#ovRecent tr')].filter(row => row.offsetHeight);
  const next = document.querySelector('#ovNext');
  const issues = [];
  const containers = new Set([document.documentElement, document.body]);
  for (const el of [...rows, next]) {
    if (!el || !el.offsetHeight) continue;
    const r = el.getBoundingClientRect();
    if (r.top < -1 || r.left < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) {
      issues.push(`${el.id || el.tagName} 超出视口`);
    }
    for (let p = el.parentElement; p; p = p.parentElement) containers.add(p);
  }
  for (const el of containers) {
    const dx = el.scrollWidth - el.clientWidth;
    const dy = el.scrollHeight - el.clientHeight;
    if (el.clientWidth && el.clientHeight && (dx > 1 || dy > 1 || el.scrollTop || el.scrollLeft)) {
      issues.push(`${el.id || el.className || el.tagName} 溢出 ${dx}×${dy}`);
    }
  }
  return { issues, clients: rows.map(row => Number(row.cells[1].textContent.trim())) };
}

async function testWindow(url, width, height) {
  const size = `${width}x${height}`;
  data = fixtures();
  const win = new BrowserWindow({
    width, height, useContentSize: true, frame: false, enableLargerThanScreen: true, show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, partition: `admin-test-${size}`,
      backgroundThrottling: false, disableDialogs: true }
  });
  const wc = win.webContents;
  const js = (fn, ...args) => wc.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const settle = () => js(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
  const visible = selector => js(s => {
    const el = document.querySelector(s);
    return !!(el && el.offsetHeight && getComputedStyle(el).visibility === 'visible');
  }, selector);
  const waitVisible = selector => until(selector, () => visible(selector));
  async function shot(name) {
    if (!screenshots) return;
    await settle();
    const image = await wc.capturePage();
    assert(!image.isEmpty(), `${name} 截图为空`);
    fs.writeFileSync(path.join(output, `admin-${size}-${name}.png`), image.toPNG());
  }
  async function center(selector) {
    await waitVisible(selector);
    await settle();
    const point = await js(s => {
      const el = document.querySelector(s);
      const r = el.getBoundingClientRect();
      const x = Math.floor(r.left + r.width / 2), y = Math.floor(r.top + r.height / 2);
      return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    }, selector);
    assert(point, `${selector} 被遮挡或不在视口内`);
    return point;
  }
  const mouse = (type, point, modifiers = []) => wc.sendInputEvent({
    type, ...point, button: 'left', clickCount: 1, modifiers
  });
  async function click(selector) {
    const point = await center(selector);
    mouse('mouseMove', point);
    mouse('mouseDown', point);
    mouse('mouseUp', point);
    await settle();
  }
  async function navigate(page) {
    await click(`.nav-item[data-page="${page}"]`);
    await waitVisible(`#page-${page}`);
  }
  async function escape(dialog) {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await until(`Esc 关闭 ${dialog}`, () => js(s => !document.querySelector(s).open, dialog));
  }
  async function fill(selector, value) {
    await click(selector);
    await wc.insertText(value);
    await until(`输入 ${selector}`, () => js((s, v) => document.querySelector(s).value === v, selector, value));
  }

  async function overview() {
    await navigate('overview');
    await until('概览快照', () => visible('#ovRecent tr td:nth-child(2)'));
    const expected = data.recent.map(r => r.uniqueClients);
    const seen = new Set();
    while (seen.size < expected.length) {
      await settle();
      const { issues, clients } = await js(overviewLayout);
      assert.deepEqual(issues, [], `概览应无滚动：${issues.join('；')}`);
      assert(clients.length > 0 && clients.length < expected.length, '20 条快照必须分页');
      if (!seen.size) await shot('overview');
      for (const id of clients) {
        assert(expected.includes(id) && !seen.has(id), `概览记录错误或重复：${id}`);
        seen.add(id);
      }
      if (seen.size === expected.length) break;
      await waitVisible('#ovNext:enabled');
      await click('#ovNext');
      await until('#ovNext 翻页', async () => {
        const next = await js(overviewLayout);
        return next.clients.length && next.clients[0] !== clients[0];
      });
    }
    await shot('overview-last');
  }

  const ann = 'dialog#annDialog';
  async function newAnnouncement() {
    await click('#annNew');
    await waitVisible(`${ann}[open] #annTitle`);
    await waitVisible(`${ann}[open] #annContent`);
    await settle();
  }
  async function announcements() {
    await navigate('announcements');
    await waitVisible('#annRows tr td:nth-child(2)');
    await shot('announcements');
    await newAnnouncement();
    const outside = await js(() => {
      const r = document.querySelector('#annDialog').getBoundingClientRect();
      return [{ x: 4, y: 4 }, { x: innerWidth - 5, y: innerHeight - 5 }]
        .find(p => p.x < r.left || p.x >= r.right || p.y < r.top || p.y >= r.bottom);
    });
    assert(outside, '资讯弹窗应留出遮罩');
    for (const field of ['#annTitle', '#annContent']) {
      const start = await center(`${ann} ${field}`);
      mouse('mouseMove', start);
      mouse('mouseDown', start);
      await settle();
      assert(await js(s => document.activeElement.matches(s), field), `${field} 未收到按下事件`);
      mouse('mouseMove', outside, ['leftButtonDown']);
      await settle();
      mouse('mouseUp', outside);
      await settle();
      assert(await visible(`${ann}[open]`), `${field} 拖到遮罩松开不应关闭`);
    }
    mouse('mouseDown', outside);
    await settle();
    assert(await visible(`${ann}[open]`), '遮罩只按下尚未松开时不应关闭');
    mouse('mouseUp', outside);
    await until('点击遮罩关闭资讯弹窗', () => js(() => !document.querySelector('#annDialog').open));
    await newAnnouncement();
    await escape(ann);
    await newAnnouncement();
    const title = '布局回归测试公告', content = '这是仅用于本地预览的模拟正文。';
    await fill('#annTitle', title);
    await fill('#annContent', content);
    await shot('ann-dialog');
    await click('#annSave');
    await until('资讯 POST 到模拟接口', () => data.announcements[0].title === title);
    assert.equal(data.announcements[0].content, content);
    await until('保存后关闭并刷新资讯列表', () => js(t =>
      !document.querySelector('#annDialog').open && document.querySelector('#annRows').textContent.includes(t), title));
  }

  async function bans() {
    const block = 'dialog#blockDialog';
    const entry = data.entries[0];
    await navigate('ban');
    const edit = `#blockRows [data-edit="${entry.uin}"]`;
    await waitVisible(edit);
    await shot('ban');
    await click('#blockNew');
    await waitVisible(`${block}[open] #blockUin:enabled`);
    await waitVisible(`${block}[open] #blockReason`);
    await fill('#blockUin', '900000003');
    await fill('#blockReason', '模拟新增封禁');
    await shot('block-dialog');
    await escape(block);
    await click(edit);
    await waitVisible(`${block}[open] #blockReason`);
    assert.deepEqual(await js(() => ['#blockUin', '#blockReason'].map(s => document.querySelector(s).value)),
      [entry.uin, entry.reason], '编辑封禁应回填已有记录');
    await shot('block-edit');
    await escape(block);
    for (const [tab, rows] of [['requests', 'reqRows'], ['logs', 'logRows']]) {
      await click(`[data-bantab="${tab}"]`);
      await waitVisible(`#${rows} tr td:nth-child(2)`);
      await shot(`ban-${tab}`);
    }
  }

  const eventDeferred = async () => assert(await js(() => {
    const images = [...document.querySelectorAll('#page-event img')];
    return images.length === 2 && images.every(img => !img.hasAttribute('src'));
  }), '进入活动页之前两张主题图均不应设置 src');

  async function jumpToTheme(id) {
    const selector = `#bannerGallery [data-event="${id}"]`;
    await waitVisible(selector);
    await js(s => document.querySelector(s).scrollIntoView({ block: 'center' }), selector);
    await click(selector);
    await waitVisible('#page-event #eventRefresh:enabled');
    assert.equal(await js(() => document.activeElement.id), 'theme-' + id, '节日图应定位到对应主题');
  }

  async function banners() {
    await js(now => { Date.now = () => now; }, eventNow);
    await navigate('banners');
    await until('主图 JPEG 预览', () => js(id => {
      const imgs = [...document.querySelectorAll('#bannerGallery img')];
      return imgs.some(img => new URL(img.src, location.href).searchParams.get('id') === id) &&
        imgs.every(img => img.complete && img.naturalWidth > 0);
    }, data.bannerId));
    for (const [id, bannerId] of Object.entries(holidays)) {
      assert(await js((id, bannerId) => {
        const card = document.querySelector(`#bannerGallery [data-event="${id}"]`).closest('article');
        return !card.querySelector('[data-banner]') &&
          new URL(card.querySelector('img').src).searchParams.get('id') === bannerId &&
          card.textContent.includes(id === 'newyear' ? '发放中' : '未发放') && card.textContent.includes('待发放');
      }, id, bannerId), `${id} 节日图应独立展示发放与排期，不能设为普通主图`);
    }
    await shot('banners');
    await eventDeferred();
    await jumpToTheme('spring');
    await until('加载两张活动预览', () => js(ids => Object.entries(ids).every(([id, bannerId]) => {
      const img = document.querySelector(`#theme-${id} img`);
      return img.complete && img.naturalWidth > 0 && new URL(img.src).searchParams.get('id') === bannerId;
    }), holidays));
    assert.equal(await js(() => !!document.querySelector('#page-event [data-banner]')), false);
    assert.deepEqual(await js(() => [...document.querySelectorAll('#page-event input')].map(el => el.value)),
      [day(2), day(4), day(37), day(43)], '两张卡分别回填各自排期');
    const issues = await js(() => {
      const content = document.querySelector('.content');
      const issues = [];
      if (content.scrollWidth > content.clientWidth || content.scrollTop) issues.push('内容区滚动');
      for (const el of document.querySelectorAll('#page-event img, #page-event .tag, #page-event input, #page-event button')) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || r.top < content.getBoundingClientRect().top - 1 || r.bottom > innerHeight + 1 ||
            r.left < 0 || r.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1) issues.push(el.id);
      }
      return issues;
    });
    assert.deepEqual(issues, [], `两套预览、排期与操作应同屏且无遮挡：${issues.join('、')}`);
    await shot('event');
  }

  async function events() {
    const text = selector => js(s => document.querySelector(s).textContent, selector);
    const dates = (prefix, start, end) => js((prefix, start, end) => {
      document.getElementById(prefix + 'Start').value = start;
      document.getElementById(prefix + 'End').value = end;
    }, prefix, start, end);
    async function submit(selector, eventId, action, range = {}) {
      const count = data.eventPosts.length;
      const expected = { action, eventId, expectedKey: data.eventKey, ...range };
      if (['schedule', 'cancel'].includes(action)) expected.expectedVersion = data.scheduleVersion;
      await click(selector + ':enabled');
      await until(action, () => data.eventPosts.length > count);
      await waitVisible('#eventRefresh:enabled');
      assert.deepEqual(data.eventPosts.slice(count), [expected]);
      assert(await visible('#eventMessage.ok'), await text('#eventMessage'));
    }
    await js(() => { window.confirm = () => false; });
    await click('#eventIssue');
    await dates('spring', day(5), day(6));
    await click('#eventRefresh');
    await click('.nav-item[data-page="banners"]');
    assert(await visible('#springStart:enabled'), '放弃离开时应留在排期编辑页');
    assert.equal(await js(() => document.querySelector('#springStart').value), day(5), '取消刷新应保留未保存的日期');
    assert.equal(data.eventPosts.length, 0, '取消重新发放不应提交');
    await js(() => { window.confirm = () => true; });
    assert(await visible('#springIssue:disabled'), '不能覆盖另一手动主题');
    await submit('#eventIssue', 'newyear', 'reissue');
    await submit('#eventWithdraw', 'newyear', 'withdraw');
    await submit('#springIssue', 'spring', 'issue');
    assert.equal(await text('#springStatus'), '发放中');
    assert.equal(await text('#springPlan'), '待发放', '未来排期不阻止同主题手动发放');
    await submit('#springIssue', 'spring', 'reissue');
    await submit('#springWithdraw', 'spring', 'withdraw');

    const count = data.eventPosts.length;
    for (const [start, end, error] of [
      ['', day(4), '完整'], [day(5), day(4), '开始日期'],
      [day(-1), day(-1), '北京时间'], [day(4), day(5), '排期冲突']
    ]) {
      await dates('spring', start, end);
      await click('#springSave');
      assert((await text('#eventMessage')).includes(error), `应提示 ${error}`);
      assert.equal(data.eventPosts.length, count, '无效日期不能发送请求');
    }
    await dates('spring', day(5), day(6));
    await dates('event', day(1), day(4));
    await submit('#springSave', 'spring', 'schedule', { start: day(5), end: day(6) });
    assert.equal(data.schedules.length, 2, '同主题更改不得追加第三个时段');
    assert.equal(await js(() => document.querySelector('#eventStart').value), day(1), '保留另一主题的未保存日期');
    await submit('#eventSave', 'newyear', 'schedule', { start: day(1), end: day(4) });
    await submit('#springCancel', 'spring', 'cancel');
    assert.equal(await text('#springSave'), '保存排期');
    assert.equal(await text('#springPlan'), '未排期');
    assert(await visible('#springCancel:disabled'));
    assert.deepEqual(data.schedules, [{ eventId: 'newyear', start: day(1), end: day(4) }]);
    await dates('spring', day(0), day(0));
    await submit('#springSave', 'spring', 'schedule', { start: day(0), end: day(0) });
    assert.equal(await text('#springPlan'), '排期生效中', '北京时间当日开始且当日结束仍生效');
    assert.equal(await text('#springSave'), '更改排期');
    for (const id of ['eventIssue', 'eventWithdraw', 'springIssue', 'springWithdraw']) {
      assert(await visible(`#${id}:disabled`), `生效期间应锁定 ${id}`);
    }
    await navigate('banners');
    await waitVisible('[data-event="spring"]');
    assert(await js(() => {
      const card = id => document.querySelector(`[data-event="${id}"]`).closest('article').textContent;
      return card('spring').includes('发放中') && card('spring').includes('排期生效中') &&
        card('newyear').includes('未发放') && card('newyear').includes('待发放');
    }), '切换活动后图库状态应跟随各自主题');
    await jumpToTheme('newyear');
    await submit('#springCancel', 'spring', 'cancel');
    assert(await visible('#eventIssue:enabled'), '取消生效排期后应恢复手动操作');

    data.scheduleVersion++;
    await click('#eventCancel');
    await waitVisible('#eventMessage.err');
    assert((await text('#eventMessage')).includes('刷新'), '版本冲突应显示接口错误');
    assert(await visible('#eventSave:disabled') && await visible('#springIssue:disabled'), '状态失效时禁止继续提交');
    data.schedules.push({ eventId: 'spring', start: day(-2), end: day(-1) });
    await click('#eventRefresh');
    await waitVisible('#springIssue:enabled');
    assert.equal(await text('#springPlan'), '已结束', '已过期的时段不能显示为待发');

    if (width === 720) {
      win.setContentSize(390, 700);
      await until('窄屏浏览器尺寸', () => js(() => innerWidth === 390));
      await settle();
      assert(await js(() => {
        const content = document.querySelector('.content');
        const cards = [...document.querySelectorAll('.event-card')].map(el => el.getBoundingClientRect());
        return cards[1].top >= cards[0].bottom && content.scrollWidth <= content.clientWidth;
      }), '窄屏应切换为单列，无横向滚动');
      await js(() => document.querySelector('#springSave').scrollIntoView({ block: 'center' }));
      await click('#springSave');
      assert(await js(() => {
        const message = document.querySelector('#eventMessage.err');
        const r = message.getBoundingClientRect();
        return message.textContent.includes('北京时间') && r.top >= 0 && r.bottom <= innerHeight;
      }), '窄屏第二张卡的日期错误应在视口内可见');
    }
  }

  try {
    console.log(`管理页布局 ${size}`);
    await win.loadURL(url);
    win.show();
    win.focus();
    wc.focus();
    await waitVisible('.nav-item[data-page="overview"]');
    assert.deepEqual(await js(() => [innerWidth, innerHeight]), [width, height], '实际视口尺寸不符');
    await eventDeferred();
    await overview();
    await announcements();
    await bans();
    await navigate('settings');
    await until('模拟邮件配置', () => js(() => document.querySelector('#mailHost').value === 'smtp.example.invalid'));
    await shot('settings');
    await banners();
    await events();
  } finally {
    win.destroy();
  }
}

async function run() {
  for (const [eventId, id] of Object.entries(holidays)) {
    assert(items.some(item => item.id === id && item.eventId === eventId), `图库缺少节日主图 ${id}`);
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(serve ? 18764 : 0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}/admin`;
  if (serve) {
    console.log(`本地模拟管理页：${url} （仅合成数据，Ctrl+C 退出）`);
    return;
  }
  if (screenshots) fs.mkdirSync(output, { recursive: true });
  for (const [width, height] of sizes) await testWindow(url, width, height);
  console.log('管理页布局回归通过');
  server.close();
  app.exit(0);
}

app.whenReady().then(run).catch(err => {
  console.error(err);
  if (server.listening) server.close();
  app.exit(1);
});
