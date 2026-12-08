'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

function ensureDir (dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function sha1 (buf) {
  return crypto.createHash('sha1').update(buf).digest('hex')
}

function formatBytes (n) {
  const v = Number(n) || 0
  if (v < 1024) return v + ' B'
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB'
  if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(2) + ' MB'
  return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}

function escapeHtml (text) {
  return String(text === undefined || text === null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function safeName (text, limit) {
  const out = String(text === undefined || text === null ? '' : text)
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
  return out.slice(0, limit || 90) || 'unnamed'
}

function safeRelPath (p) {
  const parts = String(p || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
  const out = []
  for (const part of parts) {
    if (part === '.' || part === '..') continue
    if (/^[a-zA-Z]:$/.test(part)) continue
    const clean = safeName(part, 120)
    if (clean && clean !== 'unnamed') out.push(clean)
  }
  return out.join('/')
}

function listFiles (dir) {
  try {
    return fs.readdirSync(dir).filter((f) => {
      try { return fs.statSync(path.join(dir, f)).isFile() } catch (e) { return false }
    })
  } catch (e) {
    return []
  }
}

function readIfExists (file) {
  try { return fs.readFileSync(file) } catch (e) { return null }
}

function writeJson (file, value) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

function writeJsonl (file, rows) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}

function writeText (file, text) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, text, 'utf8')
}

function csvCell (value) {
  const text = value === undefined || value === null ? '' : String(value)
  return '"' + text.replace(/"/g, '""') + '"'
}

function parseHeaderLines (lines) {
  const out = {}
  for (const line of lines || []) {
    const s = String(line)
    const idx = s.indexOf(':')
    if (idx <= 0) continue
    const key = s.slice(0, idx).trim().toLowerCase()
    const value = s.slice(idx + 1).trim()
    if (out[key] === undefined) out[key] = value
    else if (Array.isArray(out[key])) out[key].push(value)
    else out[key] = [out[key], value]
  }
  return out
}

function headerValue (headers, name) {
  if (!headers) return ''
  const v = headers[String(name).toLowerCase()]
  if (Array.isArray(v)) return v[0] || ''
  return v || ''
}

function isPrintableUtf8 (buf) {
  if (!buf || !buf.length) return false
  let text
  try { text = buf.toString('utf8') } catch (e) { return false }
  if (text.indexOf('\uFFFD') >= 0) return false
  let printable = 0
  let total = 0
  for (const ch of text) {
    total++
    const code = ch.codePointAt(0)
    if (code === 9 || code === 10 || code === 13 || code >= 0x20) printable++
  }
  return total > 0 && printable / total > 0.86
}

function detectText (buf) {
  if (!buf || !buf.length) return { text: '', encoding: 'utf8' }
  const utf8 = buf.toString('utf8')
  if (utf8.indexOf('\uFFFD') < 0) return { text: utf8, encoding: 'utf8' }
  try {
    const gbk = new TextDecoder('gbk').decode(buf)
    if (gbk.indexOf('\uFFFD') < 0) return { text: gbk, encoding: 'gbk' }
  } catch (e) { /* ignore */ }
  return { text: buf.toString('latin1'), encoding: 'latin1' }
}

function extForMime (mime, url) {
  const m = String(mime || '').toLowerCase()
  if (m.indexOf('json') >= 0) return '.json'
  if (m.indexOf('html') >= 0) return '.html'
  if (m.indexOf('css') >= 0) return '.css'
  if (m.indexOf('javascript') >= 0 || m.indexOf('ecmascript') >= 0) return '.js'
  if (m.indexOf('xml') >= 0 || m.indexOf('cross-domain') >= 0) return '.xml'
  if (m.indexOf('shockwave-flash') >= 0) return '.swf'
  if (m.indexOf('x-amf') >= 0) return '.amf'
  if (m.indexOf('proxy-autoconfig') >= 0) return '.pac'
  if (m.indexOf('text/plain') >= 0) return '.txt'
  if (m.indexOf('image/png') >= 0) return '.png'
  if (m.indexOf('image/jpeg') >= 0) return '.jpg'
  if (m.indexOf('image/gif') >= 0) return '.gif'
  if (m.indexOf('image/svg') >= 0) return '.svg'
  if (m.indexOf('image/webp') >= 0) return '.webp'
  if (m.indexOf('image/bmp') >= 0) return '.bmp'
  if (m.indexOf('audio/mpeg') >= 0) return '.mp3'
  if (m.indexOf('audio/wav') >= 0 || m.indexOf('audio/x-wav') >= 0) return '.wav'
  if (m.indexOf('video/x-flv') >= 0 || m.indexOf('video/flv') >= 0) return '.flv'
  if (m.indexOf('font') >= 0) return '.woff'
  try {
    const ext = path.extname(new URL(url).pathname)
    if (ext && ext.length <= 7) return ext.toLowerCase()
  } catch (e) { /* ignore */ }
  return '.bin'
}

function sniff (buf, urlPath, mime) {
  if (!buf || buf.length === 0) return { kind: 'empty', ext: '.bin', label: '空' }
  const hex = buf.slice(0, 12).toString('hex')
  const sig3 = buf.slice(0, 3).toString('latin1')
  const sig4 = buf.slice(0, 4).toString('latin1')
  const extHint = (() => {
    try { return path.extname(String(urlPath || '').split('?')[0]).toLowerCase() } catch (e) { return '' }
  })()
  const mimeHint = String(mime || '').toLowerCase()

  if (sig3 === 'FWS' || sig3 === 'CWS' || sig3 === 'ZWS') return { kind: 'swf', ext: '.swf', label: 'SWF' }
  if (hex.indexOf('89504e470d0a1a0a') === 0) return { kind: 'image', ext: '.png', label: 'PNG' }
  if (hex.indexOf('ffd8ff') === 0) return { kind: 'image', ext: '.jpg', label: 'JPEG' }
  if (sig3 === 'GIF') return { kind: 'image', ext: '.gif', label: 'GIF' }
  if (sig4 === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return { kind: 'image', ext: '.webp', label: 'WebP' }
  if (sig4 === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WAVE') return { kind: 'audio', ext: '.wav', label: 'WAV' }
  if (sig4 === 'OggS') return { kind: 'audio', ext: '.ogg', label: 'OGG' }
  if (sig3 === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return { kind: 'audio', ext: '.mp3', label: 'MP3' }
  if (sig3 === 'FLV') return { kind: 'video', ext: '.flv', label: 'FLV' }
  if (sig3 === 'BM') return { kind: 'image', ext: '.bmp', label: 'BMP' }
  if (buf[0] === 0x50 && buf[1] === 0x4b) return { kind: 'zip', ext: '.zip', label: 'ZIP' }
  if (buf[0] === 0x1f && buf[1] === 0x8b) return { kind: 'gzip', ext: '.gz', label: 'GZIP' }
  if (buf[0] === 0x5d && buf[1] === 0x00 && buf[2] === 0x00) return { kind: 'lzma', ext: '.lzma', label: 'LZMA' }
  if (buf[0] === 0x78 && [0x01, 0x9c, 0xda].indexOf(buf[1]) >= 0) {
    if (extHint === '.pkg') return { kind: 'pkg', ext: '.pkg', label: 'PKG/ZLIB' }
    if (extHint === '.xml') return { kind: 'xml', ext: '.xml', label: 'XML/ZLIB' }
    if (extHint === '.cfg' || mimeHint.indexOf('octet-stream') >= 0) return { kind: 'cfg', ext: '.cfg', label: 'CFG/ZLIB' }
    return { kind: 'zlib', ext: '.zlib', label: 'ZLIB' }
  }
  if (buf[0] === 0x13 && buf[1] === 0xda) return { kind: 'container', ext: '.13da', label: '13DA 容器' }

  let offset = 0
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) offset = 3
  const first = buf[offset]
  if (first === 0x3c) {
    const head = buf.slice(offset, offset + 200).toString('latin1').toLowerCase()
    if (head.indexOf('<html') >= 0) return { kind: 'html', ext: '.html', label: 'HTML' }
    return { kind: 'xml', ext: '.xml', label: 'XML' }
  }
  if (first === 0x7b || first === 0x5b) return { kind: 'json', ext: '.json', label: 'JSON' }
  if (extHint === '.cfg') return { kind: 'cfg', ext: '.cfg', label: 'CFG' }
  if (extHint === '.pkg') return { kind: 'pkg', ext: '.pkg', label: 'PKG' }
  if (extHint === '.swf') return { kind: 'swf', ext: '.swf', label: 'SWF' }
  if (extHint === '.xml') return { kind: 'xml', ext: '.xml', label: 'XML' }
  if (first === 0x0a || first === 0x08 || first === 0x12 || first === 0x1a || first === 0x22) {
    return { kind: 'protobuf', ext: '.pb', label: 'Protobuf?' }
  }
  if (extHint === '.cfg') return { kind: 'cfg', ext: '.cfg', label: 'CFG' }
  if (extHint === '.pkg') return { kind: 'pkg', ext: '.pkg', label: 'PKG' }
  if (extHint === '.swf') return { kind: 'swf', ext: '.swf', label: 'SWF' }
  if (extHint === '.xml') return { kind: 'xml', ext: '.xml', label: 'XML' }
  if (extHint === '.json') return { kind: 'json', ext: '.json', label: 'JSON' }
  if (extHint === '.js') return { kind: 'js', ext: '.js', label: 'JS' }
  if (extHint === '.css') return { kind: 'css', ext: '.css', label: 'CSS' }
  if (extHint === '.txt') return { kind: 'text', ext: '.txt', label: 'TXT' }
  return { kind: 'binary', ext: extHint || '.bin', label: '二进制' }
}

function imageSize (buf, ext) {
  try {
    if (ext === '.png' && buf.length >= 24) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
    if (ext === '.gif' && buf.length >= 10) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
    }
    if (ext === '.bmp' && buf.length >= 26) {
      return { width: Math.abs(buf.readInt32LE(18)), height: Math.abs(buf.readInt32LE(22)) }
    }
    if (ext === '.jpg') {
      let p = 2
      while (p + 9 < buf.length) {
        if (buf[p] !== 0xff) { p++; continue }
        const marker = buf[p + 1]
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { p += 2; continue }
        if (p + 4 > buf.length) break
        const len = buf.readUInt16BE(p + 2)
        if (len < 2) break
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buf.readUInt16BE(p + 5), width: buf.readUInt16BE(p + 7) }
        }
        p += 2 + len
      }
    }
    if (ext === '.webp' && buf.length >= 30) {
      const kind = buf.slice(12, 16).toString('latin1')
      if (kind === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
      if (kind === 'VP8L') {
        const b = buf.readUInt32LE(21)
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }
      }
      if (kind === 'VP8X') {
        return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 }
      }
    }
  } catch (e) { /* ignore */ }
  return null
}

function amf0Decode (buf, pos, end) {
  if (pos >= end) return null
  const type = buf[pos++]
  if (type === 0x00) {
    const v = buf.readDoubleBE(pos)
    return { value: v, next: pos + 8 }
  }
  if (type === 0x01) return { value: !!buf[pos], next: pos + 1 }
  if (type === 0x02) {
    if (pos + 2 > end) return null
    const len = buf.readUInt16BE(pos); pos += 2
    return { value: buf.slice(pos, pos + len).toString('utf8'), next: pos + len }
  }
  if (type === 0x03) return { value: null, next: pos } // object: caller handles
  if (type === 0x05) return { value: null, next: pos }
  if (type === 0x06) return { value: null, next: pos }
  if (type === 0x08) {
    if (pos + 4 > end) return null
    const count = buf.readUInt32BE(pos); pos += 4
    const obj = {}
    let i = 0
    while (pos + 3 <= end && i <= count) {
      const keyLen = buf.readUInt16BE(pos); pos += 2
      if (keyLen === 0 && buf[pos] === 0x09) { pos++; break }
      const key = buf.slice(pos, pos + keyLen).toString('utf8'); pos += keyLen
      const v = amf0Decode(buf, pos, end)
      if (!v) break
      obj[key] = v.value
      pos = v.next
      i++
    }
    return { value: obj, next: pos }
  }
  if (type === 0x0a) {
    if (pos + 4 > end) return null
    const count = buf.readUInt32BE(pos); pos += 4
    const arr = []
    for (let i = 0; i < count; i++) {
      const v = amf0Decode(buf, pos, end)
      if (!v) break
      arr.push(v.value)
      pos = v.next
    }
    return { value: arr, next: pos }
  }
  if (type === 0x0b) return { value: buf.readDoubleBE(pos), next: pos + 8 }
  if (type === 0x0c || type === 0x0f) {
    if (pos + 4 > end) return null
    const len = buf.readUInt32BE(pos); pos += 4
    return { value: buf.slice(pos, pos + len).toString('utf8'), next: pos + len }
  }
  if (type === 0x10) {
    if (pos + 2 > end) return null
    const len = buf.readUInt16BE(pos); pos += 2
    const obj = {}
    for (let i = 0; i < len; i++) {
      const k = amf0Decode(buf, pos, end)
      if (!k) break
      pos = k.next
      const v = amf0Decode(buf, pos, end)
      if (!v) break
      obj[k.value] = v.value
      pos = v.next
    }
    return { value: obj, next: pos }
  }
  return null
}

function flvMeta (buf) {
  const out = { duration: 0, width: 0, height: 0, videoCodec: '', audioCodec: '', hasVideo: false, hasAudio: false, size: buf.length }
  try {
    if (buf.length < 9 || buf.slice(0, 3).toString('latin1') !== 'FLV') return out
    const flags = buf[4]
    out.hasVideo = !!(flags & 0x01)
    out.hasAudio = !!(flags & 0x04)
    const dataOffset = buf.readUInt32BE(5)
    let pos = dataOffset + 4
    while (pos + 11 <= buf.length) {
      const type = buf[pos]
      const size = buf.readUIntBE(pos + 1, 3)
      const dataStart = pos + 11
      const dataEnd = dataStart + size
      if (dataEnd > buf.length) break
      if (type === 18) {
        const name = amf0Decode(buf, dataStart, dataEnd)
        if (name && name.value === 'onMetaData') {
          const meta = amf0Decode(buf, name.next, dataEnd)
          if (meta && meta.value && typeof meta.value === 'object') {
            const m = meta.value
            if (typeof m.duration === 'number') out.duration = m.duration
            if (typeof m.width === 'number') out.width = m.width
            if (typeof m.height === 'number') out.height = m.height
            if (m.videocodecid !== undefined) out.videoCodec = String(m.videocodecid)
            if (m.audiocodecid !== undefined) out.audioCodec = String(m.audiocodecid)
          }
        }
      }
      pos = dataEnd + 4
    }
  } catch (e) { /* ignore */ }
  return out
}

function collectUtf8Strings (buf, minLen, maxLen) {
  const out = []
  if (!buf || !buf.length) return out
  let start = -1
  let expect = 0
  const push = (a, b) => {
    if (b - a >= (minLen || 2) && b - a <= (maxLen || 500)) {
      const s = buf.slice(a, b).toString('utf8')
      if (s.indexOf('\uFFFD') < 0 && /[\u4e00-\u9fffA-Za-z0-9]/.test(s)) out.push(s)
    }
  }
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i]
    if (start < 0) {
      if ((c >= 0x20 && c < 0x7f) || c >= 0xc2) { start = i; expect = 0 }
      continue
    }
    if (expect > 0) { expect--; continue }
    if (c >= 0x80 && c < 0xc2) { push(start, i); start = -1; continue }
    if (c >= 0xc2 && c <= 0xdf) { expect = 1; continue }
    if (c >= 0xe0 && c <= 0xef) { expect = 2; continue }
    if (c >= 0xf0 && c <= 0xf4) { expect = 3; continue }
    if (c >= 0x20 && c < 0x7f) continue
    push(start, i)
    start = -1
  }
  if (start >= 0) push(start, buf.length)
  return out
}

function nowStamp () {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}

module.exports = {
  ensureDir,
  sha1,
  formatBytes,
  escapeHtml,
  safeName,
  safeRelPath,
  listFiles,
  readIfExists,
  writeJson,
  writeJsonl,
  writeText,
  csvCell,
  parseHeaderLines,
  headerValue,
  isPrintableUtf8,
  detectText,
  extForMime,
  sniff,
  imageSize,
  flvMeta,
  collectUtf8Strings,
  nowStamp
}
