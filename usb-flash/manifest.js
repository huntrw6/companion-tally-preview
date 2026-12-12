// Fetch and verify the firmware that ships with this page. The page is static; manifest.json and firmware/<board>/firmware.bin live next
// to it. Nothing is trusted until: (1) the manifest's SHA-256 equals the digest baked into the page at build time (so a stale cached
// manifest or a half-deployed site is caught), (2) the firmware's size and SHA-256 equal the manifest entry, (3) the image header looks
// like an ESP8266 4 MB image. Any mismatch aborts BEFORE the board is touched.
import { toHex } from './ct1.js'

export class ManifestError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ManifestError'
    this.code = code
  }
}

export const SUPPORTED_PROTOCOL = 1
export const FLASH_4MB = 4 * 1024 * 1024
const BOARD_IDS = /^[a-z0-9_]{1,16}$/
const SAFE_PATH = /^firmware\/[a-z0-9_]{1,16}\/firmware\.bin$/

export async function sha256Hex(bytes) {
  return toHex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)))
}

async function getBytes(fetchImpl, url, what) {
  let res
  try {
    res = await fetchImpl(url, { cache: 'no-cache', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' })
  } catch (e) {
    throw new ManifestError('download', `Could not download ${what} (${e?.message || 'network error'}). Check your connection and reload the page.`)
  }
  if (!res.ok) throw new ManifestError('download', `Could not download ${what} (HTTP ${res.status}).`)
  return new Uint8Array(await res.arrayBuffer())
}

/** Header sanity of an ESP8266 application image: magic 0xE9, flash-size nibble 4 (= 4 MB). */
export function checkImageHeader(bytes) {
  if (bytes.length < 16 || bytes[0] !== 0xe9) throw new ManifestError('image', 'The firmware file is not an ESP8266 image (bad header).')
  if ((bytes[3] & 0xf0) !== 0x40) throw new ManifestError('image', 'The firmware image is not built for 4 MB flash.')
}

/**
 * @param {string} board manifest board id
 * @param {{ fetch?: typeof fetch, base?: string, pinnedManifestSha256: string }} opts
 * @returns {{ manifest, entry, image: Uint8Array, manifestSha256: string }}
 */
export async function loadFirmware(board, { fetch: fetchImpl = globalThis.fetch.bind(globalThis), base = '', pinnedManifestSha256 }) {
  if (!/^[0-9a-f]{64}$/.test(pinnedManifestSha256 || '')) throw new ManifestError('pin', 'This page has no firmware manifest hash. It was not built correctly; do not use it.')
  const manifestBytes = await getBytes(fetchImpl, `${base}manifest.json`, 'the firmware manifest')
  const manifestSha256 = await sha256Hex(manifestBytes)
  if (manifestSha256 !== pinnedManifestSha256) {
    throw new ManifestError('manifest-hash', 'The firmware manifest does not match this page (stale cache or an incomplete deployment). Reload the page with Ctrl+Shift+R; if it persists, do not flash.')
  }
  let manifest
  try { manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)) } catch { throw new ManifestError('manifest', 'The firmware manifest is not valid JSON.') }
  if (manifest?.schema !== 1 || typeof manifest.boards !== 'object' || manifest.boards === null) throw new ManifestError('manifest', 'Unsupported manifest format.')
  if (manifest.provisioningProtocol !== SUPPORTED_PROTOCOL) throw new ManifestError('protocol', `This page speaks provisioning protocol ${SUPPORTED_PROTOCOL}; the firmware bundle uses ${manifest.provisioningProtocol}.`)
  if (!BOARD_IDS.test(board) || !Object.hasOwn(manifest.boards, board)) throw new ManifestError('board', `No firmware for board "${board}" in this build.`)
  const entry = manifest.boards[board]
  if (entry.chip !== 'ESP8266' || entry.flashBytes !== FLASH_4MB || entry.flashOffset !== 0) throw new ManifestError('manifest', 'The manifest entry is not a 4 MB ESP8266 image at offset 0.')
  if (!SAFE_PATH.test(entry.file) || !entry.file.includes(`/${board}/`)) throw new ManifestError('manifest', 'The manifest names an unexpected firmware path.')
  if (!Number.isInteger(entry.size) || entry.size < 100_000 || entry.size > 1_000_000) throw new ManifestError('manifest', 'The manifest firmware size is implausible.')
  if (!/^[0-9a-f]{64}$/.test(entry.sha256 || '')) throw new ManifestError('manifest', 'The manifest has no firmware SHA-256.')
  if (!Number.isInteger(entry.fsAddr) || !Number.isInteger(entry.fsSize) || entry.fsAddr < entry.size || entry.fsAddr + entry.fsSize > FLASH_4MB || entry.fsAddr % 4096 || entry.fsSize % 4096) {
    throw new ManifestError('manifest', 'The manifest settings-area range is invalid.')
  }
  const image = await getBytes(fetchImpl, `${base}${entry.file}`, 'the firmware')
  if (image.length !== entry.size) throw new ManifestError('firmware-size', `The firmware download is ${image.length} bytes, expected ${entry.size}. Reload and try again.`)
  const actual = await sha256Hex(image)
  if (actual !== entry.sha256) throw new ManifestError('firmware-hash', 'The downloaded firmware does not match its published SHA-256. Nothing was flashed. Reload and try again; if it persists, do not use this page.')
  checkImageHeader(image)
  return { manifest, entry, image, manifestSha256 }
}
