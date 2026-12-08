'use strict'

const zlib = require('zlib')
const path = require('path')
const { detectText, collectUtf8Strings } = require('./util')

function inflateAny (buf) {
  if (!buf || !buf.length) return { data: buf || Buffer.alloc(0), method: 'empty' }
  if (buf[0] === 0x78) {
    try { return { data: zlib.inflateSync(buf), method: 'zlib' } } catch (e) { /* try raw */ }
    try { return { data: zlib.inflateRawSync(buf), method: 'deflate-raw' } } catch (e) { /* ignore */ }
    return { data: buf, method: 'none', error: 'zlib 解压失败（可能是 78 FD 自定义压缩）' }
  }
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    try { return { data: zlib.gunzipSync(buf), method: 'gzip' } } catch (e) { return { data: buf, method: 'none', error: 'gzip 解压失败' } }
  }
  return { data: buf, method: 'none' }
}

function readVarintLE (buf, pos, end) {
  let value = 0
  while (pos < end) {
    const b = buf[pos++]
    value = value * 128 + (b & 0x7f)
    if (!(b & 0x80)) return { value, next: pos }
  }
  return null
}

function readLenString (buf, pos, end) {
  const v = readVarintLE(buf, pos, end)
  if (!v) return null
  if (!(v.value & 1)) return null
  const len = v.value >>> 1
  if (len < 1 || len > 300 || v.next + len > end) return null
  const raw = buf.slice(v.next, v.next + len)
  const text = raw.toString('utf8')
  if (text.indexOf('\uFFFD') >= 0) return null
  return { value: text, next: v.next + len, raw }
}

function isFieldName (s) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s || '')
}

function findTableAndFields (data) {
  let table = ''
  let tableStart = -1
  let tableEnd = -1
  const maxScan = Math.min(data.length, 8192)
  for (let off = 0; off < maxScan; off++) {
    const s = readLenString(data, off, data.length)
    if (!s) continue
    if (isFieldName(s.value) && /(CFG|Config|Configuration)$/i.test(s.value)) {
      table = s.value
      tableStart = off
      tableEnd = s.next
      break
    }
  }
  if (!table) {
    // 有些表名不在开头，放宽为任意以 CFG/Config 结尾的 ASCII 串
    for (let off = 0; off < maxScan; off++) {
      const s = readLenString(data, off, data.length)
      if (!s) continue
      if (isFieldName(s.value) && /CFG|Config/i.test(s.value) && s.value.length >= 4) {
        table = s.value
        tableStart = off
        tableEnd = s.next
        break
      }
    }
  }
  const fields = []
  let fieldsEnd = tableEnd
  if (tableEnd >= 0) {
    let p = tableEnd
    let invalidRun = 0
    while (p < data.length && invalidRun < 8 && fields.length < 200) {
      const b = data[p]
      if (b === 0x04 || b === 0x03 || b === 0x0A) break
      if (b === 0x11 && /^\d{8}$/.test(data.slice(p + 1, p + 9).toString('latin1'))) break
      const s = readLenString(data, p, data.length)
      if (s && isFieldName(s.value) && s.value.length <= 40) {
        fields.push(s.value)
        p = s.next
        fieldsEnd = p
        invalidRun = 0
      } else {
        p++
        invalidRun++
      }
    }
  }
  if (!fields.length) fieldsEnd = Math.max(tableEnd, 0)
  return { table, tableStart, tableEnd, fields, fieldsEnd }
}

function findRecordStarts (data, from) {
  const out = []
  for (let i = Math.max(0, from); i + 8 < data.length; i++) {
    if (data[i] !== 0x11) continue
    const id = data.slice(i + 1, i + 9).toString('latin1')
    if (/^\d{8}$/.test(id)) out.push({ off: i, id })
  }
  return out
}

function findPlainRows (data, from) {
  const out = []
  for (let i = Math.max(0, from); i + 1 < data.length; i++) {
    if (data[i] === 0x0a && data[i + 1] === 0x05) out.push({ off: i })
  }
  return out
}

function readCells (buf, start, end, fields) {
  const cells = []
  let p = start
  while (p < end) {
    const b = buf[p]
    if (b === 0x11) break
    if (b === 0x04) {
      const v = readVarintLE(buf, p + 1, end)
      if (!v) { p++; continue }
      cells.push({ t: 'i', v: v.value })
      p = v.next
      continue
    }
    if (b === 0x06) {
      const v = readVarintLE(buf, p + 1, end)
      if (!v) { p++; continue }
      const len = v.value >>> 1
      if (len < 0 || v.next + len > end) { p++; continue }
      const raw = buf.slice(v.next, v.next + len)
      const text = raw.toString('utf8')
      cells.push({ t: 's', v: text.indexOf('\uFFFD') >= 0 ? raw.toString('latin1') : text })
      p = v.next + len
      continue
    }
    if (b === 0x05) {
      if (p + 9 > end) break
      let v = buf.readDoubleLE(p + 1)
      if (!Number.isFinite(v)) v = buf.readDoubleBE(p + 1)
      cells.push({ t: 'd', v })
      p += 9
      continue
    }
    // 0x03 / 0x09 / 0x0A 等未知类型：只跳过标记本身，让后续 0x04/0x06 仍能被识别
    p++
  }
  const named = {}
  for (let i = 0; i < cells.length; i++) {
    const name = fields[i] || ('cell' + (i + 1))
    if (named[name] === undefined) named[name] = cells[i].v
    else if (Array.isArray(named[name])) named[name].push(cells[i].v)
    else named[name] = [named[name], cells[i].v]
  }
  return { cells, named }
}

function keyFields (record, fields) {
  const named = record.named || {}
  const lower = {}
  for (const k of Object.keys(named)) lower[k.toLowerCase()] = named[k]
  const strings = record.cells
    .filter((c) => c.t === 's' && c.v && String(c.v).trim())
    .map((c) => String(c.v).trim())
    .filter((s) => !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s) && /[\u4e00-\u9fffA-Za-z]/.test(s))
  const pick = (...names) => {
    for (const n of names) {
      if (lower[n] !== undefined && lower[n] !== '') return lower[n]
    }
    return ''
  }
  const pickNumber = (...names) => {
    for (const n of names) {
      const v = lower[n]
      if (typeof v === 'number' && Number.isFinite(v)) return v
    }
    return ''
  }
  const clean = (s) => String(s === undefined || s === null ? '' : s).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
  const keys = {}
  keys.id = record.id
  const name = pick('name', 'nickname', 'title', 'itemname')
  keys.name = typeof name === 'string' && name.trim() ? clean(name) : clean(strings[0] || '')
  const descCandidates = strings.filter((s) => s !== keys.name)
  const longest = descCandidates.sort((a, b) => b.length - a.length)[0] || ''
  const namedDesc = pick('desc', 'description', 'gaindesc', 'tips', 'explain')
  keys.desc = (typeof namedDesc === 'string' && namedDesc.trim().length >= 4) ? clean(namedDesc) : clean(longest)
  const src = pick('src', 'icon', 'iconid', 'resid')
  keys.src = (typeof src === 'number' && src > 0 && src <= 99999999) ? src : ''
  keys.type = pickNumber('type', 'itemtype')
  keys.price = pickNumber('price', 'defaultprice', 'tupoprice')
  keys.num = pickNumber('num', 'count', 'maxnum', 'usemax')
  return keys
}

function parseCfg (buf, name) {
  const inflated = inflateAny(buf)
  const data = inflated.data
  const warnings = []
  if (inflated.error) warnings.push(inflated.error)
  const meta = findTableAndFields(data)
  const table = meta.table || path.basename(String(name || 'cfg'), path.extname(String(name || '')))
  const keyed = findRecordStarts(data, meta.fieldsEnd)
  const plain = findPlainRows(data, meta.fieldsEnd)
  const usePlain = keyed.length < 10 || (plain.length > keyed.length * 4)
  const records = []
  const pushRecord = (id, start, end) => {
    const { cells, named } = readCells(data, start, end, meta.fields)
    if (!cells.length && !id) return
    if (!id) {
      const idv = named.id !== undefined ? named.id : named.rewardId
      if (typeof idv === 'number' && idv > 0 && idv < 1e12) id = String(idv)
      else {
        const digitString = cells.find((c) => c.t === 's' && /^\d{6,12}$/.test(String(c.v)))
        id = digitString ? digitString.v : ('row-' + (records.length + 1))
      }
    }
    const rec = { id, cells, named, key: null }
    rec.key = keyFields(rec, meta.fields)
    records.push(rec)
  }
  if (usePlain) {
    const firstEnd = plain.length ? plain[0].off : data.length
    if (meta.fieldsEnd < firstEnd) pushRecord('', meta.fieldsEnd, firstEnd)
    for (let i = 0; i < plain.length; i++) {
      const start = plain[i].off + 2
      const end = i + 1 < plain.length ? plain[i + 1].off : data.length
      if (end > start) pushRecord('', start, end)
    }
  } else {
    let headerKey = ''
    for (const r of findRecordStarts(data, 0)) {
      if (r.off < meta.fieldsEnd) { headerKey = r.id; break }
    }
    if (headerKey) {
      const firstEnd = keyed.length ? keyed[0].off : data.length
      pushRecord(headerKey, meta.fieldsEnd, firstEnd)
    }
    for (let i = 0; i < keyed.length; i++) {
      const cur = keyed[i]
      const next = i + 1 < keyed.length ? keyed[i + 1].off : data.length
      pushRecord(cur.id, cur.off + 9, next)
    }
  }
  return {
    table,
    fields: meta.fields,
    fieldsEnd: meta.fieldsEnd,
    records,
    data,
    inflatedMethod: inflated.method,
    warnings
  }
}

function parsePkg (buf) {
  const inflated = inflateAny(buf)
  const data = inflated.data
  const files = []
  const warnings = []
  if (inflated.error) warnings.push(inflated.error)
  let off = 0
  while (off + 2 <= data.length) {
    const nameLen = data.readUInt16BE(off)
    if (!nameLen || nameLen > 512 || off + 2 + nameLen + 4 > data.length) break
    const nameBuf = data.slice(off + 2, off + 2 + nameLen)
    const name = nameBuf.toString('utf8')
    if (name.indexOf('\uFFFD') >= 0 || !name || /[\x00-\x1f]/.test(name)) break
    off += 2 + nameLen
    const len = data.readUInt32BE(off)
    off += 4
    if (len > data.length - off) break
    const content = data.slice(off, off + len)
    off += len
    files.push({ name, content, size: len, offset: off - len })
  }
  return { data, files, warnings, inflatedMethod: inflated.method }
}

function decodeXml (buf) {
  const inflated = inflateAny(buf)
  const text = detectText(inflated.data)
  return { data: inflated.data, text: text.text, encoding: text.encoding, warnings: inflated.error ? [inflated.error] : [] }
}

function decodeHtmlEntities (s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
}

function extractXmlStrings (text) {
  const out = []
  const seen = new Set()
  const push = (value, kind) => {
    const s = String(value || '').trim()
    if (!s || s.length < 2 || s.length > 500) return
    if (/^[\s\d.,:;+\-*/%()[\]{}<>|\\]+$/.test(s)) return
    if (seen.has(s)) return
    seen.add(s)
    out.push({ text: s, kind })
  }
  const body = String(text || '')
  const textRe = />([^<]+)</g
  let m
  while ((m = textRe.exec(body))) push(decodeHtmlEntities(m[1]), 'xml-text')
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g
  while ((m = attrRe.exec(body))) push(decodeHtmlEntities(m[2]), 'xml-attr')
  const commentRe = /<!--([\s\S]*?)-->/g
  while ((m = commentRe.exec(body))) push(decodeHtmlEntities(m[1]), 'xml-comment')
  return out
}

function extractCfgStrings (parsed) {
  const out = []
  const seen = new Set()
  const push = (value, source) => {
    const s = String(value || '').trim()
    if (!s || s.length < 1 || s.length > 500) return
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) return
    if (seen.has(s)) return
    seen.add(s)
    out.push({ text: s, source })
  }
  for (const field of parsed.fields) push(field, parsed.table + ' / 字段名')
  for (const rec of parsed.records) {
    const base = parsed.table + ' / ' + (rec.id || '?')
    for (let i = 0; i < rec.cells.length; i++) {
      const c = rec.cells[i]
      if (c.t === 's') push(c.v, base + ' / ' + (parsed.fields[i] || ('cell' + (i + 1))))
    }
    if (rec.key && rec.key.name) push(rec.key.name, base + ' / name')
    if (rec.key && rec.key.desc) push(rec.key.desc, base + ' / desc')
  }
  return out
}

module.exports = {
  inflateAny,
  readVarintLE,
  readLenString,
  findTableAndFields,
  findRecordStarts,
  readCells,
  parseCfg,
  parsePkg,
  decodeXml,
  extractXmlStrings,
  extractCfgStrings,
  collectUtf8Strings
}
