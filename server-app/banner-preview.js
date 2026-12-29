const fs = require('fs');
const crypto = require('crypto');

const MAX_WIDTH = 900;
const JPEG_QUALITY = 78;

module.exports = function createBannerPreview(nativeImage, send) {
  // 仅接收鉴权后从图库查出的路径。每个文件只保留当前版本的 JPEG / 生成中的 Promise。
  const cache = new Map();

  async function encode(file) {
    // Electron 11 / Windows 异步取缩略图，系统返回的尺寸可能比请求的更大。
    let image = await nativeImage.createThumbnailFromPath(file, { width: MAX_WIDTH, height: MAX_WIDTH });
    if (image.isEmpty()) throw new Error('空缩略图');
    if (image.getSize().width > MAX_WIDTH) {
      image = image.resize({ width: MAX_WIDTH, quality: 'good' });
    }
    const jpeg = image.toJPEG(JPEG_QUALITY);
    if (!jpeg.length) throw new Error('预览编码失败');
    const etag = '"' + crypto.createHash('sha256').update(jpeg).digest('hex') + '"';
    return { jpeg, etag };
  }

  async function load(file) {
    const { size, mtimeMs, ctimeMs } = await fs.promises.stat(file);
    const version = `${size}:${mtimeMs}:${ctimeMs}`;
    const cached = cache.get(file);
    if (cached && cached.version === version) return cached.result;

    const entry = { version, result: encode(file) };
    cache.set(file, entry);
    try {
      return await entry.result;
    } catch (err) {
      if (cache.get(file) === entry) cache.delete(file);
      throw err;
    }
  }

  return async function sendBannerPreview(req, res, file) {
    let preview;
    try {
      preview = await load(file);
    } catch (err) {
      if (!res.destroyed) send(res, err.code === 'ENOENT' ? 404 : 500, { ok: false });
      return;
    }
    if (res.destroyed) return;
    const { jpeg, etag } = preview;
    const headers = { 'Cache-Control': 'private, no-cache', Vary: 'Cookie', ETag: etag };
    const tags = req.headers['if-none-match'] || '';
    if (tags.split(',').some(tag => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    res.writeHead(200, { ...headers, 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length });
    res.end(jpeg);
  };
};
