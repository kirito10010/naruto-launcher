'use strict'

const path = require('path')
const { extForMime } = require('./util')

function normalizeUrl (raw) {
  let u
  try { u = new URL(raw) } catch (e) {
    return { url: raw, realPath: raw, host: '', port: 0, proxy: false, version: '' }
  }
  const host = u.host
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
  let realPath = u.pathname
  let proxy = false
  const m = /^\/r\/(.+)$/.exec(u.pathname)
  if (m) {
    proxy = true
    try { realPath = decodeURIComponent(m[1]) } catch (e) { realPath = m[1] }
  } else if (/^\/v\/[^/]+$/.test(u.pathname)) {
    proxy = true
    realPath = '/assets/battle/video/' + path.basename(u.pathname)
  }
  realPath = realPath.replace(/\\/g, '/').replace(/\/+/g, '/')
  if (realPath.charAt(0) !== '/') realPath = '/' + realPath
  const versionMatch = /\/(NarutoBeta[^/]+)/.exec(realPath)
  const version = versionMatch ? versionMatch[1] : ''
  return { url: raw, realPath, host, port, proxy, version }
}

function categoryOf (info) {
  let p = info.realPath || ''
  if (info.version) {
    const idx = p.indexOf('/' + info.version + '/')
    if (idx >= 0) p = p.slice(idx + info.version.length + 2)
  }
  p = p.replace(/^\/+/, '')
  const dir = p.split('/').slice(0, -1)
  if (dir.length) return dir.slice(0, 3).join('/')
  if (info.version) return 'root/' + info.version
  if (info.host) return 'web/' + info.host.replace(/:\d+$/, '')
  return 'other'
}

function isBinaryMime (mime) {
  const m = String(mime || '').toLowerCase()
  if (!m) return false
  if (m.indexOf('text/') === 0) return false
  if (m.indexOf('json') >= 0 || m.indexOf('xml') >= 0 || m.indexOf('javascript') >= 0) return false
  return true
}

function chooseBody (rec) {
  const http = rec.httpBody && rec.httpBody.length ? rec.httpBody : null
  const netlog = rec.netlogBody && rec.netlogBody.length ? rec.netlogBody : null
  const httpBase64 = rec.httpBase64
  const mime = rec.mime || rec.httpMime || rec.netlogMime || ''
  if (http && (httpBase64 || !isBinaryMime(mime))) {
    rec.body = http
    rec.bodySource = netlog ? 'http+netlog' : 'http'
    rec.bodyLossy = false
  } else if (netlog) {
    rec.body = netlog
    rec.bodySource = http ? 'netlog' : 'netlog'
    rec.bodyLossy = false
  } else if (http) {
    rec.body = http
    rec.bodySource = 'http'
    rec.bodyLossy = isBinaryMime(mime) && !httpBase64
  } else {
    rec.body = null
    rec.bodySource = ''
    rec.bodyLossy = false
  }
}

function mergeRequests (netlogRequests, httpRequests) {
  const map = new Map()

  const touch = (url, extra) => {
    const info = normalizeUrl(url)
    const key = info.url
    let rec = map.get(key)
    if (!rec) {
      rec = {
        key,
        url,
        realPath: info.realPath,
        host: info.host,
        port: info.port,
        proxy: info.proxy,
        version: info.version,
        method: extra.method || 'GET',
        status: extra.status || 0,
        mime: extra.mime || '',
        reqHeaders: extra.reqHeaders || {},
        resHeaders: extra.resHeaders || {},
        postData: extra.postData || null,
        ts: extra.ts || 0,
        label: extra.label || '',
        sources: [],
        duplicates: 0,
        httpBody: null,
        httpBase64: false,
        netlogBody: null,
        body: null,
        bodySource: '',
        bodyLossy: false,
        socketId: null,
        initiator: '',
        category: ''
      }
      map.set(key, rec)
    }
    rec.category = categoryOf({ ...info, host: info.host })
    return rec
  }

  for (const h of httpRequests) {
    const rec = touch(h.url, h)
    rec.sources.push('http')
    rec.method = rec.method || h.method || 'GET'
    rec.status = rec.status || h.status || 0
    rec.mime = rec.mime || h.mime || ''
    rec.reqHeaders = Object.keys(rec.reqHeaders || {}).length ? rec.reqHeaders : (h.reqHeaders || {})
    rec.resHeaders = Object.keys(rec.resHeaders || {}).length ? rec.resHeaders : (h.resHeaders || {})
    rec.postData = rec.postData || h.postData || null
    rec.ts = rec.ts || h.ts || 0
    rec.label = rec.label || h.label || ''
    if (h.body && h.body.length) {
      if (!rec.httpBody || h.body.length > rec.httpBody.length) {
        rec.httpBody = h.body
        rec.httpBase64 = !!h.base64
        rec.httpMime = h.mime || ''
      } else {
        rec.duplicates++
      }
    }
  }

  for (const n of netlogRequests) {
    const rec = touch(n.url, n)
    rec.sources.push('netlog')
    rec.method = rec.method || n.method || 'GET'
    rec.status = rec.status || n.status || 0
    rec.mime = rec.mime || n.mime || ''
    rec.reqHeaders = Object.keys(rec.reqHeaders || {}).length ? rec.reqHeaders : (n.reqHeaders || {})
    rec.resHeaders = Object.keys(rec.resHeaders || {}).length ? rec.resHeaders : (n.resHeaders || {})
    rec.ts = rec.ts || n.startTime || 0
    rec.socketId = rec.socketId || n.socketId || null
    rec.initiator = rec.initiator || n.initiator || ''
    if (n.body && n.body.length) {
      if (!rec.netlogBody || n.body.length > rec.netlogBody.length) rec.netlogBody = n.body
    }
  }

  const list = []
  for (const rec of map.values()) {
    chooseBody(rec)
    rec.size = rec.body ? rec.body.length : 0
    rec.ext = extForMime(rec.mime, rec.url)
    rec.sources = Array.from(new Set(rec.sources))
    list.push(rec)
  }
  list.sort((a, b) => (a.ts || 0) - (b.ts || 0) || String(a.url).localeCompare(String(b.url)))
  return list
}

module.exports = { mergeRequests, normalizeUrl, categoryOf }
