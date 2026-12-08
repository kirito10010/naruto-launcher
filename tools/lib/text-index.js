'use strict'

const fs = require('fs')
const path = require('path')
const { ensureDir, collectUtf8Strings, sha1 } = require('./util')

function normalize (s) {
  return String(s || '').replace(/\s+/g, ' ').trim()
}

function isUseful (s) {
  if (!s || s.length < 2 || s.length > 500) return false
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) return false
  if (!/[\u4e00-\u9fffA-Za-z]/.test(s)) return false
  if (/^[\s\d.,:;+\-*/%()[\]{}<>|\\_=#@!?'"`~^&]+$/.test(s)) return false
  if (/^(https?:\/\/|data:|javascript:)/i.test(s) && s.length > 160) return false
  return true
}

class TextIndex {
  constructor () {
    this.map = new Map()
    this.added = 0
  }

  add (text, kind, file, source) {
    const s = normalize(text)
    if (!isUseful(s)) return
    const key = s
    const existing = this.map.get(key)
    if (existing) {
      existing.n++
      if (!existing.sources) existing.sources = []
      if (source && existing.sources.length < 4 && existing.sources.indexOf(source) < 0) existing.sources.push(source)
      return
    }
    this.map.set(key, {
      t: s,
      k: kind || 'text',
      f: file || '',
      s: source || '',
      n: 1,
      sources: source ? [source] : []
    })
    this.added++
  }

  addList (list, kind, file) {
    for (const item of list || []) {
      if (typeof item === 'string') this.add(item, kind, file, '')
      else this.add(item.text || item.t, kind, file, item.source || item.s || '')
    }
  }

  addBuffer (buf, kind, file, sourcePrefix) {
    if (!buf || !buf.length) return
    const list = collectUtf8Strings(buf, 3, 200)
    for (const s of list) this.add(s, kind, file, sourcePrefix || '')
  }

  records () {
    return Array.from(this.map.values())
  }

  write (unpackedDir, dataDir) {
    const list = this.records()
    ensureDir(unpackedDir)
    const jsonl = path.join(unpackedDir, 'text-index.jsonl')
    fs.writeFileSync(jsonl, list.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    ensureDir(dataDir)
    const js = 'window.NARUTO_TEXT = ' + JSON.stringify(list) + ';\n'
    fs.writeFileSync(path.join(dataDir, 'text.js'), js, 'utf8')
    return {
      entries: list.length,
      bytes: Buffer.byteLength(js),
      file: 'data/text.js',
      jsonl
    }
  }
}

module.exports = { TextIndex, normalize }
