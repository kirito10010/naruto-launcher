#!/usr/bin/env node
'use strict'

/**
 * 火影忍者 Online 全量抓包解包 + 离线可视化网站
 *
 * 用法：
 *   node --max-old-space-size=8192 tools/unpack-capture.js "<抓包会话目录>"
 *   node --max-old-space-size=8192 tools/unpack-capture.js "<抓包会话目录>" --out <unpacked> --assets <assets>
 */

const fs = require('fs')
const path = require('path')

const { parseNetlog, writeNetlogAux } = require('./lib/netlog')
const { parseHttpJsonl } = require('./lib/http-jsonl')
const { mergeRequests, normalizeUrl } = require('./lib/merge')
const { extractGameProtocol } = require('./lib/protocol')
const { parseSwf, assetName } = require('./lib/swf')
const {
  inflateAny, parseCfg, parsePkg, decodeXml, extractXmlStrings, extractCfgStrings
} = require('./lib/config')
const { AssetStore, baseOf } = require('./lib/assets')
const { TextIndex } = require('./lib/text-index')
const { writeSite } = require('./lib/site')
const {
  ensureDir, sha1, safeName, safeRelPath, formatBytes, sniff, detectText,
  writeJson, writeJsonl, writeText, csvCell, nowStamp, collectUtf8Strings
} = require('./lib/util')

function parseArgs (argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--no-site') out.noSite = true
    else if (a === '--verbose') out.verbose = true
    else if (a === '--out') out.out = argv[++i]
    else if (a === '--assets') out.assets = argv[++i]
    else if (a === '--port') out.port = Number(argv[++i])
    else if (a === '--max-records') out.maxRecords = Number(argv[++i])
    else if (a.startsWith('--')) out[a.slice(2)] = argv[++i]
    else out._.push(a)
  }
  return out
}

function findFile (dir, prefix, suffix) {
  const files = fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith(suffix))
  if (!files.length) return ''
  files.sort()
  return path.join(dir, files[files.length - 1])
}

function latestSessionDir (root) {
  if (!fs.existsSync(root)) return ''
  const dirs = fs.readdirSync(root)
    .map((f) => path.join(root, f))
    .filter((p) => {
      try { return fs.statSync(p).isDirectory() } catch (e) { return false }
    })
    .sort()
  return dirs.length ? dirs[dirs.length - 1] : ''
}

function valueText (v) {
  if (Array.isArray(v)) return v.map(valueText).join(', ')
  if (v === undefined || v === null) return ''
  return String(v)
}

function renderCfgText (parsed) {
  const lines = []
  lines.push('# ' + parsed.table)
  lines.push('字段: ' + (parsed.fields || []).join(', '))
  lines.push('记录数: ' + parsed.records.length)
  for (const rec of parsed.records) {
    lines.push('')
    lines.push('## ' + (rec.id || '?'))
    const named = rec.named || {}
    const keys = Object.keys(named)
    if (!keys.length) {
      rec.cells.forEach((c, i) => lines.push('cell' + (i + 1) + ' = ' + valueText(c.v)))
    } else {
      for (const k of keys) lines.push(k + ' = ' + valueText(named[k]))
    }
  }
  return lines.join('\n')
}

function collectJsonStrings (value, out, depth) {
  if (depth > 8 || out.length > 5000) return
  if (typeof value === 'string') { out.push(value); return }
  if (Array.isArray(value)) { for (const v of value) collectJsonStrings(v, out, depth + 1); return }
  if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) {
      out.push(k)
      collectJsonStrings(value[k], out, depth + 1)
    }
  }
}

async function main () {
  const startedAt = Date.now()
  const args = parseArgs(process.argv.slice(2))
  const root = path.join(__dirname, '..', '火影全量抓包')
  let sessionDir = args._[0] ? path.resolve(args._[0]) : latestSessionDir(root)
  if (!sessionDir) {
    console.error('用法: node --max-old-space-size=8192 tools/unpack-capture.js "<抓包会话目录>"')
    process.exit(1)
  }
  if (!fs.existsSync(sessionDir)) {
    console.error('目录不存在: ' + sessionDir)
    process.exit(1)
  }
  const outDir = path.resolve(args.out || path.join(sessionDir, 'unpacked'))
  const assetsDir = path.resolve(args.assets || path.join(sessionDir, 'assets'))
  const dataDir = path.join(assetsDir, 'data')
  const port = args.port || 11096
  const maxRecords = args.maxRecords || 5000
  const log = (msg) => console.log('[' + new Date().toLocaleTimeString() + '] ' + msg)

  ;[outDir, path.join(outDir, 'bodies'), path.join(outDir, 'decoded'),
    path.join(outDir, 'game'), path.join(outDir, 'game', 'raw'), path.join(outDir, 'game', 'decoded'),
    path.join(outDir, 'swf'), path.join(outDir, 'swf-export'), assetsDir, dataDir, path.join(dataDir, 'cfg'),
    path.join(assetsDir, 'text', 'cfg'), path.join(assetsDir, 'text', 'xml'), path.join(assetsDir, 'text', 'web')
  ].forEach(ensureDir)

  const netlogFile = findFile(sessionDir, 'netlog-', '.json')
  const httpFile = findFile(sessionDir, 'http-', '.jsonl')
  if (!netlogFile && !httpFile) {
    console.error('目录里没有 netlog-*.json 或 http-*.jsonl: ' + sessionDir)
    process.exit(1)
  }
  log('会话: ' + sessionDir)
  log('netlog: ' + (netlogFile || '无'))
  log('http: ' + (httpFile || '无'))

  const netlog = netlogFile ? parseNetlog(netlogFile) : { requests: [], sockets: [], dns: [], http2: [], bodyBytes: 0, bodyCount: 0, file: '' }
  log('netlog: 事件 ' + (netlog.events || 0) + '，请求 ' + netlog.requests.length + '，正文 ' + formatBytes(netlog.bodyBytes))
  writeNetlogAux(outDir, netlog)

  let http = { requests: [], bodyBytes: 0, bodyCount: 0, file: '', lines: 0 }
  if (httpFile) {
    http = await parseHttpJsonl(httpFile)
    log('http: 行 ' + http.lines + '，请求 ' + http.requests.length + '，正文 ' + formatBytes(http.bodyBytes))
  }

  const merged = mergeRequests(netlog.requests, http.requests)
  log('合并后请求: ' + merged.length)

  const store = new AssetStore(assetsDir)
  const textIndex = new TextIndex()
  const swfRecords = []
  const swfByHash = new Map()
  const configIndex = []
  const configTables = {}
  const cfgByHash = new Map()
  const xmlByHash = new Map()
  const pkgByHash = new Map()
  const warnings = []

  function aliasConfig (entry, meta) {
    if (!entry) return
    entry.sources = entry.sources || []
    if (meta.url && entry.sources.indexOf(meta.url) < 0) entry.sources.push(meta.url)
  }

  function processSwf (buf, meta) {
    const hash = sha1(buf)
    if (swfByHash.has(hash)) {
      const hit = swfByHash.get(hash)
      store.addAlias(hit.asset, meta.url, meta.source, meta.category)
      return hit
    }
    const parsed = parseSwf(buf)
    const name = safeName(meta.name || baseOf(meta.realPath || meta.url) || 'swf', 70)
    if (!parsed) {
      const asset = store.add({
        data: buf, kind: 'binary', ext: '.swf', base: name, url: meta.url,
        realPath: meta.realPath, source: meta.source, category: meta.category,
        note: 'SWF 解析失败，保留原始文件'
      })
      const rec = {
        id: hash, name, file: asset ? asset.file : '', size: buf.length, url: meta.url,
        realPath: meta.realPath, category: meta.category, info: { unsupported: '解析失败' },
        images: [], audio: [], binaries: [], warnings: ['解析失败'], metadata: '', source: meta.source
      }
      swfRecords.push(rec)
      swfByHash.set(hash, { asset, record: rec })
      warnings.push('SWF 解析失败: ' + name)
      return { asset, record: rec }
    }
    const asset = store.add({
      data: parsed.swf, kind: 'swf', ext: '.swf', base: name, url: meta.url,
      realPath: meta.realPath, source: meta.source, category: meta.category,
      dir: 'swf/' + safeRelPath(meta.category || 'other'),
      note: (parsed.info.originalSignature || '') + ' ' + parsed.info.frameCount + ' 帧 / ' + parsed.info.spriteCount + ' Sprite'
    })
    const imageIds = []
    for (const img of parsed.images) {
      const nm = assetName(parsed, img.id)
      const a = store.add({
        data: img.data, kind: 'image', ext: img.ext, base: nm + '_' + img.id,
        url: meta.url, realPath: meta.realPath, source: 'swf:' + name, swfName: name,
        category: 'swf/' + name,
        meta: { swfName: name, charId: img.id, assetName: nm }
      })
      if (a) imageIds.push(a.id)
    }
    const audioIds = []
    for (const snd of parsed.audio) {
      const nm = assetName(parsed, snd.id)
      const a = store.add({
        data: snd.data, kind: 'audio', ext: snd.ext, base: nm + '_' + snd.id,
        url: meta.url, realPath: meta.realPath, source: 'swf:' + name, swfName: name,
        category: 'swf/' + name,
        meta: { swfName: name, charId: snd.id, assetName: nm }
      })
      if (a) audioIds.push(a.id)
    }
    const binaryIds = []
    for (const bin of parsed.binaries) {
      const info = sniff(bin.data, '', '')
      const a = store.add({
        data: bin.data, kind: info.kind === 'image' ? 'image' : info.kind === 'audio' ? 'audio' : 'binary',
        ext: info.ext, base: assetName(parsed, bin.id) + '_' + bin.id,
        url: meta.url, realPath: meta.realPath, source: 'swf:' + name, swfName: name,
        category: 'swf/' + name,
        meta: { swfName: name, charId: bin.id, assetName: assetName(parsed, bin.id) }
      })
      if (a) binaryIds.push(a.id)
    }
    const expBase = safeName(name + '_' + hash.slice(0, 8), 80)
    const expDir = path.join(outDir, 'swf-export', expBase)
    ensureDir(expDir)
    writeJson(path.join(expDir, 'manifest.json'), {
      swf: name,
      file: asset ? asset.file : '',
      url: meta.url,
      realPath: meta.realPath,
      info: parsed.info,
      images: imageIds.length,
      audio: audioIds.length,
      binaries: binaryIds.length,
      warnings: parsed.warnings,
      tagCounts: parsed.info.tagCounts,
      metadata: parsed.metadata
    })
    for (const s of parsed.strings) textIndex.add(s, 'swf', asset ? asset.file : '', 'SWF ' + name)
    if (parsed.metadata) textIndex.add(parsed.metadata, 'swf', asset ? asset.file : '', 'SWF metadata ' + name)
    const rec = {
      id: hash,
      name,
      file: asset ? asset.file : '',
      size: asset ? asset.size : buf.length,
      url: meta.url,
      realPath: meta.realPath,
      category: meta.category,
      info: parsed.info,
      images: imageIds,
      audio: audioIds,
      binaries: binaryIds,
      warnings: parsed.warnings,
      metadata: parsed.metadata,
      source: meta.source
    }
    swfRecords.push(rec)
    swfByHash.set(hash, { asset, record: rec })
    return { asset, record: rec }
  }

  function processCfg (buf, meta) {
    const hash = sha1(buf)
    if (cfgByHash.has(hash)) {
      const hit = cfgByHash.get(hash)
      aliasConfig(hit.index, meta)
      return hit
    }
    const parsed = parseCfg(buf, meta.name)
    const table = safeName(parsed.table || meta.name || 'cfg', 60)
    const suffix = hash.slice(0, 8)
    const rawAsset = store.add({
      data: buf, kind: 'config', ext: '.cfg', base: table, url: meta.url,
      realPath: meta.realPath, source: meta.source, category: meta.category,
      dir: 'config/cfg', note: parsed.warnings.join('；')
    })
    const jsonFile = 'config/cfg/' + table + '_' + suffix + '.json'
    const textFile = 'text/cfg/' + table + '_' + suffix + '.txt'
    const index = {
      id: hash,
      table: parsed.table || meta.name || table,
      name: parsed.table || meta.name || table,
      kind: 'cfg',
      file: jsonFile,
      rawFile: rawAsset ? rawAsset.file : '',
      textFile,
      dataFile: 'data/cfg/' + table + '_' + suffix + '.js',
      rows: parsed.records.length,
      fields: parsed.fields,
      bytes: buf.length,
      inflatedBytes: parsed.data.length,
      source: meta.source,
      category: meta.category,
      sources: meta.url ? [meta.url] : [],
      warnings: parsed.warnings,
      encoding: 'binary'
    }
    store.writeText(jsonFile, JSON.stringify({
      table: index.table,
      fields: parsed.fields,
      rows: parsed.records.length,
      records: parsed.records.map((r) => ({ id: r.id, key: r.key, named: r.named })),
      warnings: parsed.warnings
    }, null, 2))
    store.writeText(textFile, renderCfgText(parsed))
    configIndex.push(index)
    const limited = parsed.records.slice(0, maxRecords)
    configTables[hash] = {
      table: index.table,
      fields: parsed.fields,
      records: limited.map((r) => ({ id: r.id, key: r.key, named: r.named })),
      truncated: parsed.records.length > maxRecords
    }
    textIndex.addList(extractCfgStrings(parsed), 'config', jsonFile)
    if (parsed.warnings.length) warnings.push(index.table + ': ' + parsed.warnings.join('；'))
    const hit = { index, asset: rawAsset }
    cfgByHash.set(hash, hit)
    return hit
  }

  function processXml (buf, meta) {
    const hash = sha1(buf)
    if (xmlByHash.has(hash)) {
      const hit = xmlByHash.get(hash)
      aliasConfig(hit.index, meta)
      return hit
    }
    const decoded = decodeXml(buf)
    const base = safeName(meta.name || baseOf(meta.realPath || meta.url) || 'config', 70)
    const suffix = hash.slice(0, 8)
    const rel = 'config/xml/' + base + '_' + suffix + '.xml'
    store.writeText(rel, decoded.text)
    const index = {
      id: hash,
      table: base,
      name: base,
      kind: 'xml',
      file: rel,
      rawFile: rel,
      textFile: rel,
      dataFile: '',
      rows: 0,
      fields: [],
      bytes: buf.length,
      inflatedBytes: decoded.data.length,
      source: meta.source,
      category: meta.category,
      sources: meta.url ? [meta.url] : [],
      warnings: decoded.warnings,
      encoding: decoded.encoding
    }
    configIndex.push(index)
    textIndex.addList(extractXmlStrings(decoded.text), 'xml', rel)
    const hit = { index, asset: null }
    xmlByHash.set(hash, hit)
    return hit
  }

  function processTextBody (buf, info, meta) {
    const inflated = inflateAny(buf)
    const detected = detectText(inflated.data)
    const base = safeName(meta.name || baseOf(meta.realPath || meta.url) || 'text', 70)
    const suffix = sha1(buf).slice(0, 8)
    const ext = info.ext && info.ext.length <= 6 ? info.ext : '.txt'
    const isConfig = /(^|\/)(config|assets\/.*config)/.test(meta.realPath || '') || info.kind === 'json'
    const rel = (isConfig ? 'text/config/' : 'text/web/') + base + '_' + suffix + ext
    store.writeText(rel, detected.text)
    if (info.kind === 'json') {
      try {
        const parsed = JSON.parse(detected.text)
        const strings = []
        collectJsonStrings(parsed, strings, 0)
        for (const s of strings) textIndex.add(s, 'web', rel, base)
      } catch (e) {
        textIndex.addBuffer(buf, 'web', rel, base)
      }
    } else {
      textIndex.addBuffer(buf, 'web', rel, base)
    }
    if (info.kind === 'json') {
      configIndex.push({
        id: sha1(buf), table: base, name: base, kind: 'json', file: rel, rawFile: rel,
        textFile: rel, dataFile: '', rows: 0, fields: [], bytes: buf.length,
        inflatedBytes: inflated.data.length, source: meta.source, category: meta.category,
        sources: meta.url ? [meta.url] : [], warnings: inflated.error ? [inflated.error] : [], encoding: detected.encoding
      })
    }
    return rel
  }

  function processPkg (buf, meta, depth) {
    const hash = sha1(buf)
    if (pkgByHash.has(hash)) {
      const hit = pkgByHash.get(hash)
      aliasConfig(hit.index, meta)
      return hit
    }
    const parsed = parsePkg(buf)
    const base = safeName(meta.name || baseOf(meta.realPath || meta.url) || 'pkg', 60)
    const suffix = hash.slice(0, 8)
    const rawAsset = store.add({
      data: buf, kind: 'config', ext: '.pkg', base, url: meta.url, realPath: meta.realPath,
      source: meta.source, category: meta.category, dir: 'config/pkg', note: 'PKG ' + parsed.files.length + ' 个文件'
    })
    const pkgDir = 'config/pkg/' + base + '_' + suffix
    let processed = 0
    for (const f of parsed.files) {
      const rel = safeRelPath(f.name)
      if (!rel) continue
      store.addFile(pkgDir + '/' + rel, f.content)
      const info = sniff(f.content, rel, '')
      const childMeta = {
        url: meta.url + '#' + rel,
        realPath: (meta.realPath || '') + '#' + rel,
        source: 'pkg:' + base,
        category: 'pkg/' + base + '/' + (rel.split('/').slice(0, -1).join('/') || 'root'),
        name: baseOf(rel) || rel
      }
      if (info.kind === 'swf') processSwf(f.content, childMeta)
      else if (info.kind === 'cfg') processCfg(f.content, childMeta)
      else if (info.kind === 'xml') processXml(f.content, childMeta)
      else if (info.kind === 'pkg' && depth < 2) processPkg(f.content, childMeta, depth + 1)
      else if (info.kind === 'json' || info.kind === 'text' || info.kind === 'html' || info.kind === 'js' || info.kind === 'css') {
        processTextBody(f.content, info, childMeta)
      } else {
        store.add({
          data: f.content, kind: 'binary', ext: info.ext, base: baseOf(rel) || rel,
          url: childMeta.url, realPath: childMeta.realPath, source: childMeta.source,
          category: childMeta.category, dir: pkgDir, note: info.label
        })
      }
      processed++
    }
    const index = {
      id: hash, table: base, name: base, kind: 'pkg', file: rawAsset ? rawAsset.file : '',
      rawFile: rawAsset ? rawAsset.file : '', textFile: '', dataFile: '',
      rows: processed, fields: [], bytes: buf.length, inflatedBytes: parsed.data.length,
      source: meta.source, category: meta.category, sources: meta.url ? [meta.url] : [],
      warnings: parsed.warnings
    }
    configIndex.push(index)
    if (parsed.warnings.length) warnings.push(index.table + ': ' + parsed.warnings.join('；'))
    const hit = { index, asset: rawAsset }
    pkgByHash.set(hash, hit)
    return hit
  }

  function processResponse (rec) {
    if (!rec.body || !rec.body.length) return
    const info = sniff(rec.body, rec.realPath || rec.url, rec.mime)
    const meta = {
      url: rec.url,
      realPath: rec.realPath,
      source: rec.sources.join('+') || 'network',
      category: rec.category,
      mime: rec.mime,
      name: baseOf(rec.realPath || rec.url) || 'asset'
    }
    const rawExt = info.ext && info.ext.length <= 8 ? info.ext : '.bin'
    const rawFile = 'bodies/' + String(rec.seq || 0).padStart(4, '0') + '_' +
      safeName(baseOf(rec.realPath || rec.url) || 'body', 60) + rawExt
    try { fs.writeFileSync(path.join(outDir, rawFile), rec.body) } catch (e) { /* ignore */ }
    rec.rawBodyFile = rawFile
    try {
      if (info.kind === 'image' || info.kind === 'audio' || info.kind === 'video' || info.kind === 'binary' || info.kind === 'zip' || info.kind === 'gzip' || info.kind === 'zlib' || info.kind === 'lzma' || info.kind === 'container' || info.kind === 'protobuf') {
        const asset = store.addNetwork({
          data: rec.body, url: meta.url, realPath: meta.realPath, mime: meta.mime,
          source: meta.source, category: meta.category, note: info.label
        })
        rec.bodyFile = asset ? asset.file : ''
        rec.bodyKind = info.label
      } else if (info.kind === 'swf') {
        const r = processSwf(rec.body, meta)
        rec.bodyFile = r.asset ? r.asset.file : ''
        rec.bodyKind = 'SWF'
      } else if (info.kind === 'cfg') {
        const r = processCfg(rec.body, meta)
        rec.bodyFile = r.index.file
        rec.bodyKind = 'CFG JSON'
        rec.bodyRawFile = r.index.rawFile
      } else if (info.kind === 'pkg') {
        const r = processPkg(rec.body, meta, 0)
        rec.bodyFile = r.index.file
        rec.bodyKind = 'PKG'
      } else if (info.kind === 'xml') {
        const r = processXml(rec.body, meta)
        rec.bodyFile = r.index.file
        rec.bodyKind = 'XML'
      } else if (info.kind === 'json' || info.kind === 'text' || info.kind === 'html' || info.kind === 'js' || info.kind === 'css') {
        rec.bodyFile = processTextBody(rec.body, info, meta)
        rec.bodyKind = info.label
      } else if (info.kind === 'empty') {
        rec.bodyFile = ''
        rec.bodyKind = '空'
      } else {
        const asset = store.addNetwork({
          data: rec.body, url: meta.url, realPath: meta.realPath, mime: meta.mime,
          source: meta.source, category: meta.category, note: info.label
        })
        rec.bodyFile = asset ? asset.file : ''
        rec.bodyKind = info.label
      }
    } catch (e) {
      rec.error = e && e.message ? e.message : String(e)
      warnings.push('处理失败 ' + rec.url + ': ' + rec.error)
      try {
        const asset = store.addNetwork({
          data: rec.body, url: meta.url, realPath: meta.realPath, mime: meta.mime,
          source: meta.source, category: meta.category, note: '处理异常，保留原始'
        })
        rec.bodyFile = asset ? asset.file : ''
        rec.bodyKind = '原始'
      } catch (e2) { /* ignore */ }
    }
  }

  function parseHttpJsonlSync (file) {
    // 同步读 + 逐行解析，避免 async 主流程 fragmentation
    const entries = new Map()
    const ws = []
    const text = fs.readFileSync(file, 'utf8')
    const lines = text.split(/\r?\n/)
    for (const line of lines) {
      if (!line.trim()) continue
      let o
      try { o = JSON.parse(line) } catch (e) { continue }
      if (!o.id) { if (/^ws-/.test(o.type || '')) ws.push(o); continue }
      const e = entries.get(o.id) || { id: o.id }
      if (o.type === 'req') {
        e.url = o.url || ''
        e.method = o.method || ''
        e.reqHeaders = o.headers || {}
        e.postData = o.postData || null
        e.ts = o.ts
        e.label = o.label
      } else if (o.type === 'res') {
        e.url = e.url || o.url || ''
        e.status = o.status || 0
        e.mime = o.mime || ''
        e.resHeaders = o.headers || {}
        e.label = e.label || o.label
      } else if (o.type === 'body') {
        e.hasBody = true
        e.base64 = !!o.base64
        e.body = o.base64 ? Buffer.from(o.body || '', 'base64') : Buffer.from(o.body || '', 'utf8')
      }
      entries.set(o.id, e)
    }
    const list = []
    let bodyBytes = 0
    for (const e of entries.values()) {
      if (!e.url) continue
      if (e.body && e.body.length) bodyBytes += e.body.length
      list.push({
        id: e.id, url: e.url, method: e.method || 'GET', status: e.status || 0,
        mime: e.mime || '', reqHeaders: e.reqHeaders || {}, resHeaders: e.resHeaders || {},
        postData: e.postData || null, ts: e.ts || 0, label: e.label || '',
        body: e.body || null, base64: !!e.base64, bodyLen: e.body ? e.body.length : 0
      })
    }
    return { file, lines: lines.length, requests: list, wsFrames: ws, bodyBytes, bodyCount: list.filter((x) => x.body).length }
  }



  for (let i = 0; i < merged.length; i++) {
    merged[i].seq = i + 1
    processResponse(merged[i])
    if (args.verbose && (i + 1) % 100 === 0) log('处理请求 ' + (i + 1) + '/' + merged.length)
  }

  // 游戏协议
  const protocol = extractGameProtocol(netlog, port)
  const gameDir = path.join(outDir, 'game')
  ensureDir(path.join(gameDir, 'raw'))
  ensureDir(path.join(gameDir, 'decoded'))
  const frameOut = []
  for (const f of protocol.frames) {
    const base = String(f.seq).padStart(4, '0') + '_' + f.cmd + '_' + f.dir + '_' + f.idx
    const rawRel = 'game/raw/' + base + '.bin'
    const decRel = 'game/decoded/' + base + '.json'
    if (f.payload) fs.writeFileSync(path.join(outDir, rawRel), f.payload)
    writeJson(path.join(outDir, decRel), {
      cmd: f.cmd, cmdName: f.cmdName, dir: f.dir, type: f.type, idx: f.idx,
      mode: f.mode, pbOk: f.pbOk, len: f.len, decoded: f.decoded, flat: f.flat, strings: f.strings
    })
    for (const s of (f.strings || [])) {
      textIndex.add(s, 'protocol', '../unpacked/game/frames.jsonl', 'cmd=' + f.cmd + ' / ' + f.cmdName + ' / ' + f.dir + ' / seq=' + f.seq)
    }
    const copy = Object.assign({}, f)
    delete copy.payload
    copy.rawFile = '../unpacked/' + rawRel
    copy.decodedFile = decRel
    frameOut.push(copy)
  }
  writeJsonl(path.join(gameDir, 'frames.jsonl'), frameOut)
  writeJson(path.join(gameDir, 'commands.json'), protocol.commands)
  writeJson(path.join(outDir, 'swf', 'index.json'), swfRecords.map((s) => ({
    id: s.id, name: s.name, file: s.file, size: s.size, url: s.url, realPath: s.realPath,
    category: s.category, frames: s.info && s.info.frameCount, sprites: s.info && s.info.spriteCount,
    animation: !!(s.info && s.info.animation), images: (s.images || []).length,
    audio: (s.audio || []).length, warnings: s.warnings || []
  })))
  writeJson(path.join(outDir, 'decoded', 'index.json'), merged.filter((r) => r.body && r.body.length).map((r) => ({
    seq: r.seq, url: r.url, realPath: r.realPath, host: r.host, mime: r.mime, size: r.size,
    kind: r.bodyKind || '', file: r.bodyFile || '', rawFile: r.rawBodyFile || '', error: r.error || ''
  })))
  log('游戏协议: socket ' + (protocol.socketId || '无') + '，RX ' + protocol.rxFrames + ' / TX ' + protocol.txFrames + ' 帧')

  const protocolSummary = {
    found: protocol.found,
    socketId: protocol.socketId,
    host: protocol.host || '',
    port: protocol.port,
    rxBytes: protocol.rxBytes,
    txBytes: protocol.txBytes,
    rxFrames: protocol.rxFrames,
    txFrames: protocol.txFrames,
    rxLeftover: protocol.rxLeftover,
    txLeftover: protocol.txLeftover,
    commands: protocol.commands
  }

  // 文本索引
  const textStats = textIndex.write(outDir, dataDir)
  log('文本索引: ' + textStats.entries + ' 条 / ' + formatBytes(textStats.bytes))

  // 请求清单
  const hostMap = new Map()
  for (const r of merged) {
    const h = hostMap.get(r.host) || { host: r.host, requests: 0, bytes: 0 }
    h.requests++
    h.bytes += r.size || 0
    hostMap.set(r.host, h)
  }
  const hostRows = Array.from(hostMap.values()).sort((a, b) => b.bytes - a.bytes)
  const requestRows = merged.map((r, i) => ({
    seq: i + 1,
    url: r.url,
    realPath: r.realPath,
    host: r.host,
    status: r.status,
    mime: r.mime,
    size: r.size,
    category: r.category,
    sources: r.sources,
    bodySource: r.bodySource,
    bodyFile: r.bodyFile || '',
    bodyKind: r.bodyKind || '',
    bodyRawFile: r.bodyRawFile || '',
    rawBodyFile: r.rawBodyFile || '',
    mayLossy: !!r.bodyLossy,
    error: r.error || '',
    ts: r.ts
  }))
  writeJsonl(path.join(outDir, 'requests.jsonl'), requestRows)
  const csv = ['序号,方法,状态,MIME,字节,Host,类别,URL,正文文件,来源,可能失真']
  for (const r of requestRows) {
    csv.push([r.seq, csvCell(r.method), r.status, csvCell(r.mime), r.size, csvCell(r.host), csvCell(r.category), csvCell(r.url), csvCell(r.bodyFile), csvCell((r.sources || []).join('+')), r.mayLossy ? 'yes' : ''].join(','))
  }
  writeText(path.join(outDir, 'requests.csv'), '\ufeff' + csv.join('\r\n'))
  writeText(path.join(outDir, 'hosts.csv'),
    '\ufeff' + ['Host,请求数,正文字节'].concat(hostRows.map((h) => [csvCell(h.host), h.requests, h.bytes].join(','))).join('\r\n'))

  const storeSummary = store.summary()
  const summary = {
    session: path.basename(sessionDir),
    generatedAt: nowStamp(),
    netlogFile: netlogFile ? path.basename(netlogFile) : '',
    httpFile: httpFile ? path.basename(httpFile) : '',
    requests: merged.length,
    bodies: merged.filter((r) => r.size > 0).length,
    bodyBytes: merged.reduce((n, r) => n + (r.size || 0), 0),
    bodyBytesText: formatBytes(merged.reduce((n, r) => n + (r.size || 0), 0)),
    hosts: hostRows.length,
    assets: storeSummary.count,
    assetBytes: storeSummary.bytes,
    assetBytesText: storeSummary.bytesText,
    duplicates: storeSummary.duplicates,
    images: store.records.filter((r) => r.kind === 'image').length,
    audio: store.records.filter((r) => r.kind === 'audio').length,
    video: store.records.filter((r) => r.kind === 'video').length,
    swf: swfRecords.length,
    swfEmbeddedImages: store.records.filter((r) => r.source && r.source.indexOf('swf:') === 0 && r.kind === 'image').length,
    swfEmbeddedAudio: store.records.filter((r) => r.source && r.source.indexOf('swf:') === 0 && r.kind === 'audio').length,
    configs: configIndex.length,
    cfgTables: configIndex.filter((c) => c.kind === 'cfg').length,
    xmlFiles: configIndex.filter((c) => c.kind === 'xml').length,
    pkgFiles: configIndex.filter((c) => c.kind === 'pkg').length,
    textEntries: textStats.entries,
    textBytes: textStats.bytes,
    frames: frameOut.length,
    rxFrames: protocol.rxFrames,
    txFrames: protocol.txFrames,
    gameSocket: protocol.socketId,
    elapsedMs: Date.now() - startedAt
  }

  const limits = [
    'netlog 只能恢复 URL_REQUEST 层实际读取到的正文；未读取/缓存命中的响应可能缺失。',
    'resource.cfg 是 LZMA，本工具零依赖不内置 LZMA 解码，已保留原始文件。',
    'ZWS（LZMA）SWF 未解压；FWS/CWS 已处理。',
    'SWF 只拆内嵌位图/声音/二进制；纯矢量内容需要 Flash 或 FFDec 查看。',
    'FLV 浏览器原生不支持播放，网站保留原始文件与元数据。',
    'CFG 为无 schema 解析，字段映射为尽力而为；关键表（物品/技能/掉落/时装）已做字段提示。',
    'CDP 中 base64:false 的二进制响应可能失真，已优先回退 netlog 正文。',
    '本次抓包主要覆盖登录/启动阶段，游戏内后续场景取决于抓包时的实际操作。',
    '抓包包含账号 uin 等敏感信息，网站仅用于本地离线查看，请勿直接公开分享。'
  ]

  const manifest = {
    meta: {
      session: path.basename(sessionDir),
      generatedAt: summary.generatedAt,
      netlogFile: summary.netlogFile,
      httpFile: summary.httpFile
    },
    summary,
    hosts: hostRows,
    categories: storeSummary.categories,
    assets: store.records,
    swfs: swfRecords,
    configs: configIndex,
    protocol: protocolSummary,
    limits
  }

  if (!args.noSite) {
    writeSite(assetsDir, dataDir, manifest, Object.assign({}, protocolSummary, { frames: frameOut }), requestRows, configIndex, configTables)
  }

  writeJson(path.join(outDir, 'summary.json'), Object.assign({}, summary, {
    store: storeSummary,
    protocol: protocolSummary,
    warnings: warnings.slice(0, 200)
  }))

  // 报告
  const report = []
  report.push('# 火影忍者 Online 抓包解包报告')
  report.push('')
  report.push('- 会话：`' + sessionDir + '`')
  report.push('- 输出：`' + outDir + '`')
  report.push('- 网站：`' + path.join(assetsDir, 'index.html') + '`')
  report.push('- 生成时间：' + summary.generatedAt)
  report.push('')
  report.push('## 统计')
  report.push('')
  report.push('| 项 | 值 |')
  report.push('|---|---:|')
  report.push('| HTTP 请求 | ' + summary.requests + ' |')
  report.push('| 恢复正文 | ' + summary.bodies + ' 个 / ' + summary.bodyBytesText + ' |')
  report.push('| Host | ' + summary.hosts + ' |')
  report.push('| 资源文件 | ' + summary.assets + ' 个 / ' + summary.assetBytesText + ' |')
  report.push('| 图片 | ' + summary.images + '（SWF 内嵌 ' + summary.swfEmbeddedImages + '） |')
  report.push('| 音频 | ' + summary.audio + '（SWF 内嵌 ' + summary.swfEmbeddedAudio + '） |')
  report.push('| 视频 | ' + summary.video + ' |')
  report.push('| SWF | ' + summary.swf + ' |')
  report.push('| 配置/文本 | ' + summary.configs + '（CFG ' + summary.cfgTables + ' / XML ' + summary.xmlFiles + ' / PKG ' + summary.pkgFiles + '） |')
  report.push('| 全文索引 | ' + summary.textEntries + ' 条 |')
  report.push('| 游戏帧 | ' + summary.frames + '（RX ' + summary.rxFrames + ' / TX ' + summary.txFrames + '） |')
  report.push('| 去重 | ' + summary.duplicates + ' 个重复资源 |')
  report.push('')
  report.push('## Host 排行')
  report.push('')
  report.push('| Host | 请求数 | 正文字节 |')
  report.push('|---|---:|---:|')
  hostRows.slice(0, 30).forEach((h) => report.push('| ' + h.host + ' | ' + h.requests + ' | ' + formatBytes(h.bytes) + ' |'))
  report.push('')
  report.push('## 游戏命令号')
  report.push('')
  report.push('| cmd | 名称 | RX | TX |')
  report.push('|---|---|---:|---:|')
  protocol.commands.slice(0, 60).forEach((c) => report.push('| ' + c.cmd + ' | ' + c.name + ' | ' + c.rx + ' | ' + c.tx + ' |'))
  report.push('')
  if (warnings.length) {
    report.push('## 警告 / 失败项')
    report.push('')
    warnings.slice(0, 100).forEach((w) => report.push('- ' + w))
    report.push('')
  }
  report.push('## 目录说明')
  report.push('')
  report.push('- `requests.jsonl` / `requests.csv`：合并后的请求清单')
  report.push('- `bodies/`：按请求序号保存的原始响应正文（与 `assets/` 中的分类文件对应）')
  report.push('- `decoded/index.json`：正文类型与解码落盘索引')
  report.push('- `game/`：帧索引、原始载荷、Protobuf JSON')
  report.push('- `swf/index.json`：SWF 清单（帧数/Sprite/内嵌素材数）')
  report.push('- `swf-export/`：每个 SWF 的内嵌素材清单')
  report.push('- `text-index.jsonl`：全文索引')
  report.push('- `../assets/index.html`：离线可视化网站')
  writeText(path.join(outDir, '报告.md'), report.join('\r\n'))

  const readme = []
  readme.push('# 火影忍者 Online 素材库说明')
  readme.push('')
  readme.push('直接双击 `index.html` 即可浏览（需要允许本地文件加载脚本/图片）。')
  readme.push('')
  readme.push('## 统计')
  readme.push('')
  readme.push('- 图片：' + summary.images + '（网络 ' + (summary.images - summary.swfEmbeddedImages) + ' + SWF 内嵌 ' + summary.swfEmbeddedImages + '）')
  readme.push('- 音频：' + summary.audio + '（SWF 内嵌 ' + summary.swfEmbeddedAudio + '）')
  readme.push('- 视频：' + summary.video)
  readme.push('- SWF：' + summary.swf)
  readme.push('- 配置/文本：' + summary.configs)
  readme.push('- 全文索引：' + summary.textEntries + ' 条')
  readme.push('- 游戏帧：' + summary.frames + '（RX ' + summary.rxFrames + ' / TX ' + summary.txFrames + '）')
  readme.push('')
  readme.push('## 分类')
  readme.push('')
  readme.push('- `images/`：网络图片 + SWF 内嵌位图')
  readme.push('- `audio/`：网络音频 + SWF 内嵌声音')
  readme.push('- `video/`：FLV')
  readme.push('- `swf/`：SWF（CWS 已解压为 FWS）')
  readme.push('- `config/`：CFG/XML/PKG 原始与解析结果')
  readme.push('- `text/`：可读文本（CFG 表、XML、网页文本）')
  readme.push('- `data/`：网站所需 manifest / protocol / requests / configs / text')
  readme.push('- `../unpacked/bodies/`：按请求序号保存的原始响应正文')
  readme.push('- `../unpacked/game/`：游戏协议帧、原始载荷、Protobuf JSON')
  readme.push('- `../unpacked/swf/index.json`：SWF 清单与标签统计')
  readme.push('')
  readme.push('## 重跑')
  readme.push('')
  readme.push('```bash')
  readme.push('node --max-old-space-size=8192 tools/unpack-capture.js "' + sessionDir + '"')
  readme.push('```')
  readme.push('')
  readme.push('## 已知限制')
  readme.push('')
  limits.forEach((x) => readme.push('- ' + x))
  writeText(path.join(assetsDir, '说明.md'), readme.join('\r\n'))

  log('完成：请求 ' + summary.requests + '，资源 ' + summary.assets + '，SWF ' + summary.swf +
    '，配置 ' + summary.configs + '，帧 ' + summary.frames + '，用时 ' + ((Date.now() - startedAt) / 1000).toFixed(1) + 's')
  log('网站: ' + path.join(assetsDir, 'index.html'))
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
