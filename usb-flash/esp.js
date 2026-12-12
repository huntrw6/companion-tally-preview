// The only module that talks to esptool-js (lockfile-pinned, vendored): bootloader connection, chip / flash checks, verified writes.
let ESPLoader, Transport
export function useSerialDriver(driver) {
  if (typeof driver.ESPLoader !== 'function' || typeof driver.Transport !== 'function') throw new Error('The USB driver is invalid.')
  ;({ ESPLoader, Transport } = driver)
}
import { md5Hex } from './md5.js'

export class FlashError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'FlashError'
    this.code = code
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const REQUIRED_FLASH = '4MB'

/** esptool-js writes progress and diagnostics to a "terminal"; route them to our (credential-free) log. */
function terminal(log) {
  return { clean() {}, write(s) { log(String(s).trimEnd()) }, writeLine(s) { log(String(s).trimEnd()) } }
}

/**
 * Open the port in the ROM bootloader and identify the chip. Rejects anything that is not a 4 MB ESP8266 with a message that says
 * what was found. `fast` = 460800 baud, otherwise 115200 (slow but works with poor cables / adapters).
 */
export async function connectBootloader(port, { fast = true, log = () => {} } = {}) {
  const transport = new Transport(port, false)
  const loader = new ESPLoader({ transport, baudrate: fast ? 460800 : 115200, romBaudrate: 115200, terminal: terminal(log), debugLogging: false })
  try {
    // identify first; the stub is only uploaded to a chip that passed the checks (a wrong board is never written to)
    try {
      await loader.detectChip('default_reset')
    } catch (e) {
      throw new FlashError('connect', `Could not talk to the board's bootloader: ${e?.message || e}. Put the board into flashing mode (see the instructions above) and try again.`)
    }
    const chip = loader.chip?.CHIP_NAME
    if (chip !== 'ESP8266') throw new FlashError('chip', `This is a ${chip || 'unknown chip'}, not an ESP8266. This flasher only supports the ESP-12E/F and D1 mini boards. Nothing was written.`)
    const description = await loader.chip.getChipDescription(loader)
    if (/8285/.test(description)) throw new FlashError('chip', 'This is an ESP8285 (built-in 1-2 MB flash). Only 4 MB ESP8266 boards are supported. Nothing was written.')
    try {
      await loader.runStub()
      if (loader.romBaudrate !== loader.baudrate) await loader.changeBaud()
    } catch (e) {
      throw new FlashError('connect', `The flasher stub did not start: ${e?.message || e}. Try the slower speed option.`)
    }
    const flash = await loader.detectFlashSize()
    if (flash !== REQUIRED_FLASH) throw new FlashError('flash-size', `This board has ${flash || 'unknown'} of flash; the tally firmware needs a 4 MB ESP-12E/F or D1 mini. Nothing was written.`)
    const mac = await loader.chip.readMac(loader)
    return { loader, transport, chip, description, flash, mac }
  } catch (e) {
    await release(transport)
    throw e
  }
}

export async function readRegion(session, address, size) {
  return session.loader.readFlash(address, size)
}

/** Write `data` at `address` with chip-side MD5 verification. Throws FlashError('verify') if the board reports different data. */
export async function writeVerified(session, data, address, { onProgress = () => {} } = {}) {
  try {
    await session.loader.writeFlash({
      fileArray: [{ data, address }],
      flashMode: 'keep', flashFreq: 'keep', flashSize: 'keep',
      eraseAll: false, compress: true,
      reportProgress: (_i, written, total) => onProgress(written, total),
      calculateMD5Hash: (image) => md5Hex(image),
    })
  } catch (e) {
    if (/MD5/i.test(String(e?.message))) throw new FlashError('verify', 'Verification failed: what the board stored is not what was sent. The flash may be worn or the connection unreliable. Try again; use the slower speed option if it repeats.')
    throw new FlashError('write', `Writing failed: ${e?.message || e}`)
  }
}

/** Erase one region (the settings area) by writing 0xFF over it with verification; never a whole-chip erase. */
export async function eraseRegion(session, address, size, { onProgress } = {}) {
  await writeVerified(session, new Uint8Array(size).fill(0xff), address, { onProgress })
}

/** Leave the bootloader: normal boot of the application (GPIO0 high). */
export async function bootApplication(session) {
  try {
    await session.transport.setDTR(false)
    await session.transport.setRTS(true)
    await sleep(120)
    await session.transport.setRTS(false)
  } catch { /* adapters without control lines: the caller tells the user to press RST */ }
}

export async function release(transport) {
  try { await transport.disconnect() } catch { /* already closed */ }
}
