// 纯 JS ZIP 读取器：只用于导入奥义视频
//
// 支持普通 ZIP（Store / Deflate），不支持 Zip64、加密 ZIP、分卷 ZIP。
// 只提取 .flv 与 mapping.json，嵌套目录扁平化，文件名做安全过滤。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { Readable, Transform, pipeline } = require('stream');
const { promisify, TextDecoder } = require('util');
const pipe = promisify(pipeline);

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_MAPPING_BYTES = 1024 * 1024;
// 独立限制目录 Buffer；普通 ZIP 最多 65534 条，32 MiB 足够常规视频库。
const MAX_CENTRAL_BYTES = 32 * 1024 * 1024;

function checkRange(offset, length, limit, label) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
      offset < 0 || length < 0 || offset > limit || length > limit - offset) {
    throw new Error('ZIP ' + label + '越界，文件可能损坏');
  }
}

async function readExact(handle, offset, length, limit, label) {
  checkRange(offset, length, limit, label);
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const result = await handle.read(buf, done, length - done, offset + done);
    if (result.bytesRead <= 0) throw new Error('ZIP 读取不完整');
    done += result.bytesRead;
  }
  return buf;
}

function decodeName(buf, utf8) {
  if (utf8) return buf.toString('utf8');
  try {
    const td = new TextDecoder('gbk', { fatal: false });
    const s = td.decode(buf);
    if (s && s.indexOf('\uFFFD') < 0) return s;
  } catch (e) { /* 无 GBK 解码器 */ }
  try {
    const s = buf.toString('utf8');
    if (s && s.indexOf('\uFFFD') < 0) return s;
  } catch (e) { /* ignore */ }
  return buf.toString('latin1');
}

function sanitizeBase(name) {
  let s = String(name || '').replace(/\\/g, '/');
  const parts = s.split('/').filter(function (p) {
    return p && p !== '.' && p !== '..' && !/^[A-Za-z]:$/.test(p);
  });
  if (!parts.length) return '';
  s = parts[parts.length - 1];
  if (s[0] === '.' || s.indexOf('__MACOSX') >= 0) return '';
  s = s.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '');
  return s;
}

function uniqueName(dir, base, used) {
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  let name = base;
  let i = 2;
  while (used.has(name.toLowerCase()) || fs.existsSync(path.join(dir, name))) {
    name = stem + ' (' + i + ')' + ext;
    i++;
  }
  used.add(name.toLowerCase());
  return name;
}

async function findEocd(handle, size) {
  const maxComment = 65557;
  const readLen = Math.min(size, maxComment);
  const start = size - readLen;
  const buf = await readExact(handle, start, readLen, size, '尾部');
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) !== SIG_EOCD) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen !== buf.length) continue;
    return {
      offset: start + i,
      disk: buf.readUInt16LE(i + 4),
      cdDisk: buf.readUInt16LE(i + 6),
      diskTotal: buf.readUInt16LE(i + 8),
      total: buf.readUInt16LE(i + 10),
      cdSize: buf.readUInt32LE(i + 12),
      cdOffset: buf.readUInt32LE(i + 16)
    };
  }
  return null;
}

function checkExtra(buf) {
  for (let p = 0; p < buf.length;) {
    checkRange(p, 4, buf.length, '扩展字段');
    const id = buf.readUInt16LE(p);
    const length = buf.readUInt16LE(p + 2);
    if (id === 1) throw new Error('暂不支持 Zip64 压缩包，请用普通 ZIP 重新压缩');
    p += 4;
    checkRange(p, length, buf.length, '扩展字段');
    p += length;
  }
}

function checkFlags(flags) {
  if (flags & (0x0001 | 0x0040 | 0x2000)) {
    throw new Error('不支持加密 ZIP，请重新压缩为不加密的 ZIP');
  }
}

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < CRC_TABLE.length; i++) {
  let crc = i;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  CRC_TABLE[i] = crc >>> 0;
}

async function extractEntry(zipPath, outPath, entry, totals, isMapping) {
  let bytes = 0;
  let crc = 0xffffffff;
  const streams = [];
  const closed = [];
  const unopened = new Set();
  async function openFile(file, flags) {
    const fd = await promisify(fs.open)(file, flags);
    unopened.add(fd);
    return fd;
  }
  function own(stream, fileStream) {
    streams.push(stream);
    // 构造其它流/打开输出期间也接住错误；pipeline 仍负责传播错误。
    stream.on('error', function () {});
    // Node 12 的 pipeline 回调可能早于 fs 流 close；等 FD 真正关闭再返回/抛错。
    if (fileStream) closed.push(new Promise(function (resolve) { stream.once('close', resolve); }));
    return stream;
  }
  try {
    // Node 12 文件流 open 失败后 _destroy 会永远等待 open。
    // 先异步打开 FD，再把所有权交给 autoClose 流，避免该旧引擎死等。
    const readFd = entry.compSize ? await openFile(zipPath, 'r') : null;
    const writeFd = await openFile(outPath, 'w');
    const input = entry.compSize ? own(fs.createReadStream(zipPath, {
      fd: readFd,
      start: entry.dataOffset, end: entry.dataOffset + entry.compSize - 1,
      highWaterMark: 64 * 1024, emitClose: true
    }), true) : own(Readable.from([]));
    unopened.delete(readFd);
    const inflate = entry.method === 8 ? own(zlib.createInflateRaw()) : null;
    const verify = own(new Transform({
      transform: function (chunk, encoding, callback) {
        if (bytes + chunk.length > MAX_FILE_BYTES) return callback(new Error('单个文件过大: ' + entry.name));
        if (isMapping && bytes + chunk.length > MAX_MAPPING_BYTES) return callback(new Error('mapping.json 过大'));
        if (totals.bytes + chunk.length > MAX_TOTAL_BYTES) return callback(new Error('ZIP 解压后总大小超过 4GB'));
        bytes += chunk.length;
        totals.bytes += chunk.length;
        for (let i = 0; i < chunk.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ chunk[i]) & 0xff];
        callback(null, chunk);
      },
      flush: function (callback) {
        if (bytes !== entry.rawSize) return callback(new Error('文件大小不一致: ' + entry.name));
        if (((crc ^ 0xffffffff) >>> 0) !== entry.crc) return callback(new Error('CRC32 校验失败: ' + entry.name));
        callback();
      }
    }));
    const output = own(fs.createWriteStream(outPath, { fd: writeFd, emitClose: true }), true);
    unopened.delete(writeFd);
    await pipe.apply(null, inflate ? [input, inflate, verify, output] : [input, verify, output]);
    if ((entry.compSize && input.bytesRead !== entry.compSize) ||
        (inflate && inflate.bytesWritten !== entry.compSize)) {
      throw new Error('ZIP 压缩数据长度不一致: ' + entry.name);
    }
    return bytes;
  } catch (e) {
    throw new Error('解压失败: ' + entry.name + ': ' + e.message);
  } finally {
    streams.forEach(function (stream) { stream.destroy(); });
    await Promise.all(closed.concat(Array.from(unopened, function (fd) { return promisify(fs.close)(fd); })));
  }
}

async function extract(zipPath, destDir, opts) {
  opts = opts || {};
  const warnings = [];
  await fs.promises.mkdir(destDir, { recursive: true });

  const handle = await fs.promises.open(zipPath, 'r');
  try {
    const size = (await handle.stat()).size;
    if (!Number.isSafeInteger(size) || size < 22) throw new Error('不是有效的 ZIP 文件');

    const eocd = await findEocd(handle, size);
    if (!eocd) throw new Error('找不到 ZIP 目录（文件可能损坏）');
    if (eocd.total === 0xffff || eocd.diskTotal === 0xffff ||
        eocd.cdSize === 0xffffffff || eocd.cdOffset === 0xffffffff) {
      throw new Error('暂不支持 Zip64 压缩包，请用普通 ZIP 重新压缩');
    }
    if (eocd.disk || eocd.cdDisk || eocd.diskTotal !== eocd.total) {
      throw new Error('不支持分卷 ZIP，请用普通 ZIP 重新压缩');
    }
    // Zip64 locator 也可能不使用 EOCD 哨兵值。
    if (eocd.offset >= 20) {
      const locator = await readExact(handle, eocd.offset - 20, 4, size, 'Zip64 定位器');
      if (locator.readUInt32LE(0) === 0x07064b50) throw new Error('暂不支持 Zip64 压缩包');
    }
    checkRange(eocd.cdOffset, eocd.cdSize, eocd.offset, '目录');
    if (eocd.cdSize > MAX_CENTRAL_BYTES) throw new Error('ZIP 中央目录过大（上限 32 MiB）');

    const cd = await readExact(handle, eocd.cdOffset, eocd.cdSize, size, '目录');
    let p = 0;
    const totals = { bytes: 0 };
    const files = [];
    const used = new Set();
    let mappingFile = '';

    for (let idx = 0; idx < eocd.total; idx++) {
      if (p + 46 > cd.length) throw new Error('ZIP 目录不完整');
      if (cd.readUInt32LE(p) !== SIG_CENTRAL) throw new Error('ZIP 目录条目损坏');

      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const crc = cd.readUInt32LE(p + 16);
      const compSize = cd.readUInt32LE(p + 20);
      const rawSize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const disk = cd.readUInt16LE(p + 34);
      const localOffset = cd.readUInt32LE(p + 42);
      const next = p + 46 + nameLen + extraLen + commentLen;
      if (next > cd.length) throw new Error('ZIP 目录条目越界');

      const rawName = cd.slice(p + 46, p + 46 + nameLen);
      const name = decodeName(rawName, !!(flags & 0x0800));
      checkExtra(cd.slice(p + 46 + nameLen, p + 46 + nameLen + extraLen));
      p = next;

      checkFlags(flags);
      if (rawSize === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff || disk === 0xffff) {
        throw new Error('暂不支持 Zip64 压缩包，请用普通 ZIP 重新压缩');
      }
      if (disk) throw new Error('不支持分卷 ZIP，请用普通 ZIP 重新压缩');
      if (rawSize > MAX_FILE_BYTES) throw new Error('单个文件过大: ' + name);

      // 即使文件名/方法将被过滤，也必须校验它的输入范围与本地头。
      const lh = await readExact(handle, localOffset, 30, eocd.cdOffset, '本地头');
      if (lh.readUInt32LE(0) !== SIG_LOCAL) throw new Error('ZIP 本地头损坏: ' + name);
      const localFlags = lh.readUInt16LE(6);
      checkFlags(localFlags);
      if (lh.readUInt32LE(18) === 0xffffffff || lh.readUInt32LE(22) === 0xffffffff) {
        throw new Error('暂不支持 Zip64 压缩包');
      }
      if (localFlags !== flags || lh.readUInt16LE(8) !== method) throw new Error('ZIP 本地头不一致: ' + name);
      const lNameLen = lh.readUInt16LE(26);
      const lExtraLen = lh.readUInt16LE(28);
      const fields = await readExact(handle, localOffset + 30, lNameLen + lExtraLen, eocd.cdOffset, '本地头');
      if (!fields.slice(0, lNameLen).equals(rawName)) throw new Error('ZIP 本地头文件名不一致: ' + name);
      checkExtra(fields.slice(lNameLen));
      if (!(flags & 8) && (lh.readUInt32LE(14) !== crc ||
          lh.readUInt32LE(18) !== compSize || lh.readUInt32LE(22) !== rawSize)) {
        throw new Error('ZIP 本地头大小/CRC 不一致: ' + name);
      }
      const dataOffset = localOffset + 30 + lNameLen + lExtraLen;
      checkRange(dataOffset, compSize, eocd.cdOffset, '数据');
      if (flags & 8) {
        const at = dataOffset + compSize;
        const first = await readExact(handle, at, 4, eocd.cdOffset, '数据描述符');
        const signed = first.readUInt32LE(0) === 0x08074b50;
        const dd = await readExact(handle, at + (signed ? 4 : 0), 12, eocd.cdOffset, '数据描述符');
        if (dd.readUInt32LE(0) !== crc || dd.readUInt32LE(4) !== compSize || dd.readUInt32LE(8) !== rawSize) {
          throw new Error('ZIP 数据描述符大小/CRC 不一致: ' + name);
        }
      }

      if (method !== 0 && method !== 8) {
        warnings.push('跳过不支持的压缩方式: ' + name);
        continue;
      }
      const base = /[\\/]$/.test(name) ? '' : sanitizeBase(name);
      if (!base) continue;
      const isFlv = /\.flv$/i.test(base);
      const isMapping = /^mapping\.json$/i.test(base);
      if (!isFlv && !isMapping) continue;
      if (isMapping && rawSize > MAX_MAPPING_BYTES) throw new Error('mapping.json 过大');

      const entry = { name, method, crc, rawSize, compSize, dataOffset };
      if (isMapping) {
        const mf = path.join(destDir, 'mapping.json');
        await extractEntry(zipPath, mf, entry, totals, true);
        mappingFile = mf;
        continue;
      }

      const outName = uniqueName(destDir, base, used);
      const outPath = path.join(destDir, outName);
      const bytes = await extractEntry(zipPath, outPath, entry, totals, false);
      files.push({ original: name, name: outName, file: outPath, size: bytes });

      if (typeof opts.onProgress === 'function') {
        try { opts.onProgress(idx + 1, eocd.total, outName); } catch (e) { /* ignore */ }
      }
    }
    if (p !== cd.length) throw new Error('ZIP 目录条目数量不一致');

    return { files: files, mappingFile: mappingFile, warnings: warnings };
  } finally {
    await handle.close();
  }
}

module.exports = {
  extract,
  // 测试用
  _decodeName: decodeName,
  _sanitizeBase: sanitizeBase
};
