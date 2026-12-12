// Form validation, mirroring what the firmware accepts (firmware/src/provision.cpp, ctrl_addr.cpp, wifi_policy.cpp).
// Every function returns { ok: true, value } or { ok: false, error } with a message written for the person at the keyboard.
// Nothing here reads or writes storage, URLs or the network.

const encoder = new TextEncoder()
const ok = (value) => ({ ok: true, value })
const bad = (error) => ({ ok: false, error })

export const DEFAULT_UDP_PORT = 7771
// Ports that are certainly Companion's / a browser's web ports, never the module's UDP port.
const WEB_PORTS = new Map([[8000, "8000 is Companion's web interface"], [80, '80 is the HTTP port'], [443, '443 is the HTTPS port']])

function byteLength(text) { return encoder.encode(text).length }
function hasControl(text) { return /[\u0000-\u001f\u007f]/.test(text) }

export function validateSsid(text) {
  if (typeof text !== 'string' || !text) return bad('Enter the Wi-Fi name (SSID).')
  if (!text.isWellFormed()) return bad('The Wi-Fi name is not valid text.')
  if (hasControl(text)) return bad('The Wi-Fi name contains a control character.')
  const n = byteLength(text)
  if (n > 32) return bad(`A Wi-Fi name is at most 32 bytes long (this one is ${n}).`)
  return ok(text)
}

export function validatePassword(text, open) {
  if (open) return ok('')
  if (typeof text !== 'string' || !text) return bad('Enter the Wi-Fi password, or tick "open network".')
  if (!text.isWellFormed() || hasControl(text)) return bad('The Wi-Fi password contains a character that cannot be sent.')
  const n = byteLength(text)
  if (n < 8) return bad('A WPA password has at least 8 characters. For a network without a password tick "open network".')
  if (n > 63) return bad(`A Wi-Fi password is at most 63 bytes long (this one is ${n}).`)
  return ok(text)
}

export function validateAccessCode(text) {
  if (!text) return ok('')
  if (!text.isWellFormed() || hasControl(text)) return bad('The access code contains a character that cannot be sent.')
  const n = byteLength(text)
  if (n > 63) return bad(`An access code is at most 63 bytes long (this one is ${n}).`)
  return ok(text)
}

function dottedQuad(host) {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const out = []
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null
    out.push(Number(p))
  }
  return out
}

/** "host", "host:port", "a.b.c.d[:port]". Default UDP port 7771. IPv4 / DNS names only, at most 32 characters like the light's setting. */
export function validateController(text) {
  const t = typeof text === 'string' ? text : ''
  if (!t) return bad('Enter the address of the computer that runs Companion, e.g. 192.0.2.10 (optionally followed by :7771).')
  if (/\s/.test(t) || /[/?#@\\]/.test(t) || t.includes('://')) return bad('Enter only the address, without http:// or any path, e.g. 192.0.2.10')
  if (t.startsWith('[') || (t.match(/:/g) || []).length > 1) return bad('IPv6 addresses are not supported. Use an IPv4 address or a host name.')
  if (t.length > 32) return bad('The address can be at most 32 characters. Use the IP address instead of a long host name.')
  const [host, portText, ...extra] = t.split(':')
  if (extra.length || !host) return bad('Use the form host or host:port.')
  if (!/^[A-Za-z0-9.-]+$/.test(host)) return bad('The host may only contain letters, digits, "-" and ".".')
  let port = DEFAULT_UDP_PORT
  if (portText !== undefined) {
    if (!/^\d{1,5}$/.test(portText)) return bad('The port must be a number from 1 to 65535.')
    port = Number(portText)
    if (port < 1 || port > 65535) return bad('The port must be a number from 1 to 65535.')
    if (WEB_PORTS.has(port)) return bad(`${WEB_PORTS.get(port)}, not the port the lights talk to. Use the ESP Tally module's UDP port (${DEFAULT_UDP_PORT} unless you changed it), or leave the port out.`)
  }
  if (/^[0-9.]+$/.test(host)) {
    const q = dottedQuad(host)
    if (!q) return bad('That is not a valid IPv4 address.')
    if (q[0] === 0 || q[0] === 127) return bad("127.x.x.x and 0.x.x.x are the light itself, not your Companion computer.")
    if (q[0] >= 224) return bad('Multicast and broadcast addresses cannot be used.')
  } else if (host.toLowerCase() === 'localhost') {
    return bad('"localhost" would be the light itself. Use the address of the Companion computer.')
  } else if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return bad('That host name is not valid.')
  }
  return ok({ text: t, host, port })
}

export function validateSlot(text) {
  const t = String(text ?? '').trim()
  if (!/^\d{1,2}$/.test(t)) return bad('Enter the camera / tally slot, a number from 1 to 64.')
  const n = Number(t)
  if (n < 1 || n > 64) return bad('The camera / tally slot is a number from 1 to 64.')
  return ok(n)
}

const B64 = /^[A-Za-z0-9+/]{43}=$/
/** The Companion group key: 44-character Base64 of 32 bytes. Returns the raw key and its group id (4 bytes hex) for display. */
export async function validateGroupKey(text) {
  const t = String(text ?? '').trim()
  if (!t) return bad('Paste the group key from Companion (ESP Tally connection settings, "group key").')
  if (!B64.test(t)) return bad('The group key is 44 characters of Base64 ending in "=". Copy it again from the ESP Tally connection settings.')
  const bin = atob(t)
  const key = Uint8Array.from(bin, (c) => c.charCodeAt(0))
  // Canonical encoding only (the last character carries 4 unused bits).
  if (btoa(String.fromCharCode(...key)) !== t) return bad('That is not a valid group key.')
  if (key.every((b) => b === 0)) return bad('An all-zero key is not valid.')
  const label = new TextEncoder().encode('ctally-group')
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', Uint8Array.from([...label, ...key])))
  const id = digest.subarray(0, 4)
  if (id.every((b) => b === 0)) return bad('That key is reserved. Generate a new one in Companion.')
  return ok({ key, groupId: Array.from(id, (b) => b.toString(16).padStart(2, '0')).join('') })
}

/**
 * Whole form -> settings for ct1.buildProvPayload, or the list of per-field errors.
 * form: { ssid, open, password, hidden, splash, code, controller, slot, groupKey }
 */
export async function validateForm(form) {
  const errors = {}
  const take = (field, r) => { if (!r.ok) { errors[field] = r.error; return undefined } return r.value }
  const ssid = take('ssid', validateSsid(form.ssid))
  const psk = take('password', validatePassword(form.password, form.open))
  const code = take('code', validateAccessCode(form.splash ? form.code : ''))
  const controller = take('controller', validateController(form.controller))
  const slot = take('slot', validateSlot(form.slot))
  const key = take('groupKey', await validateGroupKey(form.groupKey))
  if (Object.keys(errors).length) return { ok: false, errors }
  return ok({
    slot,
    name: `Cam ${slot}`,
    controller: controller.text,
    controllerParts: controller,
    key: key.key,
    groupId: key.groupId,
    net: { ssid, psk, hidden: Boolean(form.hidden), portal: Boolean(form.splash), code },
  })
}
