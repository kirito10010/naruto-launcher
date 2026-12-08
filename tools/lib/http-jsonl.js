'use strict'

const fs = require('fs')
const readline = require('readline')
const { sha1 } = require('./util')

async function parseHttpJsonl (file) {
  const startedAt = Date.now()
  const entries = new Map()
  const wsFrames = []
  let lines = 0

  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
  for await (const line of rl) {
    lines++
    if (!line.trim()) continue
    let o
    try { o = JSON.parse(line) } catch (e) { continue }
    if (!o.id) {
      if (/^ws-/.test(o.type || '')) wsFrames.push(o)
      continue
    }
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
      e.bodyLen = Number(o.len) || 0
      e.bodyRaw = o.body
      if (o.base64) {
        e.body = Buffer.from(o.body || '', 'base64')
      } else {
        e.body = Buffer.from(o.body || '', 'utf8')
        e.bodyText = o.body || ''
      }
    } else if (/^ws-/.test(o.type || '')) {
      wsFrames.push(o)
    }
    entries.set(o.id, e)
  }

  const list = []
  let bodyBytes = 0
  let bodyCount = 0
  for (const e of entries.values()) {
    if (!e.url) continue
    const body = e.body || null
    if (body && body.length) { bodyBytes += body.length; bodyCount++ }
    list.push({
      id: e.id,
      url: e.url,
      method: e.method || 'GET',
      status: e.status || 0,
      mime: e.mime || '',
      reqHeaders: e.reqHeaders || {},
      resHeaders: e.resHeaders || {},
      postData: e.postData || null,
      ts: e.ts || 0,
      label: e.label || '',
      body,
      bodyText: e.bodyText || '',
      base64: !!e.base64,
      bodyLen: body ? body.length : 0,
      bodySha1: body ? sha1(body) : ''
    })
  }

  return {
    file,
    lines,
    requests: list,
    wsFrames,
    bodyBytes,
    bodyCount,
    elapsedMs: Date.now() - startedAt
  }
}

module.exports = { parseHttpJsonl }
