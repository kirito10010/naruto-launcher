// Exercise the real server handlers without opening a port or writing user data.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const galleryDir = path.resolve(__dirname, '../images');
const gallery = require('../images/banners.json');
const banners = new Map(gallery.items.map(item => [item.id, item]));
const files = require('../package.json').build.files;
const server = path.resolve(__dirname, '../server-app');
const yaml = require('js-yaml');
const build = yaml.load(fs.readFileSync(path.join(server, 'electron-builder.yml'), 'utf8'));
const resources = build.extraResources.find(r => r.to === 'images');
assert.equal(path.resolve(server, resources.from), galleryDir);
for (const pattern of ['banners.json', '*.png']) {
  assert(files.includes('images/' + pattern) && resources.filter.includes(pattern));
}
assert.equal(banners.size, gallery.items.length);
assert.equal(gallery.defaultId, 'konoha-01');
assert.equal(banners.get(gallery.defaultId).name, '默认');
assert(!banners.get(gallery.defaultId).eventId);
assert.equal(banners.get('new-year-01').name, '元旦');
assert.equal(banners.get('new-year-01').eventId, 'newyear');
assert.equal(banners.get('spring-01').eventId, 'spring');
assert.equal(banners.get('konoha-01').file,'naruto-konoha-v1.png');
assert.equal(banners.get('new-year-01').file,'木叶迎新-v1.png');
for (const item of gallery.items) {
  assert(/^[a-z0-9-]+$/.test(item.id) && /[\u4e00-\u9fff]/.test(item.name));
  assert.equal(path.basename(item.file), item.file);
  assert.equal(fs.readFileSync(path.join(galleryDir, item.file)).slice(0, 8).toString('hex'), '89504e470d0a1a0a');
}
const src = fs.readFileSync(path.join(server, 'main.js'), 'utf8');
// A second ordinary entry is a fixture, not another shipped image.
const extra = { id: 'regular-test', name: '普通测试', file: banners.get(gallery.defaultId).file };
const items = [...gallery.items, extra];
const eventKey = 'newyear:123';
const context = {
  fs, path, galleryDir, gallery: { ...gallery, items }, banners: new Map([...banners, [extra.id, extra]]),
  config: { bannerId: gallery.defaultId, eventKey },
  randomId: () => 'initial', requireAdmin: () => true, saveConfig: () => true,
  audit() {}, send: (_, status, data) => ({status, data}),
  readJsonBody: (req, _, cb) => cb(req.body)
};
vm.runInNewContext(`
  ${src.match(/let newsVersion = randomId\(\);[\s\S]*?function subscribeLauncher\(res\) \{[\s\S]*?\n\}/)[0]}
  function request(req, res) {
    const p = '/api/admin/banners';
    ${src.match(/if \(p === '\/api\/admin\/banners' \|\| [\s\S]*?\n  \}/)[0]}
  }
`, context);
const messages = [];
context.subscribeLauncher({
  writeHead() {}, on() {},
  write(chunk) { messages.push(JSON.parse(chunk.split('data: ')[1])); return true; }
});
assert.equal(messages.shift().bannerId, gallery.defaultId);
const post = bannerId => context.request({method:'POST', body:{bannerId}});
const list = () => JSON.parse(JSON.stringify(context.request({method:'GET'}).data));
assert.deepStrictEqual(list(), {
  ok: true, bannerId: gallery.defaultId, eventKey,
  items: items.map(({ id, name, eventId }) => ({ id, name, eventId: eventId || '' }))
});
assert.equal(post('unknown').status, 400);
assert.equal(post('new-year-01').status, 400);
assert.equal(post('spring-01').status, 400);
assert.equal(messages.length, 0);
assert.equal(post(extra.id).status, 200);
assert.deepStrictEqual(messages, [{bannerId:extra.id}]);
assert.equal(list().eventKey, eventKey);
context.saveConfig = () => false;
assert.equal(post('konoha-01').status, 500);
assert.equal(list().bannerId, extra.id);
assert.equal(list().eventKey, eventKey);
assert.equal(messages.length, 1);
console.log('PASS banner-sync-test', banners.size);
