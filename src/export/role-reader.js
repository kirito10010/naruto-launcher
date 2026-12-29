'use strict';

// Read only the current, user-enabled capture. Never start logging or look
// through previous runs. Separate partial records by source for multi-open.
const fs = require('fs');
const {parsePlayerInfo} = require('./goal-export');
const {frames} = require('./export');
const PLAYER = 196610;
const MAX_CHUNK = 512 * 1024;
const HEADER_SIZE = 36;

function createRoleReader(file, onProfile) {
  let offset = 0, tail = '', receivedType, timer, busy = false;
  const waiting = new Map();
  const partial = new Map();
  function consume(source, bytes) {
    const previous = partial.get(source);
    if (previous) {
      partial.delete(source);
      bytes = Buffer.concat([previous, bytes]);
    }
    // Only buffer an incomplete player-info record or the start of its header.
    let start = 0;
    while (start < bytes.length) {
      const at = bytes.indexOf(9, start);
      if (at < 0) break;
      start = at + 1;
      if (at + 1 < bytes.length && bytes[at+1] !== 1) continue;
      if (at + 8 <= bytes.length && bytes.readUInt32BE(at+4) !== PLAYER) continue;
      const end = at + 8 <= bytes.length ? at + HEADER_SIZE + bytes.readUInt16BE(at+2) : Infinity;
      if (end > bytes.length) {
        if (partial.size >= 32) partial.delete(partial.keys().next().value);
        partial.set(source, Buffer.from(bytes.slice(at)));
        break;
      }
      const record = frames(bytes.slice(at,end))[0];
      if (record) {
        const info = parsePlayerInfo([record[1]]);
        if (info && info.roleName) {
          if (!busy) onProfile(info); // Explicit offline readNew() replay.
          else for (const entry of waiting.values()) {
            if (entry.qq === String(info.uin) && entry.zone === String(info.serId)) entry.profile = info;
          }
        }
      }
      start = end;
    }
  }

  function readLine(line) {
    if (receivedType == null) {
      const match = /"SOCKET_BYTES_RECEIVED"\s*:\s*(\d+)/.exec(line);
      if (match) receivedType = Number(match[1]);
      return;
    }
    if (!line.includes('"bytes"')) return;
    let event;
    try { event = JSON.parse(line.trim().replace(/,$/, '')); } catch (_) { return; }
    if (!event || event.type !== receivedType || !event.source || !event.params ||
        typeof event.params.bytes !== 'string') return;
    consume(event.source.id, Buffer.from(event.params.bytes,'base64'));
  }

  async function readNew() {
    const fd = await fs.promises.open(file, 'r');
    try {
      const buffer = Buffer.allocUnsafe(MAX_CHUNK);
      const size = (await fd.stat()).size;
      while (offset < size && (!busy || waiting.size)) {
        const {bytesRead} = await fd.read(buffer, 0, Math.min(size-offset, MAX_CHUNK), offset);
        if (!bytesRead) break;
        offset += bytesRead;
        const lines = (tail + buffer.toString('latin1', 0, bytesRead)).split('\n');
        tail = lines.pop();
        if (tail.length > MAX_CHUNK) tail = '';
        for (const line of lines) readLine(line);
      }
    } finally { await fd.close(); }
  }

  function stop(guest) {
    if (!waiting.delete(guest) || waiting.size) return;
    clearTimeout(timer);
    partial.clear();
  }
  async function poll() {
    if (busy) return;
    busy = true;
    try {
      for (const [guest, entry] of waiting) {
        if (guest.isDestroyed() || entry.account.windowName || Date.now() >= entry.until) stop(guest);
      }
      if (waiting.size) await readNew();
      for (const [guest, entry] of waiting) {
        if (!entry.profile) continue;
        stop(guest);
        if (!guest.isDestroyed() && !entry.account.windowName) onProfile(entry.profile, guest);
      }
    } catch (_) { /* writer may still be opening the file */ }
    finally {
      busy = false;
      if (waiting.size) timer = setTimeout(poll, 1000);
      else partial.clear();
    }
  }
  function watchLogin(guest, account) {
    waiting.set(guest, {account, qq:String(account.qq), zone:String(account.lastZoneId), until:Date.now()+90000});
    clearTimeout(timer);
    poll();
  }
  return {watchLogin, stop, readNew};
}

module.exports = {createRoleReader};
