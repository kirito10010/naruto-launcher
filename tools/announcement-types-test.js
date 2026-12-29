// Run the news handlers against an in-memory config without starting the server.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', 'server-app', file), 'utf8');
const html = read('index.html');
new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
const source = read('main.js');
const extract = pattern => source.match(pattern)[0];
let nextId = 0;
const context = {
  newsVersion: '0', newsChanged() { context.newsVersion = String(Number(context.newsVersion) + 1); },
  config: { announcements: [] }, MAX_ANNOUNCEMENTS: 100, randomId: () => String(++nextId),
  requireAdmin: () => true, saveConfig: () => true, audit: () => {},
  send: (_, status, data) => { assert.equal(status, 200); return data; },
  readJsonBody: (req, _, cb) => cb(req.body)
};
vm.runInNewContext(`
  ${extract(/const NEWS_TYPES = [\s\S]*?function normalizeAnnouncement\([\s\S]*?\n\}/)}
  ${extract(/function publicAnnouncements\([\s\S]*?\n\}/)}
  function request(req, p, res) {
    ${extract(/if \(req.method === 'POST' && p === '\/api\/admin\/announcements'\) \{[\s\S]*?\n  \}/)}
    ${extract(/if \(req.method === 'POST' && p === '\/api\/admin\/announcements\/delete'\) \{[\s\S]*?\n  \}/)}
    ${extract(/if \(req.method === 'GET' && p === '\/api\/announcements'\) \{[\s\S]*?\n  \}/)}
  }
`, context);
const post = body => context.request({method:'POST', body}, '/api/admin/announcements').announcement;
const list = () => context.request({method:'GET'}, '/api/announcements').announcements;
const options = html.match(/<select id="annType">([\s\S]*?)<\/select>/)[1];
const types = Array.from(options.matchAll(/<option value="(\w+)">([^<]+)<\/option>/g));
assert.equal(types.length, 5);
for (const [,type, label] of types) {
  const item = post({type, content:'测试'});
  assert.equal(item.title, label);
  assert.equal(item.type, type);
}
assert.equal(post({title:'历史公告'}).type, 'notice');
assert.equal(post({title:'未知分类', type:'invalid'}).type, 'notice');
const {id, createdAt} = list().find(a => a.type === 'event');
post({id, title:'修改', type:'guide', enabled:false});
assert.ok(!list().some(a => a.id === id));
post({id, title:'再次启用', enabled:true});
context.config.announcements = JSON.parse(JSON.stringify(context.config.announcements))
  .map(context.normalizeAnnouncement);
const restored = list().find(a => a.id === id);
assert.equal(restored.type, 'guide');
assert.equal(restored.createdAt, createdAt);
assert.equal(list().length, 7);
assert.equal(context.newsVersion, '9');
context.request({method:'POST',body:{id}},'/api/admin/announcements/delete');
assert.equal(context.request({method:'GET'},'/api/announcements').newsVersion, '10');
context.saveConfig = () => false;
context.send = (_, status) => status;
const saved = JSON.stringify(context.config);
const kept = context.config.announcements[0].id;
for (const suffix of ['', '/delete']) {
  assert.equal(context.request({method:'POST',body:{id:kept,title:'保存失败测试'}},'/api/admin/announcements'+suffix),500);
  assert.equal(JSON.stringify(context.config),saved);
  assert.equal(context.newsVersion,'10');
}
console.log('PASS announcement-types-test');
