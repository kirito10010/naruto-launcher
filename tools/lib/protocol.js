'use strict'

const { sha1, isPrintableUtf8 } = require('./util')

const HDR = 36
const SALT = 2
const ZERO = 7
const DELTA = 0x9E3779B9
const KEY = Buffer.from('d796c2542916b456', 'latin1')
const u32 = (x) => x >>> 0
const K = [KEY.readUInt32BE(0), KEY.readUInt32BE(4), KEY.readUInt32BE(8), KEY.readUInt32BE(12)]

const COMMAND_NAMES = {
  327681: '登录',
  65537: '登录结果 / 服务器信息',
  250881: '选服',
  250882: '心跳 / 空请求',
  196644: '背包',
  1048608: '商城商品列表',
  199458: '限时热点活动列表',
  251138: '活动时间段表',
  251137: '活动状态',
  251649: '活动跑马灯',
  1051712: '充值档位',
  1051930: '每日充值礼包',
  261392: '充值返利档位',
  261393: '充值返利档位',
  197385: '忍者列表',
  197387: '忍者相关',
  197389: '忍者相关',
  196865: '组织成员',
  458753: '好友列表 / 组织相关',
  458778: '好友列表',
  196639: '排行数据',
  196640: '成员数据',
  196609: '玩家信息请求',
  196610: '玩家信息响应',
  196612: '玩家上下线 / 状态推送',
  261969: '福利喵公告 / 生日活动',
  253957: '系统 / 组织广播',
  1048960: '福利更新公告',
  1050033: '活动已过期',
  198149: '聊天 / 广播',
  198153: '兑换码',
  196662: '玩家/场景相关',
  196627: '玩家数据',
  196611: '玩家数据',
  198144: '空请求/心跳',
  198146: '场景/角色数据',
  198150: '状态推送',
  196608: '玩家数据',
  196616: '玩家数据',
  196657: '玩家数据',
  196864: '组织数据',
  196689: '玩家数据',
  217600: '未知(217600)',
  217603: '未知(217603)',
  589832: '未知(589832)',
  1048581: '商城相关',
  196687: '玩家数据',
  199168: '活动数据',
  201473: '未知(201473)',
  201474: '未知(201474)',
  217093: '未知(217093)',
  1052672: '充值/商城相关',
  196625: '玩家数据',
  196626: '玩家数据',
  196628: '玩家数据',
  196629: '玩家数据',
  196630: '玩家数据',
  196648: '玩家数据',
  251139: '活动数据',
  212993: '登录/服务器相关',
  252420: '未知(252420)',
  250369: '未知(250369)',
  196886: '未知(196886)',
  197377: '忍者相关',
  1050400: '未知(1050400)',
  1049376: '未知(1049376)'
}

function teaDec8 (b, o) {
  let v0 = b.readUInt32BE(o)
  let v1 = b.readUInt32BE(o + 4)
  let s = u32(DELTA << 4)
  for (let i = 0; i < 16; i++) {
    v1 = u32(v1 - u32(u32(u32(v0 << 4) + K[2]) ^ u32(v0 + s) ^ u32(u32(v0 >>> 5) + K[3])))
    v0 = u32(v0 - u32(u32(u32(v1 << 4) + K[0]) ^ u32(v1 + s) ^ u32(u32(v1 >>> 5) + K[1])))
    s = u32(s - DELTA)
  }
  const out = Buffer.alloc(8)
  out.writeUInt32BE(v0, 0)
  out.writeUInt32BE(v1, 4)
  return out
}

function teaDec (d) {
  const n = d.length / 8
  if (!Number.isInteger(n) || n < 2) return null
  let p = teaDec8(d, 0)
  const out = [p]
  for (let i = 1; i < n; i++) {
    const x = Buffer.alloc(8)
    for (let j = 0; j < 8; j++) x[j] = p[j] ^ d[i * 8 + j]
    p = teaDec8(x, 0)
    const o = Buffer.alloc(8)
    for (let j = 0; j < 8; j++) o[j] = p[j] ^ d[(i - 1) * 8 + j]
    out.push(o)
  }
  return Buffer.concat(out)
}

function strip (full, total) {
  if (!full || !full.length) return null
  const pad = full[0] & 7
  const n = total - 1 - pad - SALT - ZERO
  if (n < 0) return null
  return full.slice(1 + pad + SALT, 1 + pad + SALT + n)
}

function readVarint (b, i) {
  let r = 0
  let s = 0
  while (i < b.length) {
    const x = b[i++]
    r += (x & 0x7f) * Math.pow(2, s)
    if (!(x & 0x80)) return [r, i]
    s += 7
    if (s > 63) return null
  }
  return null
}

function pbFull (b) {
  if (!b || !b.length) return false
  let i = 0
  let fields = 0
  while (i < b.length) {
    const kv = readVarint(b, i)
    if (!kv) break
    const key = kv[0]
    i = kv[1]
    const f = key >>> 3
    const wt = key & 7
    if (!f || wt > 5 || wt === 3 || wt === 4) break
    if (wt === 0) {
      const v = readVarint(b, i)
      if (!v) break
      i = v[1]
    } else if (wt === 2) {
      const v = readVarint(b, i)
      if (!v) break
      i = v[1]
      if (v[0] < 0 || i + v[0] > b.length) break
      i += v[0]
    } else if (wt === 5) {
      i += 4
    } else if (wt === 1) {
      i += 8
    }
    if (i > b.length) break
    fields++
  }
  if (!fields) return false
  for (let j = i; j < b.length; j++) if (b[j] !== 0) return false
  return true
}

function isUtf8Like (buf) {
  if (!buf || !buf.length) return false
  const s = buf.toString('utf8')
  if (s.indexOf('\uFFFD') >= 0) return false
  let ok = 0
  let n = 0
  for (const ch of s) {
    n++
    const c = ch.codePointAt(0)
    if (c >= 0x20) ok++
  }
  return n > 0 && ok / n > 0.9
}

function decodeMessage (buf, depth) {
  if (!buf || !buf.length || depth > 6) return []
  const fields = []
  let i = 0
  while (i < buf.length) {
    const kv = readVarint(buf, i)
    if (!kv) break
    const key = kv[0]
    i = kv[1]
    const f = key >>> 3
    const wt = key & 7
    if (!f) break
    if (wt === 0) {
      const v = readVarint(buf, i)
      if (!v) break
      i = v[1]
      fields.push({ f, t: 'varint', v: v[0] })
    } else if (wt === 1) {
      if (i + 8 > buf.length) break
      fields.push({ f, t: 'fixed64', v: buf.slice(i, i + 8).toString('hex') })
      i += 8
    } else if (wt === 5) {
      if (i + 4 > buf.length) break
      fields.push({ f, t: 'fixed32', v: buf.readUInt32LE(i) })
      i += 4
    } else if (wt === 2) {
      const v = readVarint(buf, i)
      if (!v) break
      i = v[1]
      if (v[0] < 0 || i + v[0] > buf.length) break
      const data = buf.slice(i, i + v[0])
      i += v[0]
      if (isUtf8Like(data)) {
        fields.push({ f, t: 'string', v: data.toString('utf8') })
      } else if (pbFull(data)) {
        const sub = decodeMessage(data, depth + 1)
        if (sub.length) fields.push({ f, t: 'message', v: sub })
        else fields.push({ f, t: 'bytes', v: data.toString('base64'), n: data.length })
      } else {
        fields.push({ f, t: 'bytes', v: data.toString('base64'), n: data.length })
      }
    } else {
      break
    }
  }
  return fields
}

function flattenFields (fields, prefix, out) {
  const parts = prefix ? prefix.split('.') : []
  for (const field of fields || []) {
    const key = parts.concat(String(field.f)).join('.')
    if (field.t === 'message') flattenFields(field.v, key, out)
    else if (field.t === 'string') out.push({ path: key, value: field.v })
    else out.push({ path: key, value: String(field.v) })
  }
  return out
}

function frameTimeAt (chunks, offset) {
  if (!chunks || !chunks.length) return null
  let pos = 0
  for (const c of chunks) {
    if (offset < pos + c.b.length) return c.t
    pos += c.b.length
  }
  return chunks[chunks.length - 1].t
}

function framesFromBuffer (buf, chunks) {
  const out = []
  let off = 0
  while (off + HDR <= buf.length) {
    if (buf[off] !== 0x09 || buf[off + 1] !== 0x01) { off++; continue }
    const len = buf.readUInt16BE(off + 2)
    if (off + HDR + len > buf.length) break
    out.push({
      off,
      time: frameTimeAt(chunks, off),
      cmd: buf.readUInt32BE(off + 4),
      idx: buf.readUInt32BE(off + 8),
      type: buf.readUInt32BE(off + 12),
      selfUin: buf.readUInt32BE(off + 24),
      selfRole: buf.readUInt16BE(off + 28),
      serId: buf.readUInt16BE(off + 30),
      payload: buf.slice(off + HDR, off + HDR + len)
    })
    off += HDR + len
  }
  return { frames: out, consumed: off, leftover: buf.length - off }
}

function decodeFramePayload (f) {
  const p = f.payload
  if (!p || p.length === 0) return { data: Buffer.alloc(0), mode: 'empty', pbOk: false }
  if (pbFull(p)) return { data: p, mode: 'plain', pbOk: true }
  if (p.length % 8 === 0 && p.length >= 16) {
    const raw = teaDec(p)
    const d = strip(raw, p.length)
    if (d) {
      if (pbFull(d)) return { data: d, mode: 'tea', pbOk: true }
      return { data: d, mode: 'tea-invalid-pb', pbOk: false }
    }
  }
  return { data: p, mode: 'plain', pbOk: pbFull(p) }
}

function extractGameProtocol (netlog, port) {
  const targetPort = Number(port || 11096)
  let candidates = netlog.sockets.filter((s) => s.port === targetPort || (s.addresses || []).some((a) => new RegExp(':' + targetPort + '$').test(a)))
  if (!candidates.length) {
    candidates = netlog.sockets.filter((s) => s.recv && s.recv.length >= 2 && s.recv[0] === 0x09 && s.recv[1] === 0x01)
  }
  candidates.sort((a, b) => b.receivedBytes - a.receivedBytes)
  const socket = candidates[0]
  if (!socket) {
    return {
      found: false, port: targetPort, socketId: null, frames: [], commands: [],
      rxBytes: 0, txBytes: 0, rxFrames: 0, txFrames: 0, rxLeftover: 0, txLeftover: 0,
      candidates: []
    }
  }

  const rx = framesFromBuffer(socket.recv, socket.recvChunks)
  const tx = framesFromBuffer(socket.sent, socket.sentChunks)
  const frames = []
  const commandStats = new Map()

  const addFrame = (f, dir) => {
    const decoded = decodeFramePayload(f)
    const fields = decoded.pbOk ? decodeMessage(decoded.data, 0) : []
    const flat = flattenFields(fields, '', [])
    const strings = flat.filter((x) => x.path && typeof x.value === 'string').map((x) => x.value)
    const text = strings.join(' | ')
    const rec = {
      dir,
      seq: frames.length + 1,
      off: f.off,
      time: f.time,
      cmd: f.cmd,
      cmdName: COMMAND_NAMES[f.cmd] || ('未知(' + f.cmd + ')'),
      idx: f.idx,
      type: f.type,
      typeName: f.type === 1 ? '上行' : f.type === 2 ? '下行' : f.type === 3 ? '推送' : ('类型' + f.type),
      selfUin: f.selfUin,
      selfRole: f.selfRole,
      serId: f.serId,
      len: f.payload.length,
      mode: decoded.mode,
      pbOk: decoded.pbOk,
      sha1: sha1(f.payload),
      payload: f.payload,
      flat: flat.length <= 4000 ? flat : flat.slice(0, 4000),
      strings: strings.length <= 2000 ? strings : strings.slice(0, 2000),
      text,
      decoded: fields
    }
    frames.push(rec)
    const key = f.cmd
    const stat = commandStats.get(key) || { cmd: key, name: rec.cmdName, rx: 0, tx: 0, types: {} }
    if (dir === 'rx') stat.rx++
    else stat.tx++
    stat.types[f.type] = (stat.types[f.type] || 0) + 1
    commandStats.set(key, stat)
    return rec
  }

  for (const f of rx.frames) addFrame(f, 'rx')
  for (const f of tx.frames) addFrame(f, 'tx')

  return {
    found: true,
    port: targetPort,
    socketId: socket.id,
    host: socket.host,
    addresses: socket.addresses,
    rxBytes: socket.receivedBytes,
    txBytes: socket.sentBytes,
    rxFrames: rx.frames.length,
    txFrames: tx.frames.length,
    rxLeftover: rx.leftover,
    txLeftover: tx.leftover,
    frames,
    commands: Array.from(commandStats.values()).sort((a, b) => (b.rx + b.tx) - (a.rx + a.tx)),
    candidates: candidates.map((s) => ({ id: s.id, host: s.host, port: s.port, rx: s.receivedBytes, tx: s.sentBytes }))
  }
}

module.exports = {
  HDR,
  COMMAND_NAMES,
  teaDec,
  strip,
  pbFull,
  readVarint,
  decodeMessage,
  flattenFields,
  framesFromBuffer,
  decodeFramePayload,
  extractGameProtocol
}
