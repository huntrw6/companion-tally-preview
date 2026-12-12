// CT1: the USB-serial provisioning protocol of the light (docs/PROVISIONING.md). Framing, payloads and digests.
// Pure functions, no DOM, no network. The firmware counterpart is firmware/src/provision.cpp; both are tested against
// test/vectors/ct1.json (written by an independent Python implementation) and the real firmware parser (test/ct1-native.test.js).

export const PREFIX = '~CT1:'
export const CMD = Object.freeze({ INFO: 1, PROV: 2, VERIFY: 3 })
export const NONCE_SIZE = 16
export const MAX_PAYLOAD = 288

const encoder = new TextEncoder()

export class Ct1Error extends Error {
  constructor(field, message) {
    super(message)
    this.name = 'Ct1Error'
    this.field = field
  }
}

let crcTable
export function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (const b of bytes) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

export function toHex(bytes) {
  let s = ''
  for (const b of bytes) s += b.toString(16).padStart(2, '0')
  return s
}
export function fromHex(text) {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(text)) throw new Ct1Error('hex', 'not hexadecimal')
  const out = new Uint8Array(text.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(2 * i, 2 * i + 2), 16)
  return out
}
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

/** One frame as the text line the light expects: "~CT1:" + hex(cmd | len16le | payload | crc32le) + "\n". */
export function encodeLine(cmd, payload = new Uint8Array(0)) {
  if (payload.length > MAX_PAYLOAD) throw new Ct1Error('payload', 'payload too large')
  const head = concat([Uint8Array.of(cmd, payload.length & 255, payload.length >> 8), payload])
  const crc = crc32(head)
  const tail = Uint8Array.of(crc & 255, (crc >>> 8) & 255, (crc >>> 16) & 255, crc >>> 24)
  return PREFIX + toHex(concat([head, tail])) + '\n'
}

/** u8 length + UTF-8. Rejects what the firmware rejects: lone surrogates, control characters, bad lengths. */
export function str(text, field, min, max) {
  if (typeof text !== 'string') throw new Ct1Error(field, `${field} must be text`)
  if (!text.isWellFormed()) throw new Ct1Error(field, `${field} is not valid Unicode text`)
  const bytes = encoder.encode(text)
  if (bytes.length < min || bytes.length > max) throw new Ct1Error(field, `${field} must be ${min}-${max} bytes (is ${bytes.length})`)
  for (const b of bytes) if (b < 0x20 || b === 0x7f) throw new Ct1Error(field, `${field} contains a control character`)
  return concat([Uint8Array.of(bytes.length), bytes])
}

export function newNonce() {
  return globalThis.crypto.getRandomValues(new Uint8Array(NONCE_SIZE))
}

/**
 * Settings as validated by validate.js:
 * { slot, name, controller, key: Uint8Array(32), net: { ssid, psk, hidden, portal, code } }
 */
export function buildProvPayload(s, nonce, { replacePairing = false } = {}) {
  if (!(nonce instanceof Uint8Array) || nonce.length !== NONCE_SIZE) throw new Ct1Error('nonce', 'bad nonce')
  if (!(s.key instanceof Uint8Array) || s.key.length !== 32) throw new Ct1Error('key', 'bad group key')
  if (!Number.isInteger(s.slot) || s.slot < 1 || s.slot > 64) throw new Ct1Error('slot', 'slot must be 1-64')
  const code = s.net.code || ''
  const portal = Boolean(s.net.portal || code)
  const flags = (s.net.hidden ? 1 : 0) | (portal ? 2 : 0) | (code ? 4 : 0)
  return concat([
    nonce,
    Uint8Array.of(replacePairing ? 1 : 0, s.slot),
    str(s.name, 'name', 1, 32),
    str(s.controller, 'controller', 1, 32),
    s.key,
    Uint8Array.of(flags),
    str(s.net.ssid, 'ssid', 1, 32),
    str(s.net.psk, 'psk', 0, 63),
    code ? str(code, 'code', 1, 63) : new Uint8Array(0),
  ])
}

export function buildVerifyPayload(nonce, ssid) {
  return concat([nonce, str(ssid, 'ssid', 1, 32)])
}

async function sha256(bytes) {
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
}

/** What the light should report after a reboot: "core" (key + Wi-Fi) and "local" (slot, name, controller). 32 hex chars each. */
export async function expectedDigests(s, nonce) {
  const code = s.net.code || ''
  const flags = (s.net.hidden ? 1 : 0) | (s.net.portal || code ? 2 : 0)
  const core = await sha256(concat([
    encoder.encode('CT1VK'), nonce, s.key, Uint8Array.of(flags),
    str(s.net.ssid, 'ssid', 1, 32), str(s.net.psk, 'psk', 0, 63), str(code, 'code', 0, 63),
  ]))
  const local = await sha256(concat([
    encoder.encode('CT1VL'), nonce, Uint8Array.of(s.slot), str(s.name, 'name', 1, 32), str(s.controller, 'controller', 1, 32),
  ]))
  return { core: toHex(core.subarray(0, 16)), local: toHex(local.subarray(0, 16)) }
}

/**
 * One line from the light. Returns null for anything that is not a CT1 reply (boot noise, firmware log lines).
 * { cmd: 'INFO'|'PROV'|'VERIFY'|'ERR', ok: boolean, code?: string, fields: {k: v} }
 */
export function parseReply(line) {
  const m = /^@CT1 (INFO|PROV|VERIFY|ERR) (ok|err)((?: [a-z0-9_]+=[^\s]*)*)\s*$/.exec(line.trim())
  if (!m) return null
  const fields = {}
  for (const part of m[3].trim().split(' ').filter(Boolean)) {
    const eq = part.indexOf('=')
    fields[part.slice(0, eq)] = part.slice(eq + 1)
  }
  return { cmd: m[1], ok: m[2] === 'ok', code: fields.code, fields }
}

/** INFO fields as typed values. */
export function parseInfo(reply) {
  const f = reply.fields
  const n = (k) => Number(f[k])
  return {
    fw: f.fw, proto: n('proto'), board: f.board, mac: f.mac,
    paired: f.paired === '1', slot: n('slot'), rev: n('rev'), nets: n('nets'), ctrl: f.ctrl === '1',
    fsOk: f.fs === 'ok', counterOk: f.counter === 'ok',
    flash: n('flash'), fsAddr: n('fsaddr'), fsSize: n('fssize'), windowS: n('win'), caps: n('caps'),
    joined: f.joined === '1', heard: f.heard === '1', fresh: f.fresh === '1', shown: n('shown'), uptimeS: n('up'),
  }
}

export function macText(hex12) {
  return hex12.match(/../g).join(':')
}
