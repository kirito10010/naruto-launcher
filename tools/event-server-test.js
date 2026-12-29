// Offline: run the real handlers with an in-memory config, fake clock and no listening socket.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const server = path.resolve(__dirname, '../server-app');
const source = fs.readFileSync(path.join(server, 'main.js'), 'utf8');
const html = fs.readFileSync(path.join(server, 'index.html'), 'utf8');
const endpoint = '/api/admin/event';
const files = new Map();
const audits = [];
let failSave = false;
let failRename = false;
let now = Number(process.argv[4]) || 1800000000000;
class Clock extends Date { static now() { return now; } }
const storage = {
  mkdirSync() {},
  existsSync: file => files.has(file) || fs.existsSync(file),
  readFileSync: file => files.get(file),
  writeFileSync(file, text) {
    if (failSave) throw new Error('write failed');
    files.set(file, text);
  },
  renameSync(from, to) {
    if (failRename) throw new Error('rename failed');
    files.set(to, files.get(from));
    files.delete(from);
  },
  unlinkSync(file) { files.delete(file); },
  appendFileSync(file, text) { audits.push(JSON.parse(text)); },
  statSync: () => ({ size: 0 })
};

// Each boot has fresh globals and subscriptions. Only serialized files survive.
function boot() {
  const timers = new Set();
  const intervals = new Map();
  const electron = {
    app: { getPath: () => 'memory', whenReady: () => ({ then() {} }), on() {} },
    ipcMain: { on() {}, handle() {} }
  };
  return vm.runInNewContext(source + `
    if (serialized) files.set(CONFIG_FILE, serialized);
    loadConfig();
    sessions.set('test', { expiresAt: Date.now() + SESSION_TTL });
    ({ handleRequest, normalizeConfig, CONFIG_FILE, timers, heartbeat: intervals.get(25000) });
  `, {
    __dirname: server, URL, Buffer, process: { env: {} }, files, serialized,
    Date: Clock, timers, intervals,
    setInterval(fn, ms) { intervals.set(ms, fn); return { unref() {} }; },
    setTimeout(fn, ms) {
      const timer = { at: now + ms, unref() {}, fire() { assert.ok(timers.delete(timer)); fn(); } };
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); },
    require: id => id === 'electron' ? electron : id === 'fs' ? storage : require(id)
  });
}
const serialized = process.argv[2] === '--restore' ? fs.readFileSync(0, 'utf8') : null;
let app = boot();
const saved = () => JSON.parse(files.get(app.CONFIG_FILE));
function request(url, body, admin = true) {
  const req = Object.assign(new EventEmitter(), {
    url, method: body === undefined ? 'GET' : 'POST',
    headers: admin ? { cookie: 'hyol_admin=test' } : {}
  });
  const res = Object.assign(new EventEmitter(), {
    messages: [],
    writeHead(status) { this.status = status; },
    write(chunk) {
      if (!chunk.startsWith(':')) this.messages.push(JSON.parse(chunk.split('data: ')[1]));
      return true;
    },
    end(text) { this.data = JSON.parse(text); }
  });
  app.handleRequest(req, res);
  if (body !== undefined) req.emit('data', JSON.stringify(body));
  req.emit('end');
  return res;
}
const change = (action, expectedKey, eventId = 'newyear') => request(endpoint, { action, expectedKey, eventId });
const report = version => request('/report', { id: 'test', version }, false).data;
function subscribe(eventKey) {
  const stream = request('/api/launcher-events', undefined, false);
  const initial = stream.messages.shift();
  const snapshot = report();
  assert.equal(initial.eventKey, eventKey);
  assert.equal(snapshot.eventKey, eventKey);
  assert.equal(snapshot.bannerId, initial.bannerId);
  const banners = request('/api/admin/banners').data;
  assert.equal(banners.bannerId, 'konoha-01');
  assert.equal(banners.bannerId, initial.bannerId);
  assert.equal(banners.eventKey, eventKey);
  assert.equal(banners.items.find(item => item.id === 'konoha-01').eventId, '');
  assert.equal(banners.items.find(item => item.id === 'new-year-01').eventId, 'newyear');
  assert.ok(initial.newsVersion && initial.newsVersion === snapshot.newsVersion);
  assert.equal(request(endpoint).data.eventKey, eventKey);
  return stream.messages;
}

// The child gets only the bytes written by saveConfig, not the parent's JS state.
if (serialized !== null) {
  subscribe(process.argv[3]);
  return;
}
function checkRestart(eventKey, input = files.get(app.CONFIG_FILE)) {
  execFileSync(process.execPath, [__filename, '--restore', eventKey, String(now)], {
    input
  });
}

// Legacy ordinary selection must neither issue an event nor reset a valid event key.
for (const eventKey of [undefined, 'newyear:123', 'spring:234', 'none:456']) {
  checkRestart(eventKey || 'none:0', JSON.stringify({ bannerId: 'new-year-01', eventKey }));
}
assert.equal(request('/api/admin/banners', undefined, false).status, 401);
assert.equal(request('/api/admin/banners', { bannerId: 'konoha-01' }, false).status, 401);
for (const eventKey of [undefined, null, 1, ['newyear:1'], 'unknown:1', 'newyear:0', 'newyear:01',
  'none:-1', 'spring:0', 'newyear:1e3', 'none:1.5', 'newyear:1:2', 'none:1 ', 'newyear:9007199254740992']) {
  assert.equal(app.normalizeConfig({ eventKey }).eventKey, 'none:0');
}
assert.equal(request(endpoint, undefined, false).status, 401);
assert.equal(request(endpoint, { eventId: 'newyear', action: 'issue', expectedKey: 'none:0' }, false).status, 401);
let messages = subscribe('none:0');
assert.equal(request('/api/admin/banners', { bannerId: 'new-year-01' }).status, 400);
assert.equal(files.has(app.CONFIG_FILE), false);
assert.equal(change('issue', 'none:0', 'other').status, 400);
assert.equal(change('invalid', 'none:0').status, 400);
assert.equal(change('reissue', 'none:0').status, 409);
assert.equal(change('withdraw', 'none:0').status, 409);
assert.deepEqual(messages, []);
assert.equal(audits.length, 0);

const first = 'newyear:' + now;
const second = 'newyear:' + (now + 1);
const withdrawn = 'none:' + (now + 2);
const news = report().newsVersion;
assert.equal(change('issue', 'none:0').data.eventKey, first);
assert.equal(saved().eventKey, first);
assert.equal(change('issue', first).status, 409);
assert.equal(change('reissue', first).data.eventKey, second);
assert.equal(change('reissue', first).status, 409);
assert.equal(request('/api/admin/banners', { bannerId: 'new-year-01', eventId: '' }).status, 400);
assert.equal(saved().bannerId, 'konoha-01');
assert.equal(saved().eventKey, second);
assert.deepEqual(messages, [{ eventKey: first }, { eventKey: second }]);
assert.equal(report().newsVersion, news);
assert.equal(request('/api/admin/banners', { bannerId: 'konoha-01' }).status, 200);
assert.deepEqual(messages.pop(), { bannerId: 'konoha-01' });
assert.equal(saved().eventKey, second);
checkRestart(second);

now -= 60000;
app = boot();
messages = subscribe(second);
failSave = true;
assert.equal(change('withdraw', second).status, 500);
assert.equal(saved().eventKey, second);
assert.equal(report().eventKey, second);
assert.deepEqual(messages, []);
failSave = false;
assert.equal(change('withdraw', second).data.eventKey, withdrawn);
assert.deepEqual(messages, [{ eventKey: withdrawn }]);
assert.equal(saved().bannerId, 'konoha-01');
assert.deepEqual(audits.map(a => a.action), ['event-issue', 'event-reissue', 'banner-change', 'event-withdraw']);
assert.deepEqual(audits.at(-1).detail, { previous: second, eventKey: withdrawn });
checkRestart(withdrawn);
app = boot();
messages = subscribe(withdrawn);

// Drive the admin buttons against the same handlers, including cancelling a reissue.
async function testPage() {
  assert.match(html, /data-page="event"/);
  assert.match(html, /id="page-event"[\s\S]*?banner-preview\?id=new-year-01[\s\S]*?event-palette[\s\S]*?元旦 · 木叶迎新/);
  const elements = {};
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
    elements[id] = { options: [], dataset: {}, addEventListener(type, fn) { this[type] = fn; } };
  }
  let confirmed = true;
  let prompt;
  let posts = 0;
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    Date: Clock,
    document: { getElementById: id => elements[id], querySelectorAll: () => [] },
    confirm(text) { prompt = text; return confirmed; },
    fetch(url, opts) {
      if (url === '/api/admin/session') return new Promise(() => {});
      assert.equal(url, endpoint);
      if (opts.body) posts++;
      const res = request(url, opts.body && JSON.parse(opts.body));
      return Promise.resolve({ status: res.status, json: async () => res.data });
    }
  });
  const { eventRefresh, eventIssue, eventWithdraw, eventStatus } = elements;
  await eventRefresh.click();
  assert.equal(eventStatus.textContent, '已撤下');
  assert.equal(eventWithdraw.disabled, true);
  await eventIssue.click();
  assert.equal(eventIssue.textContent, '重新发放');
  assert.equal(eventWithdraw.disabled, false);
  confirmed = false;
  await eventIssue.click();
  assert.match(prompt, /确定重新发放/);
  assert.equal(posts, 1);
  confirmed = true;
  await eventIssue.click();
  await eventWithdraw.click();
  assert.equal(eventIssue.textContent, '发放');
  assert.deepEqual(messages, [
    { eventKey: 'newyear:1800000000003' }, { eventKey: 'newyear:1800000000004' }, { eventKey: 'none:1800000000005' }
  ]);
  assert.equal(report().bannerId, 'konoha-01');

  const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  elements.springStart.value = elements.springEnd.value = day;
  await elements.springSave.click();
  assert.equal(elements.springStatus.textContent, '发放中');
  assert.equal(eventIssue.disabled, true);
  assert.equal(elements.springWithdraw.disabled, true);
  assert.deepEqual(request(endpoint).data.schedules, [{ eventId: 'spring', start: day, end: day }]);
  await elements.springCancel.click();
  assert.equal(eventIssue.disabled, false);
  assert.deepEqual(request(endpoint).data.schedules, []);
}

function testSchedules() {
  const jan1 = Date.parse('2026-12-31T16:00:00Z');
  const jan2 = Date.parse('2027-01-01T16:00:00Z');
  const jan3 = Date.parse('2027-01-02T16:00:00Z');
  const a = { eventId: 'newyear', start: '2027-01-01', end: '2027-01-01' };
  const b = { eventId: 'spring', start: '2027-01-02', end: '2027-01-02' };
  const state = () => request(endpoint).data;
  const edit = (slot, snapshot = state(), action = 'schedule') => request(endpoint, {
    action, expectedKey: snapshot.eventKey, expectedVersion: snapshot.scheduleVersion, ...slot
  });
  const cancel = (eventId, snapshot) => edit({ eventId }, snapshot, 'cancel');
  const timer = at => {
    assert.equal(app.timers.size, 1);
    const [task] = app.timers;
    assert.equal(task.at, at);
    return task;
  };
  files.clear();
  now = jan1 - 1;
  app = boot();
  messages = subscribe('none:0');
  const empty = state();
  assert.deepEqual(empty, { ok: true, eventKey: 'none:0', schedules: [], scheduleVersion: 0 });
  const dirty = app.normalizeConfig({ scheduleVersion: '7', schedules: [
    null, { ...b, eventId: 'bad' }, { ...b, start: '2026-02-29' }, a, { ...a, end: b.end },
    { ...b, start: a.end }, { ...b, ignored: 1 }
  ] });
  assert.deepEqual(JSON.parse(JSON.stringify(dirty.schedules)), [a, b]);
  assert.equal(dirty.scheduleVersion, 0);
  for (const start of [null, 1, [a.start], '2027-1-01', '2027-01-01 ', '2027-02-29', '2027-13-01',
    '2027-04-31', '0000-01-01', '2027-01-00', '2027-01-01T00:00:00Z']) {
    assert.equal(edit({ ...a, start, end: '2028-02-29' }).status, 400);
  }
  assert.equal(edit({ ...b, end: a.start }).status, 400);
  assert.equal(edit({ ...a, start: '2026-12-01', end: '2026-12-30' }).status, 400);
  assert.equal(edit({ ...a, expectedVersion: '0' }).status, 409);
  assert.equal(edit({ ...a, expectedVersion: undefined }).status, 409);
  assert.equal(edit({ ...a, expectedKey: undefined }).status, 409);
  assert.equal(cancel('spring').status, 409);
  assert.equal(files.has(app.CONFIG_FILE), false);
  const firstPlan = edit(b).data;
  assert.deepEqual(firstPlan, { ...empty, schedules: [b], scheduleVersion: 1 });
  assert.equal(edit(a, empty).status, 409);
  assert.equal(cancel('spring', empty).status, 409);
  assert.equal(edit({ ...a, end: b.start }).status, 409);
  assert.equal(edit({ ...a, start: b.end, end: '2028-02-29' }).status, 409);
  const both = edit(a).data;
  assert.deepEqual(both, { ...firstPlan, schedules: [a, b], scheduleVersion: 2 });
  assert.deepEqual(edit(a).data, both);
  assert.equal(edit({ ...a, end: b.start }).status, 409);
  assert.deepEqual(state(), both);
  assert.deepEqual(messages, []);
  timer(jan1);

  // The future plans must not block manual delivery or allow a stale edit after it.
  const manual = change('issue', 'none:0', 'spring').data;
  assert.deepEqual(manual, { ...both, eventKey: 'spring:' + now });
  assert.equal(cancel('spring', both).status, 409);
  assert.equal(change('withdraw', manual.eventKey).status, 409);
  assert.equal(change('reissue', manual.eventKey, 'spring').status, 200);
  const before = state();
  assert.equal(before.scheduleVersion, both.scheduleVersion);
  assert.deepEqual(messages.splice(0), [{ eventKey: manual.eventKey }, { eventKey: before.eventKey }]);
  const persisted = files.get(app.CONFIG_FILE);
  const auditCount = audits.length;
  failSave = true;
  assert.equal(cancel('spring').status, 500);
  assert.deepEqual(state(), before);
  now = jan1;
  timer(jan1).fire();
  assert.equal(request(endpoint).status, 500);
  assert.equal(report().eventKey, before.eventKey);
  assert.equal(files.get(app.CONFIG_FILE), persisted);
  assert.equal(audits.length, auditCount);
  assert.deepEqual(messages, []);
  failSave = false;
  app.heartbeat();
  const live = state();
  assert.deepEqual(live, { ...before, eventKey: 'newyear:' + (jan1 + 2) });
  for (const action of ['issue', 'reissue', 'withdraw']) {
    const res = change(action, live.eventKey);
    assert.equal(res.status, 409);
    assert.match(res.data.error, /先取消排期/);
  }
  assert.equal(change('issue', live.eventKey, 'spring').status, 409);
  assert.equal(cancel('newyear', before).status, 409);
  app.heartbeat();
  assert.deepEqual(messages.splice(0), [{ eventKey: live.eventKey }]);
  checkRestart(live.eventKey);
  checkRestart(live.eventKey, persisted);
  assert.equal(audits.length, auditCount + 1);
  timer(jan2);

  // A failed atomic replacement must not publish the candidate or lose the timer.
  failRename = true;
  assert.equal(cancel('newyear').status, 500);
  failRename = false;
  assert.deepEqual(state(), live);
  assert.equal(saved().eventKey, live.eventKey);
  assert.deepEqual(saved().schedules, [a, b]);
  const extended = { ...a, start: '2026-12-31' };
  assert.deepEqual(edit(extended).data, { ...live, schedules: [extended, b], scheduleVersion: 3 });
  now = jan2 - 1;
  assert.equal(report().eventKey, live.eventKey);
  assert.deepEqual(messages, []);
  now = jan2;
  timer(jan2).fire();
  const spring = 'spring:' + jan2;
  app.heartbeat();
  assert.deepEqual(messages.splice(0), [{ eventKey: spring }]);
  assert.equal(report().eventKey, spring);
  assert.equal(report('2.7.21').eventKey, spring);
  assert.equal(report('2.7.20').eventKey, 'none:' + (jan2 - 1));
  assert.equal(saved().eventKey, spring);
  assert.deepEqual(saved().schedules, [b]);
  checkRestart(spring);
  app = boot();
  messages = subscribe(spring);
  assert.deepEqual(state(), { ok: true, eventKey: spring, schedules: [b], scheduleVersion: 4 });
  timer(jan3);
  now = jan3 - 1;
  assert.equal(report().eventKey, spring);
  now = jan3;
  checkRestart('none:' + now);
  assert.equal(report().eventKey, 'none:' + now);
  app.heartbeat();
  assert.deepEqual(messages, [{ eventKey: 'none:' + now }]);
  assert.equal(app.timers.size, 0);
  app = boot();
  const ended = { ...empty, eventKey: 'none:' + now, scheduleVersion: 5 };
  assert.deepEqual(state(), ended);

  // Same-theme takeover persists ownership without forcing a second delivery.
  messages = subscribe(ended.eventKey);
  const issued = change('issue', ended.eventKey).data.eventKey;
  const active = { ...a, end: '2027-01-03' };
  const future = { ...a, start: '2028-02-29', end: '2028-02-29' };
  assert.equal(edit(future).data.eventKey, issued);
  assert.equal(cancel('newyear').data.eventKey, issued);
  assert.equal(edit(active).data.eventKey, issued);
  assert.deepEqual(messages, [{ eventKey: issued }]);
  app = boot();
  messages = subscribe(issued);
  assert.equal(change('withdraw', issued).status, 409);
  const postponed = edit(future).data;
  assert.match(postponed.eventKey, /^none:/);
  assert.deepEqual(postponed.schedules, [future]);
  const resumed = edit(active).data;
  assert.match(resumed.eventKey, /^newyear:/);
  const cancelled = cancel('newyear').data;
  assert.deepEqual(cancelled.schedules, []);
  assert.match(cancelled.eventKey, /^none:/);
  assert.deepEqual(messages, [postponed, resumed, cancelled].map(({ eventKey }) => ({ eventKey })));
  assert.equal(app.timers.size, 0);

  // No request or timer ran while the server missed an entire slot.
  assert.equal(edit(future).status, 200);
  assert.equal(change('issue', cancelled.eventKey, 'spring').status, 200);
  now = Date.parse('2028-02-29T16:00:00Z');
  app = boot();
  assert.equal(saved().eventKey, 'none:' + now);
  assert.deepEqual(saved().schedules, []);
  assert.deepEqual(subscribe(saved().eventKey), []);
}

testPage().then(testSchedules).then(() => console.log('PASS event-server-test')).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
