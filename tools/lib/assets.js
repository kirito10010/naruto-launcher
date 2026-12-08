'use strict'

const fs = require('fs')
const path = require('path')
const {
  ensureDir, sha1, safeName, imageSize, flvMeta, sniff, formatBytes
} = require('./util')

function extOf (p) {
  try { return path.extname(String(p).split('?')[0]).toLowerCase() } catch (e) { return '' }
}

function baseOf (p) {
  try {
    const s = String(p).split('?')[0]
    const b = path.basename(s)
    return b ? b.slice(0, b.length - path.extname(b).length) : ''
  } catch (e) { return '' }
}

class AssetStore {
  constructor (assetsRoot) {
    this.root = assetsRoot
    this.byHash = new Map()
    this.byPath = new Map()
    this.records = []
    this.stats = { count: 0, bytes: 0, duplicates: 0, kinds: {}, categories: {} }
    ensureDir(assetsRoot)
  }

  _kindDir (kind, category, meta) {
    const cat = safeName(category || 'other', 80).replace(/_/g, '/')
    if (kind === 'image') return 'images/network/' + cat
    if (kind === 'audio') return 'audio/network/' + cat
    if (kind === 'video') return 'video/' + cat
    if (kind === 'animation') return 'animation/' + cat
    if (kind === 'swf') return 'swf/' + cat
    if (kind === 'binary') return 'binary/' + cat
    if (kind === 'config') return 'config/' + cat
    if (kind === 'text') return 'text/' + cat
    return 'other/' + cat
  }

  _uniquePath (dir, base, ext, hash) {
    const relDir = dir.replace(/\/+/g, '/').replace(/^\/|\/$/g, '')
    let name = safeName(base || 'asset', 80)
    let rel = relDir + '/' + name + ext
    const existing = this.byPath.get(rel)
    if (existing && existing !== hash) {
      rel = relDir + '/' + safeName(base || 'asset', 64) + '_' + hash.slice(0, 8) + ext
    }
    return rel
  }

  add (opts) {
    const data = opts.data
    if (!data || !data.length) return null
    const hash = sha1(data)
    const existing = this.byHash.get(hash)
    if (existing) {
      this.stats.duplicates++
      this.addAlias(existing, opts.url || '', opts.source || '', opts.category || '')
      return existing
    }
    const kind = opts.kind || 'binary'
    const ext = (opts.ext || '.bin').startsWith('.') ? opts.ext : '.' + opts.ext
    let dir
    if (opts.dir) dir = opts.dir
    else if (opts.source && /^swf:/.test(opts.source)) {
      const swfName = safeName(opts.swfName || 'swf', 60)
      const sub = kind === 'audio' ? 'audio' : kind === 'binary' ? 'binary' : 'images'
      dir = sub + '/swf/' + swfName
    } else {
      dir = this._kindDir(kind, opts.category, opts.meta)
    }
    const base = opts.base || baseOf(opts.realPath || opts.url)
    const rel = this._uniquePath(dir, base, ext, hash)
    const full = path.join(this.root, rel)
    ensureDir(path.dirname(full))
    fs.writeFileSync(full, data)
    const record = {
      id: hash,
      kind,
      file: rel.replace(/\\/g, '/'),
      size: data.length,
      hash,
      ext,
      url: opts.url || '',
      realPath: opts.realPath || '',
      source: opts.source || 'network',
      category: opts.category || '',
      note: opts.note || '',
      aliases: []
    }
    if (kind === 'image' || ext === '.png' || ext === '.jpg' || ext === '.gif' || ext === '.webp' || ext === '.bmp') {
      const size = imageSize(data, ext)
      if (size) { record.width = size.width; record.height = size.height }
    }
    if (kind === 'video' || ext === '.flv') {
      const meta = flvMeta(data)
      record.video = meta
    }
    if (opts.meta && typeof opts.meta === 'object') Object.assign(record, opts.meta)
    this.records.push(record)
    this.byHash.set(hash, record)
    this.byPath.set(record.file, hash)
    this.stats.count++
    this.stats.bytes += data.length
    this.stats.kinds[kind] = (this.stats.kinds[kind] || 0) + 1
    const cat = record.category || 'other'
    this.stats.categories[cat] = this.stats.categories[cat] || { count: 0, bytes: 0 }
    this.stats.categories[cat].count++
    this.stats.categories[cat].bytes += data.length
    return record
  }

  addAlias (record, url, source, category) {
    if (!record || !url) return
    if (record.url === url) return
    if ((record.aliases || []).some((a) => a.url === url)) return
    record.aliases = record.aliases || []
    record.aliases.push({ url, source: source || '', category: category || '' })
  }

  addNetwork (opts) {
    const data = opts.data
    const info = sniff(data, opts.realPath || opts.url, opts.mime)
    let kind = opts.kind || info.kind
    let ext = opts.ext || info.ext
    if (kind === 'html' || kind === 'js' || kind === 'css') kind = 'text'
    if (kind === 'xml' || kind === 'json') kind = 'config'
    if (kind === 'cfg' || kind === 'pkg') kind = 'config'
    if (kind === 'zlib' || kind === 'gzip' || kind === 'zip' || kind === 'lzma' || kind === 'container') kind = 'binary'
    if (kind === 'protobuf') kind = 'binary'
    if (kind === 'text') ext = ext || '.txt'
    return this.add({
      data,
      kind,
      ext,
      url: opts.url,
      realPath: opts.realPath,
      source: opts.source || 'network',
      category: opts.category,
      base: opts.base,
      note: opts.note,
      meta: opts.meta
    })
  }

  addFile (rel, data) {
    const full = path.join(this.root, rel)
    ensureDir(path.dirname(full))
    fs.writeFileSync(full, data)
    return rel.replace(/\\/g, '/')
  }

  writeText (rel, text) {
    return this.addFile(rel, Buffer.from(text, 'utf8'))
  }

  summary () {
    const kinds = {}
    for (const r of this.records) {
      kinds[r.kind] = kinds[r.kind] || { count: 0, bytes: 0 }
      kinds[r.kind].count++
      kinds[r.kind].bytes += r.size
    }
    return {
      count: this.records.length,
      bytes: this.stats.bytes,
      bytesText: formatBytes(this.stats.bytes),
      duplicates: this.stats.duplicates,
      kinds,
      categories: Object.entries(this.stats.categories)
        .map(([name, v]) => ({ name, count: v.count, bytes: v.bytes }))
        .sort((a, b) => b.bytes - a.bytes)
    }
  }
}

module.exports = { AssetStore, extOf, baseOf }
