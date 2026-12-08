'use strict'

const fs = require('fs')
const path = require('path')
const { parseHeaderLines, safeName, writeJsonl, writeText, ensureDir, sha1 } = require('./util')

function invert (obj) {
  const out = {}
  for (const key of Object.keys(obj || {})) out[obj[key]] = key
  return out
}

function hostOf (url) {
  try { return new URL(url).host } catch (e) { return '' }
}

function portOf (url) {
  try {
    const u = new URL(url)
    if (u.port) return Number(u.port)
    return u.protocol === 'https:' ? 443 : 80
  } catch (e) { return 0 }
}

function reqOf (map, id) {
  let r = map.get(id)
  if (!r) {
    r = {
      id,
      url: '',
      finalUrl: '',
      method: '',
      initiator: '',
      loadFlags: null,
      startTime: null,
      endTime: null,
      status: 0,
      mime: '',
      reqLine: '',
      reqHeaders: {},
      resHeaders: {},
      redirects: [],
      filtered: [],
      raw: [],
      socketId: null,
      fromCache: false
    }
    map.set(id, r)
  }
  return r
}

function socketOf (map, id) {
  let s = map.get(id)
  if (!s) {
    s = {
      id,
      host: '',
      port: 0,
      addresses: [],
      canonicalName: '',
      connectLine: '',
      sent: [],
      recv: [],
      tlsSent: [],
      tlsRecv: [],
      tls: false,
      sni: '',
      alpn: []
    }
    map.set(id, s)
  }
  return s
}

function parseNetlog (file) {
  const startedAt = Date.now()
  const size = fs.statSync(file).size
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  const evName = invert(data.constants && data.constants.logEventTypes)
  const srcName = invert(data.constants && data.constants.logSourceType)
  const events = data.events || []
  const requests = new Map()
  const sockets = new Map()
  const dns = []
  const http2 = []
  const eventCounts = {}
  const jobToRequest = {}
  const jobToSocket = {}

  for (const e of events) {
    const name = evName[e.type] || ''
    const sourceType = srcName[(e.source && e.source.type) || 0] || ''
    const id = e.source && e.source.id
    const p = e.params || {}
    if (name) eventCounts[name] = (eventCounts[name] || 0) + 1

    if (name === 'URL_REQUEST_START_JOB') {
      const r = reqOf(requests, id)
      if (!r.url) {
        r.url = p.url || ''
        r.finalUrl = p.url || ''
        r.method = p.method || 'GET'
        r.initiator = p.initiator || ''
        r.loadFlags = typeof p.load_flags === 'number' ? p.load_flags : null
        r.startTime = e.time
      }
    } else if (name === 'URL_REQUEST_REDIRECTED' || name === 'URL_REQUEST_DELEGATE_RECEIVED_REDIRECT') {
      const r = reqOf(requests, id)
      const target = p.location || p.redirect_url || ''
      if (target) {
        r.redirects.push(target)
        r.finalUrl = target
      }
    } else if (name === 'HTTP_TRANSACTION_SEND_REQUEST_HEADERS') {
      const r = reqOf(requests, id)
      if (p.line) {
        r.reqLine = String(p.line).trim()
        if (!r.method) r.method = r.reqLine.split(' ')[0]
        const m = /^CONNECT\s+([^\s:]+)(?::(\d+))?/i.exec(r.reqLine)
        if (m && sourceType === 'SOCKET') {
          const s = socketOf(sockets, id)
          s.connectLine = r.reqLine
          if (!s.host) s.host = m[1]
          if (m[2]) s.port = Number(m[2])
        }
      }
      r.reqHeaders = parseHeaderLines(p.headers || [])
      if (sourceType === 'SOCKET') {
        const s = socketOf(sockets, id)
        const hostHeader = (p.headers || []).find((line) => /^host:/i.test(line))
        if (hostHeader && !s.host) s.host = hostHeader.replace(/^host:\s*/i, '').trim()
      }
    } else if (name === 'HTTP_TRANSACTION_READ_RESPONSE_HEADERS') {
      const r = reqOf(requests, id)
      const headers = p.headers || []
      const first = String(headers[0] || '')
      const m = /^HTTP\/[\d.]+\s+(\d{3})/.exec(first)
      if (m) {
        r.status = parseInt(m[1], 10)
        r.resHeaders = parseHeaderLines(headers.slice(1))
      } else {
        r.resHeaders = parseHeaderLines(headers)
      }
      r.mime = String(r.resHeaders['content-type'] || '')
      r.endTime = e.time
    } else if (name === 'URL_REQUEST_JOB_FILTERED_BYTES_READ') {
      if (p.bytes) reqOf(requests, id).filtered.push({ t: e.time, b: Buffer.from(p.bytes, 'base64') })
    } else if (name === 'URL_REQUEST_JOB_BYTES_READ') {
      if (p.bytes) reqOf(requests, id).raw.push({ t: e.time, b: Buffer.from(p.bytes, 'base64') })
    } else if (name === 'SOCKET_BYTES_SENT') {
      if (p.bytes) socketOf(sockets, id).sent.push({ t: e.time, b: Buffer.from(p.bytes, 'base64') })
    } else if (name === 'SOCKET_BYTES_RECEIVED') {
      if (p.bytes) socketOf(sockets, id).recv.push({ t: e.time, b: Buffer.from(p.bytes, 'base64') })
    } else if (name === 'SSL_HANDSHAKE_MESSAGE_SENT') {
      const s = socketOf(sockets, id)
      s.tls = true
      if (p.bytes) s.tlsSent.push({ t: e.time, b: Buffer.from(p.bytes, 'base64') })
    } else if (name === 'SSL_HANDSHAKE_MESSAGE_RECEIVED') {
      const s = socketOf(sockets, id)
      s.tls = true
      if (p.bytes) s.tlsRecv.push({ t: e.time, b: Buffer.from(p.bytes, 'base64') })
    } else if (name === 'TCP_CONNECT') {
      const s = socketOf(sockets, id)
      s.addresses = p.address_list || []
      s.canonicalName = p.canonical_name || ''
      if (s.addresses[0]) {
        const m = /:(\d+)$/.exec(s.addresses[0])
        if (m) s.port = Number(m[1])
      }
    } else if (name === 'TCP_CONNECT_ATTEMPT') {
      const s = socketOf(sockets, id)
      if (p.address) {
        s.addresses.push(p.address)
        const m = /:(\d+)$/.exec(p.address)
        if (m) s.port = Number(m[1])
      }
    } else if (name === 'SOCKET_POOL_BOUND_TO_SOCKET' && sourceType === 'HTTP_STREAM_JOB') {
      if (p.source_dependency && p.source_dependency.id != null) jobToSocket[id] = p.source_dependency.id
    } else if (name === 'HTTP_STREAM_JOB_BOUND_TO_REQUEST' && sourceType === 'HTTP_STREAM_JOB') {
      if (p.source_dependency && p.source_dependency.id != null) jobToRequest[id] = p.source_dependency.id
    } else if (name === 'HTTP2_SESSION_SEND_HEADERS' || name === 'HTTP2_SESSION_RECV_HEADERS') {
      http2.push({ time: e.time, type: name, sessionId: id, headers: p.headers || [] })
    }

    if (name && name.indexOf('HOST_RESOLVER') === 0 && p.host) {
      dns.push({
        time: e.time,
        event: name,
        host: p.host,
        addresses: p.addresses || p.address_list || p.resolved_addresses || []
      })
    }
  }

  for (const jobId of Object.keys(jobToRequest)) {
    const requestId = jobToRequest[jobId]
    const socketId = jobToSocket[jobId]
    const r = requests.get(requestId)
    if (r && socketId != null) r.socketId = socketId
  }

  const requestList = []
  let bodyBytes = 0
  let bodyCount = 0
  let partialCount = 0
  for (const r of requests.values()) {
    const filtered = Buffer.concat(r.filtered.map((x) => x.b))
    const raw = Buffer.concat(r.raw.map((x) => x.b))
    let body = null
    let bodySource = ''
    if (filtered.length) { body = filtered; bodySource = 'filtered' } else if (raw.length) { body = raw; bodySource = 'raw' }
    if (body && body.length) { bodyBytes += body.length; bodyCount += 1 }
    if (r.status === 206) partialCount += 1
    const url = r.url || r.finalUrl
    requestList.push({
      id: r.id,
      url,
      finalUrl: r.finalUrl && r.finalUrl !== r.url ? r.finalUrl : '',
      method: r.method || 'GET',
      initiator: r.initiator || '',
      loadFlags: r.loadFlags,
      startTime: r.startTime,
      endTime: r.endTime,
      status: r.status,
      mime: r.mime,
      reqLine: r.reqLine,
      reqHeaders: r.reqHeaders,
      resHeaders: r.resHeaders,
      redirects: r.redirects,
      host: hostOf(url),
      port: portOf(url),
      socketId: r.socketId,
      body,
      bodySource,
      bodyBytes: body ? body.length : 0,
      bodySha1: body ? sha1(body) : ''
    })
  }

  const socketList = []
  let socketBytesSent = 0
  let socketBytesReceived = 0
  for (const s of sockets.values()) {
    const sent = Buffer.concat(s.sent.map((x) => x.b))
    const recv = Buffer.concat(s.recv.map((x) => x.b))
    socketBytesSent += sent.length
    socketBytesReceived += recv.length
    socketList.push({
      id: s.id,
      host: s.host,
      port: s.port,
      addresses: s.addresses,
      canonicalName: s.canonicalName,
      connectLine: s.connectLine,
      tls: s.tls,
      sni: s.sni,
      alpn: s.alpn,
      sent,
      recv,
      sentChunks: s.sent,
      recvChunks: s.recv,
      sentBytes: sent.length,
      receivedBytes: recv.length
    })
  }

  return {
    file,
    size,
    events: events.length,
    eventCounts,
    requests: requestList,
    sockets: socketList,
    dns,
    http2,
    bodyBytes,
    bodyCount,
    partialCount,
    socketBytesSent,
    socketBytesReceived,
    elapsedMs: Date.now() - startedAt
  }
}

function writeNetlogAux (outDir, netlog) {
  ensureDir(outDir)
  const socketDir = path.join(outDir, 'sockets')
  ensureDir(socketDir)
  const socketRows = []
  for (const s of netlog.sockets) {
    if (!s.sent.length && !s.recv.length) {
      socketRows.push({
        id: s.id, host: s.host, port: s.port, addresses: s.addresses, tls: s.tls,
        sentBytes: 0, receivedBytes: 0, sentFile: '', receivedFile: ''
      })
      continue
    }
    const label = safeName((s.host || (s.addresses && s.addresses[0]) || 'socket') + '_' + s.id, 80)
    let sentFile = ''
    let receivedFile = ''
    if (s.sent.length) {
      sentFile = 'sockets/' + label + '_sent.bin'
      fs.writeFileSync(path.join(outDir, sentFile), s.sent)
    }
    if (s.recv.length) {
      receivedFile = 'sockets/' + label + '_received.bin'
      fs.writeFileSync(path.join(outDir, receivedFile), s.recv)
    }
    socketRows.push({
      id: s.id, host: s.host, port: s.port, addresses: s.addresses,
      canonicalName: s.canonicalName, connectLine: s.connectLine, tls: s.tls,
      sni: s.sni, alpn: s.alpn, sentBytes: s.sentBytes, receivedBytes: s.receivedBytes,
      sentFile, receivedFile
    })
  }
  writeJsonl(path.join(outDir, 'sockets.jsonl'), socketRows)
  writeJsonl(path.join(outDir, 'dns.jsonl'), netlog.dns)
  writeJsonl(path.join(outDir, 'http2.jsonl'), netlog.http2)
  const hosts = new Map()
  for (const r of netlog.requests) {
    const h = hosts.get(r.host) || { host: r.host, requests: 0, bytes: 0 }
    h.requests++
    h.bytes += r.bodyBytes
    hosts.set(r.host, h)
  }
  const hostRows = Array.from(hosts.values()).sort((a, b) => b.bytes - a.bytes)
  writeText(path.join(outDir, 'hosts-netlog.csv'),
    '\ufeff' + ['Host,请求数,正文字节'].concat(hostRows.map((h) => [h.host, h.requests, h.bytes].join(','))).join('\n'))
}

module.exports = { parseNetlog, writeNetlogAux, hostOf, portOf }
