'use strict'

const zlib = require('zlib')
const { collectUtf8Strings } = require('./util')

const MAX_PER_SWF = 2000
const MAX_STRINGS_PER_SWF = 5000

class BitReader {
  constructor (buf, pos) {
    this.buf = buf
    this.bitPos = (pos || 0) * 8
  }

  readUB (n) {
    let value = 0
    for (let i = 0; i < n; i++) {
      const byte = this.buf[this.bitPos >> 3] || 0
      const bit = (byte >> (7 - (this.bitPos & 7))) & 1
      value = (value << 1) | bit
      this.bitPos++
    }
    return value >>> 0
  }

  readSB (n) {
    if (!n) return 0
    const v = this.readUB(n)
    const sign = 1 << (n - 1)
    return (v & sign) ? v - (sign << 1) : v
  }

  align () {
    this.bitPos = (this.bitPos + 7) & ~7
  }

  bytePos () {
    return Math.ceil(this.bitPos / 8)
  }
}

function inflateCws (buf) {
  try {
    const body = zlib.inflateSync(buf.slice(8))
    return Buffer.concat([Buffer.from('FWS', 'latin1'), buf.slice(3, 8), body])
  } catch (e) {
    return null
  }
}

function decompressSwf (buf) {
  if (!buf || buf.length < 8) return null
  const sig = buf.slice(0, 3).toString('latin1')
  if (sig === 'FWS') return { swf: buf, signature: sig, compressed: false }
  if (sig === 'CWS') {
    const out = inflateCws(buf)
    if (!out) return { swf: buf, signature: sig, compressed: true, error: 'CWS 解压失败' }
    return { swf: out, signature: sig, compressed: true }
  }
  if (sig === 'ZWS') return { swf: buf, signature: sig, compressed: true, error: 'ZWS（LZMA）未解压' }
  return null
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c
  }
  return table
})()

function crc32 (buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk (type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crc])
}

function encodePng (width, height, rgba) {
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function decodeLossless (body, withAlpha) {
  try {
    const format = body[2]
    const width = body.readUInt16LE(3)
    const height = body.readUInt16LE(5)
    let pos = 7
    let colorCount = 0
    if (format === 3) {
      colorCount = body[pos] + 1
      pos += 1
    }
    const raw = zlib.inflateSync(body.slice(pos))
    const rgba = Buffer.alloc(width * height * 4)
    if (format === 3) {
      const entry = withAlpha ? 4 : 3
      const tableSize = colorCount * entry
      const rowBytes = Math.ceil(width / 4) * 4
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = raw[tableSize + y * rowBytes + x]
          const base = idx * entry
          const o = (y * width + x) * 4
          rgba[o] = raw[base]
          rgba[o + 1] = raw[base + 1]
          rgba[o + 2] = raw[base + 2]
          rgba[o + 3] = withAlpha ? raw[base + 3] : 255
        }
      }
    } else if (format === 4) {
      const rowBytes = Math.ceil(width * 2 / 4) * 4
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const p = y * rowBytes + x * 2
          const v = raw[p] | (raw[p + 1] << 8)
          const o = (y * width + x) * 4
          rgba[o] = Math.round(((v >> 10) & 0x1f) * 255 / 31)
          rgba[o + 1] = Math.round(((v >> 5) & 0x1f) * 255 / 31)
          rgba[o + 2] = Math.round((v & 0x1f) * 255 / 31)
          rgba[o + 3] = 255
        }
      }
    } else if (format === 5) {
      const rowBytes = width * 4
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const p = y * rowBytes + x * 4
          const o = (y * width + x) * 4
          rgba[o] = raw[p + 1]
          rgba[o + 1] = raw[p + 2]
          rgba[o + 2] = raw[p + 3]
          rgba[o + 3] = withAlpha ? raw[p] : 255
        }
      }
    } else {
      return null
    }
    return { width, height, png: encodePng(width, height, rgba) }
  } catch (e) {
    return null
  }
}

function mp3FromSound (body) {
  const format = body[2] >> 4
  const sampleRate = [5512, 11025, 22050, 44100][(body[2] >> 2) & 0x03]
  const sampleSize = (body[2] >> 1) & 1 ? 16 : 8
  const stereo = body[2] & 1
  const data = body.slice(7)
  if (format === 2) return { ext: '.mp3', data }
  if (format === 0) {
    const channels = stereo ? 2 : 1
    const byteRate = sampleRate * channels * sampleSize / 8
    const header = Buffer.alloc(44)
    header.write('RIFF', 0, 'latin1')
    header.writeUInt32LE(36 + data.length, 4)
    header.write('WAVE', 8, 'latin1')
    header.write('fmt ', 12, 'latin1')
    header.writeUInt32LE(16, 16)
    header.writeUInt16LE(1, 20)
    header.writeUInt16LE(channels, 22)
    header.writeUInt32LE(sampleRate, 24)
    header.writeUInt32LE(byteRate, 28)
    header.writeUInt16LE(channels * sampleSize / 8, 32)
    header.writeUInt16LE(sampleSize, 34)
    header.write('data', 36, 'latin1')
    header.writeUInt32LE(data.length, 40)
    return { ext: '.wav', data: Buffer.concat([header, data]) }
  }
  return null
}

function readSwfString (buf, pos, end) {
  let out = ''
  while (pos < end && buf[pos] !== 0) {
    out += String.fromCharCode(buf[pos])
    pos++
  }
  return { value: out, next: pos + 1 }
}

function addImage (state, id, data, ext) {
  if (!data || data.length < 16) return
  if (state.images.length >= MAX_PER_SWF) {
    state.warnings.add('超过单 SWF 素材上限，后续已跳过')
    return
  }
  state.images.push({ id, ext, data })
}

function addAudio (state, id, data, ext) {
  if (!data || data.length < 16 || state.audio.length >= MAX_PER_SWF) return
  state.audio.push({ id, ext, data })
}

function addBinary (state, id, data) {
  if (!data || data.length < 4 || state.binaries.length >= MAX_PER_SWF) return
  state.binaries.push({ id, data })
}

function addStrings (state, buf) {
  if (state.strings.length >= MAX_STRINGS_PER_SWF) return
  const list = collectUtf8Strings(buf, 3, 200)
  for (const s of list) {
    if (state.strings.length >= MAX_STRINGS_PER_SWF) break
    if (state.stringSeen.has(s)) continue
    state.stringSeen.add(s)
    state.strings.push(s)
  }
}

function handleSwfTag (code, body, state, depth) {
  state.tagCounts[code] = (state.tagCounts[code] || 0) + 1
  if (code === 1) {
    if (depth === 0) state.showFrameCount++
    return
  }
  if (code === 8) {
    state.jpegTables = body
    return
  }
  if (code === 6) {
    if (body.length < 2) return
    const id = body.readUInt16LE(0)
    let jpeg = body.slice(2)
    if (state.jpegTables && state.jpegTables.length > 4 && jpeg.length > 2 && jpeg[0] === 0xff && jpeg[1] === 0xd8) {
      const tables = state.jpegTables
      if (tables[0] === 0xff && tables[1] === 0xd8) {
        jpeg = Buffer.concat([tables.slice(0, Math.max(0, tables.length - 2)), jpeg.slice(2)])
      } else {
        jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), tables, jpeg.slice(2)])
      }
    }
    addImage(state, id, jpeg, '.jpg')
    return
  }
  if (code === 21 || code === 35 || code === 90) {
    if (body.length < 2) return
    const id = body.readUInt16LE(0)
    let data = body.slice(2)
    if (code === 35 && body.length >= 6) {
      const alphaOffset = body.readUInt32LE(2)
      data = body.slice(6, 6 + alphaOffset)
      state.warnings.add('DefineBitsJPEG3 alpha 通道已忽略')
    } else if (code === 90 && body.length >= 4) {
      data = body.slice(4)
      state.warnings.add('DefineBitsJPEG4 deblock 参数已忽略')
    }
    const head = data.slice(0, 8)
    if (head.slice(0, 3).toString('hex') === 'ffd8ff') addImage(state, id, data, '.jpg')
    else if (head.slice(0, 4).toString('hex') === '89504e47') addImage(state, id, data, '.png')
    else if (head.slice(0, 3).toString('latin1') === 'GIF') addImage(state, id, data, '.gif')
    return
  }
  if (code === 20 || code === 36) {
    if (body.length < 7) return
    const id = body.readUInt16LE(0)
    const decoded = decodeLossless(body, code === 36)
    if (decoded) addImage(state, id, decoded.png, '.png')
    return
  }
  if (code === 14) {
    if (body.length < 7) return
    const id = body.readUInt16LE(0)
    const sound = mp3FromSound(body)
    if (sound) addAudio(state, id, sound.data, sound.ext)
    return
  }
  if (code === 39 && depth < 4) {
    if (body.length < 4) return
    state.spriteCount++
    parseSwfTags(body, 4, body.length, state, depth + 1)
    return
  }
  if (code === 56) {
    if (body.length < 2) return
    const count = body.readUInt16LE(0)
    let p = 2
    for (let i = 0; i < count && p + 2 <= body.length; i++) {
      const id = body.readUInt16LE(p)
      p += 2
      const s = readSwfString(body, p, body.length)
      p = s.next
      if (s.value) state.exports[id] = s.value
    }
    return
  }
  if (code === 76) {
    if (body.length < 2) return
    const count = body.readUInt16LE(0)
    let p = 2
    for (let i = 0; i < count && p + 2 <= body.length; i++) {
      const id = body.readUInt16LE(p)
      p += 2
      const s = readSwfString(body, p, body.length)
      p = s.next
      if (s.value) state.symbols[id] = s.value
    }
    return
  }
  if (code === 87) {
    if (body.length < 6) return
    const id = body.readUInt16LE(0)
    addBinary(state, id, body.slice(6))
    return
  }
  if (code === 60) {
    if (body.length < 9) return
    const id = body.readUInt16LE(0)
    const numFrames = body.readUInt16LE(2)
    const width = body.readUInt16LE(4)
    const height = body.readUInt16LE(6)
    const flags = body[8]
    const codec = (flags >> 1) & 0x07
    const codecName = { 1: 'H.263', 2: 'ScreenVideo', 3: 'VP6', 4: 'VP6A', 5: 'H.264' }[codec] || ('codec' + codec)
    state.videoStreams.push({ id, numFrames, width, height, codec, codecName })
    return
  }
  if (code === 61) {
    state.videoFrames = (state.videoFrames || 0) + 1
    return
  }
  if (code === 77) {
    const text = body.toString('utf8')
    state.metadata = (state.metadata ? state.metadata + '\n' : '') + text
    addStrings(state, body)
    return
  }
  if (code === 11 || code === 33 || code === 37 || code === 12 || code === 59 || code === 82 || code === 88 || code === 72) {
    addStrings(state, body)
    return
  }
}

function parseSwfTags (buf, start, end, state, depth) {
  let pos = start
  while (pos + 2 <= end) {
    const codeLength = buf.readUInt16LE(pos)
    pos += 2
    const code = codeLength >> 6
    let len = codeLength & 0x3f
    if (len === 0x3f) {
      if (pos + 4 > end) break
      len = buf.readUInt32LE(pos)
      pos += 4
    }
    if (code === 0) break
    if (pos + len > end) break
    const body = buf.slice(pos, pos + len)
    handleSwfTag(code, body, state, depth)
    pos += len
  }
}

function parseSwfHeader (swf) {
  const info = {
    signature: 'FWS',
    version: swf[3],
    fileLength: swf.readUInt32LE(4),
    frameRate: 0,
    frameCount: 0,
    stage: { width: 0, height: 0 },
    tagsStart: 8
  }
  try {
    const reader = new BitReader(swf, 8)
    const nbits = reader.readUB(5)
    const xMin = reader.readSB(nbits)
    const xMax = reader.readSB(nbits)
    const yMin = reader.readSB(nbits)
    const yMax = reader.readSB(nbits)
    reader.align()
    const pos = reader.bytePos()
    info.frameRate = swf.readUInt16LE(pos) / 256
    info.frameCount = swf.readUInt16LE(pos + 2)
    info.stage = {
      width: Math.round(Math.abs(xMax - xMin) / 20),
      height: Math.round(Math.abs(yMax - yMin) / 20)
    }
    info.tagsStart = pos + 4
  } catch (e) {
    info.tagsStart = 8
  }
  return info
}

function parseSwf (buf) {
  const dec = decompressSwf(buf)
  if (!dec) return null
  const info = parseSwfHeader(dec.swf)
  info.originalSignature = dec.signature
  info.compressed = dec.compressed
  info.originalBytes = buf.length
  info.outputBytes = dec.swf.length
  info.unsupported = dec.error || ''
  const state = {
    version: info.version,
    images: [],
    audio: [],
    binaries: [],
    exports: {},
    symbols: {},
    tagCounts: {},
    warnings: new Set(),
    jpegTables: null,
    showFrameCount: 0,
    spriteCount: 0,
    videoStreams: [],
    videoFrames: 0,
    strings: [],
    stringSeen: new Set(),
    metadata: ''
  }
  if (dec.error && dec.signature === 'ZWS') {
    state.warnings.add('ZWS（LZMA）未解压，无法解析标签')
  } else {
    parseSwfTags(dec.swf, info.tagsStart, dec.swf.length, state, 0)
  }
  info.tagCounts = state.tagCounts
  info.showFrameCount = state.showFrameCount
  info.spriteCount = state.spriteCount
  info.videoStreams = state.videoStreams
  info.videoFrames = state.videoFrames
  info.animation = state.showFrameCount > 1 || state.spriteCount > 0 || info.frameCount > 1
  return {
    swf: dec.swf,
    info,
    images: state.images,
    audio: state.audio,
    binaries: state.binaries,
    strings: state.strings,
    metadata: state.metadata,
    warnings: Array.from(state.warnings),
    exports: state.exports,
    symbols: state.symbols
  }
}

function assetName (parsed, id) {
  return parsed.exports[id] || parsed.symbols[id] || ('char_' + id)
}

module.exports = {
  decompressSwf,
  parseSwf,
  parseSwfHeader,
  assetName,
  encodePng,
  decodeLossless,
  mp3FromSound
}
