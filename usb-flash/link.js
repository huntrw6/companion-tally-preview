// A CT1 session with the light over Web Serial at 115200 baud. Line oriented: sends framed requests (paced, so the light's small UART
// buffer never overflows), reads text lines, ignores everything that is not an "@CT1" reply (boot-ROM noise, firmware log lines).
// Never logs frames or reply values: callers get a redacted summary only.
import { CMD, encodeLine, parseReply, parseInfo } from './ct1.js'

export const BAUD = 115200
const CHUNK = 48
const CHUNK_GAP_MS = 25

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class LinkError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'LinkError'
    this.code = code
  }
}

export class Ct1Link {
  /** @param {SerialPort} port */
  constructor(port, { sleep: sleepImpl = sleep } = {}) {
    this.port = port
    this.sleep = sleepImpl
    this.opened = false
    this.waiter = null
    this.noiseLines = 0
    this.pump = null
  }

  async open() {
    if (this.opened) return
    try {
      await this.port.open({ baudRate: BAUD, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', bufferSize: 4096 })
    } catch (e) {
      throw new LinkError('open', `The serial port could not be opened (${e?.message || 'error'}). Close other programs that use it (Arduino IDE, serial monitors, other tabs).`)
    }
    this.opened = true
    this.writer = this.port.writable.getWriter()
    this.reader = this.port.readable.getReader()
    this.pump = this.#pump()
  }

  async #pump() {
    const decoder = new TextDecoder('utf-8', { fatal: false })
    let buffer = ''
    try {
      for (;;) {
        const { value, done } = await this.reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        if (buffer.length > 4096) buffer = buffer.slice(-1024)
        let nl
        while ((nl = buffer.search(/[\r\n]/)) >= 0) {
          const line = buffer.slice(0, nl)
          buffer = buffer.slice(nl + 1)
          if (line) this.#line(line)
        }
      }
    } catch {
      // the port was closed or unplugged: pending requests time out or are rejected by close()
    }
  }

  #line(line) {
    const at = line.indexOf('@CT1 ')
    const reply = at >= 0 ? parseReply(line.slice(at)) : null
    if (!reply) { this.noiseLines++; return }
    const w = this.waiter
    if (w && (reply.cmd === w.cmd || reply.cmd === 'ERR')) { this.waiter = null; w.resolve(reply) }
  }

  async #write(text) {
    const bytes = new TextEncoder().encode(text)
    for (let i = 0; i < bytes.length; i += CHUNK) {
      await this.writer.write(bytes.subarray(i, i + CHUNK))
      if (i + CHUNK < bytes.length) await this.sleep(CHUNK_GAP_MS)
    }
  }

  /** Send one frame and wait for its reply (or an ERR). Resolves with the parsed reply; rejects with LinkError('timeout'). */
  async request(cmd, payload, name, timeoutMs = 1500) {
    if (!this.opened) throw new LinkError('closed', 'The serial port is not open.')
    if (this.waiter) throw new LinkError('busy', 'Another request is in progress.')
    const replyName = { [CMD.INFO]: 'INFO', [CMD.PROV]: 'PROV', [CMD.VERIFY]: 'VERIFY' }[cmd]
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (this.waiter?.reject === reject) this.waiter = null; reject(new LinkError('timeout', `No answer from the light to ${name || replyName}.`)) }, timeoutMs)
      this.waiter = { cmd: replyName, resolve: (r) => { clearTimeout(timer); resolve(r) }, reject }
    })
    result.catch(() => {})
    try {
      // a leading newline ends any half-received line in the light's parser
      await this.#write('\n' + encodeLine(cmd, payload))
    } catch (e) {
      this.waiter = null
      throw new LinkError('write', `Writing to the serial port failed (${e?.message || 'error'}).`)
    }
    return result
  }

  /** Poll INFO until the light answers (it is probably still booting). Resolves with the parsed INFO. */
  async waitInfo(totalMs = 12000, { signal, onWait } = {}) {
    const end = Date.now() + totalMs
    let attempts = 0
    while (Date.now() < end) {
      if (signal?.aborted) throw new LinkError('aborted', 'Cancelled.')
      try {
        const reply = await this.request(CMD.INFO, new Uint8Array(0), 'INFO', 700)
        if (reply.ok && reply.cmd === 'INFO') return parseInfo(reply)
      } catch (e) {
        if (e.code !== 'timeout') throw e
      }
      if (++attempts % 4 === 0) onWait?.(attempts)
      await this.sleep(300)
    }
    throw new LinkError('no-info', 'The light did not answer. It may not have restarted, or it runs older firmware without USB setup.')
  }

  /** Pulse EN through RTS (classic USB-serial auto-reset wiring, GPIO0 kept high = normal boot). Silent if the adapter has no control lines. */
  async resetBoard() {
    try {
      await this.port.setSignals({ dataTerminalReady: false, requestToSend: true })
      await this.sleep(120)
      await this.port.setSignals({ dataTerminalReady: false, requestToSend: false })
      return true
    } catch {
      return false
    }
  }

  async close() {
    if (!this.opened) return
    this.opened = false
    const w = this.waiter
    this.waiter = null
    w?.reject(new LinkError('closed', 'The serial port was closed.'))
    try { await this.reader.cancel() } catch { /* already closed */ }
    try { this.reader.releaseLock() } catch { /* ignore */ }
    await this.pump
    try { this.writer.releaseLock() } catch { /* ignore */ }
    try { await this.port.close() } catch { /* unplugged */ }
  }
}
