// Run with Node. Only the test entry point runs under Electron, never the server app.
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const galleryDir = path.resolve(__dirname, '../images');
const gallery = require('../images/banners.json');

if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  require('child_process').execFileSync(require('electron'), [
    '--disable-background-networking', '--disable-gpu', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--user-data-dir=' + path.join(require('os').tmpdir(), 'hyol-banner-preview-test'), __filename
  ], { env, stdio: 'inherit', timeout: 30000 });
  return;
}

const { app, nativeImage } = require('electron');
app.whenReady().then(test).then(() => app.exit(0), err => {
  console.error(err);
  app.exit(1);
});

// Exercise the real route with no socket, app startup or business storage.
function previewRoute(images) {
  const server = path.resolve(__dirname, '../server-app');
  const electron = {
    app: { getPath: () => 'memory', whenReady: () => ({ then() {} }), on() {} },
    ipcMain: { on() {}, handle() {} },
    nativeImage: images
  };
  const source = fs.readFileSync(path.join(server, 'main.js'), 'utf8');
  const handle = require('vm').runInNewContext(source + `
    sessions.set('test', { expiresAt: Date.now() + SESSION_TTL });
    handleRequest;
  `, {
    __dirname: server, URL, Buffer, process: { env: {} },
    setInterval: () => ({ unref() {} }),
    require: id => id === 'electron' ? electron : id === 'fs' ? {} : require(id)
  });
  return async (id, tag, admin = true) => {
    const headers = admin ? { cookie: 'hyol_admin=test' } : {};
    if (tag) headers['if-none-match'] = tag;
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(body) { this.body = body; }
    };
    await handle({ method: 'GET', url: '/api/admin/banner-preview?id=' + encodeURIComponent(id), headers }, res);
    return res;
  };
}

async function test() {
  let decodes = 0;
  const get = previewRoute({
    createThumbnailFromPath(file, size) {
      decodes++;
      if (decodes === 1) return Promise.resolve(nativeImage.createEmpty());
      return nativeImage.createThumbnailFromPath(file, size);
    }
  });
  assert.equal((await get(gallery.defaultId, '*', false)).status, 401);
  assert.equal((await get('../images/mini-arcade-v1.png')).status, 404);
  assert.equal(decodes, 0);
  const failed = await get(gallery.defaultId);
  assert.equal(failed.status, 500);
  assert.match(failed.headers['Content-Type'], /^application\/json/);

  for (const item of gallery.items) {
    const file = path.join(galleryDir, item.file);
    const original = fs.readFileSync(file);
    const before = decodes;
    const [first, other] = await Promise.all([get(item.id), get(item.id)]);
    const { headers, body } = first;
    assert.equal(first.status, 200);
    assert.equal(other.status, 200);
    assert.equal(other.body, body);
    assert.equal(headers['Content-Type'], 'image/jpeg');
    assert.equal(headers['Content-Length'], body.length);
    assert.match(headers['Cache-Control'], /private/);
    assert.match(headers.ETag, /^".+"$/);
    assert.equal(body.readUInt16BE(0), 0xffd8);
    assert.ok(body.length < original.length);
    const { width, height } = nativeImage.createFromBuffer(body).getSize();
    const w = original.readUInt32BE(16), h = original.readUInt32BE(20);
    assert.equal(width, Math.min(w, 900));
    assert.ok(Math.abs(height - h * width / w) <= 1);
    assert.equal((await get(item.id, headers.ETag, false)).status, 401);
    for (const tag of [headers.ETag, '"old", W/' + headers.ETag, '*']) {
      const hit = await get(item.id, tag);
      assert.equal(hit.status, 304);
      assert.equal(hit.headers.ETag, headers.ETag);
      assert.equal(hit.body, undefined);
    }
    assert.equal((await get(item.id, '"old"')).body, body);
    assert.equal(decodes, before + 1);
    console.log(`${item.id}: ${w}x${h} PNG ${original.length} B -> ${width}x${height} JPEG ${body.length} B`);
  }
  console.log('PASS banner-preview-test Electron', process.versions.electron);
}
