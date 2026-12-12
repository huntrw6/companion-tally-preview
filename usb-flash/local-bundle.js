// GitHub Pages never serves these three inputs. Read them locally, pin their hashes,
// then make the firmware available to the existing verified flasher without HTTP.
import { loadFirmware, sha256Hex } from './manifest.js'
import { useSerialDriver } from './esp.js'

const MANIFESTS = new Set([
  '670d2b81ba8465f1e4bcd13a7d1721ab23489acb25ee498d9bb1ee26563e1915', // mitti staging v2
  'e1506904a44a128f1f2dc167060ffb675d35d9ee28695cb18a8c50310bbb8695', // original 1.3.0 package
])
const DRIVER_PATH = 'vendor/esptool-js.bundle.js'
const DRIVER_SHA256 = 'd6a4b0b7c9b747a7370cfa976164a962f56332d5faa7c3b45cdb95a2a8b1d456'
const IMAGES = ['firmware/esp12e/firmware.bin', 'firmware/d1_mini/firmware.bin']

export async function loadLocalBundle(files) {
  const wanted = new Set(['manifest.json', DRIVER_PATH, ...IMAGES])
  const selected = new Map()
  let root
  for (const file of files) {
    const [dir, ...parts] = file.webkitRelativePath.split('/')
    if (!dir || (root && root !== dir)) throw new Error('Choose one unpacked usb-flasher folder.')
    root = dir
    const name = parts.join('/')
    if (!wanted.has(name)) continue
    if (selected.has(name)) throw new Error('The bundle contains duplicate files.')
    selected.set(name, file)
  }
  if (selected.size !== wanted.size) throw new Error('Choose the unpacked usb-flasher folder containing manifest.json, firmware/, and vendor/.')
  const bytes = new Map()
  for (const [name, file] of selected) {
    if (!file.size || file.size > 1024 * 1024 || (name === 'manifest.json' && file.size > 8192)) throw new Error('A bundle file has an unexpected size.')
    bytes.set(name, new Uint8Array(await file.arrayBuffer()))
  }
  const pinned = await sha256Hex(bytes.get('manifest.json'))
  if (!MANIFESTS.has(pinned)) throw new Error('This build does not recognize the firmware manifest. No USB device was accessed.')
  const localFetch = async (name) => bytes.has(name) && name !== DRIVER_PATH
    ? new Response(bytes.get(name), { status: 200 }) : new Response(null, { status: 404 })
  const [firmware] = await Promise.all(['esp12e', 'd1_mini'].map(board => loadFirmware(board, { fetch:localFetch, pinnedManifestSha256:pinned })))
  if (await sha256Hex(bytes.get(DRIVER_PATH)) !== DRIVER_SHA256) throw new Error('The USB driver does not match its pinned checksum. No USB device was accessed.')
  const source = URL.createObjectURL(new Blob([bytes.get(DRIVER_PATH)], { type: 'text/javascript' }))
  try {
    useSerialDriver(await import(source))
  } finally {
    URL.revokeObjectURL(source)
    bytes.delete(DRIVER_PATH)
  }
  return { pinned, fetch:localFetch, manifest:firmware.manifest }
}
