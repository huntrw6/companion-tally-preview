// The flashing / provisioning flow, independent of the DOM so that the same code is exercised by the Node tests (mocked Serial)
// and by the browser smoke. All interaction goes through `ui` callbacks; nothing here stores or logs a setting value.
import { CMD, buildProvPayload, buildVerifyPayload, expectedDigests, newNonce, parseReply, macText } from './ct1.js'
import * as espDefault from './esp.js'
import { Ct1Link, LinkError } from './link.js'
import { loadFirmware, FLASH_4MB } from './manifest.js'

export class FlowError extends Error {
  constructor(code, message, { detail } = {}) {
    super(message)
    this.name = 'FlowError'
    this.code = code
    this.detail = detail
  }
}

export const STEPS = ['firmware', 'connect', 'check', 'flash', 'start', 'settings', 'verify', 'live']
const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms))

/** What is in the settings area right now? (first 16 KiB: two LittleFS metadata blocks of 8 KiB) */
export function classifyFilesystem(bytes) {
  if (bytes.every((b) => b === 0xff)) return 'blank'
  const magic = [...'littlefs'].map((c) => c.charCodeAt(0))
  for (const offset of [8, 0x2000 + 8]) if (magic.every((c, i) => bytes[offset + i] === c)) return 'littlefs'
  return 'foreign'
}

const PROV_MESSAGES = {
  frame: 'The light received a damaged message. Check the USB cable and try again.',
  crc: 'The light received a damaged message. Check the USB cable and try again.',
  overflow: 'The light received an oversized message.',
  length: 'The light received an incomplete message. Try again.',
  payload: 'The light rejected the settings (malformed).',
  opts: 'The light rejected the settings (options).',
  slot: 'The light rejected the camera / slot number.',
  name: 'The light rejected the name.',
  addr: 'The light rejected the Companion address.',
  key: 'The light rejected the group key.',
  net: 'The light rejected the Wi-Fi settings.',
  window: 'The setup window of the light has closed (it accepts settings for 3 minutes after power-up).',
  fs: 'The light cannot use its settings storage.',
  counter: "The light's message counter storage is unreadable; it needs its settings area erased.",
  storage: 'The light could not store the settings. Some may have been written; running setup again is safe.',
}

/**
 * @param {object} ctx
 *   mode 'setup' | 'update', board, port, settings (setup only), fast, eraseSettings,
 *   pinnedManifestSha256, base, fetch, signal,
 *   ui { step(id, state, detail?), log(text), confirm(request) -> Promise<boolean>, notice(text) },
 *   deps { esp, sleep, liveMs }
 */
export async function runFlow(ctx) {
  const { mode, board, port, ui, signal } = ctx
  const esp = ctx.deps?.esp ?? espDefault
  const sleep = ctx.deps?.sleep ?? sleepDefault
  const liveMs = ctx.deps?.liveMs ?? 25000
  const result = { outcome: 'failed', mode, board, writes: { app: false, settingsAreaErased: false, settingsProvisioned: false } }
  let session = null
  let link = null
  const live = { step: null }
  const step = (id, state, detail) => { live.step = state === 'active' ? id : live.step; ui.step(id, state, detail) }
  const check = () => { if (signal?.aborted) throw new FlowError('aborted', 'Cancelled.') }
  const forceClose = () => {
    // abort: closing the port makes every pending read/write reject, which unwinds the flow to the cleanup below
    link?.close().catch(() => {})
    if (session) esp.release(session.transport).catch(() => {})
  }
  signal?.addEventListener('abort', forceClose, { once: true })
  let settings = ctx.settings
  let nonce = null

  const openLink = async () => {
    link = new Ct1Link(port, { sleep })
    await link.open()
  }
  const closeLink = async () => { if (link) { const l = link; link = null; await l.close() } }
  const closeSession = async () => { if (session) { const s = session; session = null; await esp.release(s.transport) } }

  try {
    // ---- 1. firmware: verified before the board is touched
    step('firmware', 'active')
    const fw = await loadFirmware(board, { fetch: ctx.fetch, base: ctx.base ?? '', pinnedManifestSha256: ctx.pinnedManifestSha256 })
    const { entry, manifest, image } = fw
    result.firmware = { version: manifest.firmwareVersion, sha256: entry.sha256, size: entry.size }
    step('firmware', 'done', `version ${manifest.firmwareVersion}, SHA-256 ${entry.sha256.slice(0, 12)}… verified`)
    check()

    // ---- 1b. update mode: what does the light say about itself before we touch it? (best effort, only if it already speaks CT1)
    let before = null
    if (mode === 'update') {
      try {
        await openLink()
        before = await link.waitInfo(1800, { signal })
      } catch (e) {
        if (e.code === 'aborted') throw e
      } finally {
        await closeLink()
      }
      result.before = before
    }

    // ---- 2. bootloader, chip and flash checks
    step('connect', 'active')
    session = await esp.connectBootloader(port, { fast: ctx.fast !== false, log: ui.log })
    result.chip = { chip: session.chip, description: session.description, flash: session.flash, mac: session.mac }
    step('connect', 'done', `${session.description}, ${session.flash} flash`)
    check()

    // ---- 3. settings area, before anything is written
    step('check', 'active')
    const fsBytes = await esp.readRegion(session, entry.fsAddr, 0x4000)
    const fsKind = classifyFilesystem(fsBytes)
    result.settingsArea = fsKind
    let erase = false
    if (mode === 'update') {
      if (fsKind === 'foreign') throw new FlowError('foreign-fs', "This board's settings area was not made by Companion Tally firmware, so it cannot be kept. Use “Set up a light” instead; it offers to erase that area after a clear warning. Nothing was written.")
      step('check', 'done', fsKind === 'blank' ? 'no saved settings on this board yet' : 'saved settings found and will be kept')
    } else {
      erase = Boolean(ctx.eraseSettings) || fsKind === 'foreign'
      if (erase) {
        const ok = await ui.confirm({ kind: 'erase-settings', reason: fsKind === 'foreign' ? 'incompatible' : 'requested', region: { address: entry.fsAddr, size: entry.fsSize } })
        if (!ok) throw new FlowError('declined', 'You chose not to erase the settings area, so nothing was written.')
      }
      step('check', 'done', erase ? 'settings area will be erased (confirmed)' : fsKind === 'blank' ? 'blank board' : 'existing settings are kept unless you replace the pairing')
    }
    check()

    // ---- 4. write: settings area (only if confirmed), then the application image at 0x0, chip-side MD5 verified
    const flashAndStart = async (eraseNow) => {
      step('flash', 'active')
      if (eraseNow) {
        ui.log('Erasing the settings area only (not the whole chip)…')
        await esp.eraseRegion(session, entry.fsAddr, entry.fsSize, { onProgress: (w, t) => ui.step('flash', 'active', `erasing settings area ${Math.round((100 * w) / t)}%`) })
        result.writes.settingsAreaErased = true
      }
      await esp.writeVerified(session, image, entry.flashOffset, { onProgress: (w, t) => ui.step('flash', 'active', `${Math.round((100 * w) / t)}%`) })
      result.writes.app = true
      step('flash', 'done', 'written and verified by the board (MD5)')
      check()
      step('start', 'active')
      await esp.bootApplication(session)
      await closeSession()
      await openLink()
      let hinted = false
      const info = await link.waitInfo(16000, {
        signal,
        onWait: () => { if (!hinted) { hinted = true; ui.notice('If the light does not start by itself: release the BOOT/GPIO0 button and press RST once.') } },
      })
      return info
    }

    let info = await flashAndStart(erase)
    const checkInfo = (i) => {
      if (i.proto !== 1) throw new FlowError('proto', `The light speaks provisioning protocol ${i.proto}, this page speaks 1.`)
      if (i.board !== board) throw new FlowError('wrong-board', `The firmware that started reports board "${i.board}", but you selected "${board}". Nothing further was changed.`)
      if (i.flash !== FLASH_4MB) throw new FlowError('flash-size', 'The running firmware sees a flash chip that is not 4 MB.')
      if (i.fsAddr !== entry.fsAddr || i.fsSize !== entry.fsSize) throw new FlowError('layout', 'The running firmware uses a different settings-area layout than the manifest says.')
      if (i.fw !== manifest.firmwareVersion) throw new FlowError('version', `The light reports firmware ${i.fw}, expected ${manifest.firmwareVersion}.`)
    }
    checkInfo(info)
    result.mac = macText(info.mac)

    // storage the firmware refuses to use: only an erase of the settings area fixes it
    if (!info.fsOk || !info.counterOk) {
      const why = !info.fsOk ? 'The settings area holds an unreadable or foreign filesystem.' : 'The light cannot read its message-counter state.'
      if (mode === 'update' || erase) throw new FlowError('storage-unusable', `${why} ${mode === 'update' ? 'Use “Set up a light” to erase it deliberately.' : 'It stayed unusable after erasing; the flash may be faulty.'}`)
      const ok = await ui.confirm({ kind: 'erase-settings', reason: 'unusable', region: { address: entry.fsAddr, size: entry.fsSize }, detail: why })
      if (!ok) throw new FlowError('declined', `${why} You chose not to erase it, so the board was left with the new firmware but no settings.`)
      await closeLink()
      ui.notice('Put the board back into flashing mode (hold GPIO0 low while resetting, or just replug a D1 mini), then continue.')
      step('connect', 'active', 'reconnecting to erase the settings area')
      session = await esp.connectBootloader(port, { fast: ctx.fast !== false, log: ui.log })
      step('connect', 'done')
      erase = true
      info = await flashAndStart(true)
      checkInfo(info)
      if (!info.fsOk || !info.counterOk) throw new FlowError('storage-unusable', 'The settings storage is still unusable after erasing it. The flash chip may be faulty.')
    }
    step('start', 'done', `light is running firmware ${info.fw}`)
    check()

    if (mode === 'update') {
      step('settings', 'skipped', 'settings untouched')
      step('verify', 'active')
      const kept = before ? before.paired === info.paired && before.slot === info.slot && before.nets === info.nets : null
      if (before && !kept) throw new FlowError('settings-changed', 'The saved settings differ from before the update. Please report this.')
      result.local = { firmwareVerified: true, settingsUntouched: !erase, settingsKept: kept, paired: info.paired, slot: info.slot, networks: info.nets }
      step('verify', 'done', kept === null ? 'settings area was not written' : 'saved settings are unchanged (paired, slot, networks)')
    } else {
      // ---- 5. settings, through the light's own storage over the USB serial line
      step('settings', 'active')
      const sendProv = async (replacePairing) => {
        nonce = newNonce()
        const payload = buildProvPayload(settings, nonce, { replacePairing })
        try {
          return await link.request(CMD.PROV, payload, 'settings', 5000)
        } finally {
          payload.fill(0)
        }
      }
      let reply = await sendProv(false)
      if (!reply.ok && reply.code === 'window') {
        ui.log('Setup window closed; restarting the light…')
        await link.resetBoard()
        info = await link.waitInfo(14000, { signal })
        reply = await sendProv(false)
      }
      if (!reply.ok && reply.code === 'paired') {
        const ok = await ui.confirm({ kind: 'replace-pairing', slot: info.slot, mac: result.mac })
        if (!ok) throw new FlowError('declined', 'This light is already paired with a different Companion. You chose to keep it, so its settings were left unchanged (the firmware was updated).')
        reply = await sendProv(true)
      }
      if (!reply.ok) throw new FlowError(`prov-${reply.code}`, PROV_MESSAGES[reply.code] || `The light refused the settings (${reply.code}).`)
      result.writes.settingsProvisioned = true
      step('settings', 'done', 'accepted and stored by the light')
      check()

      // ---- 6. reboot, read back from flash
      step('verify', 'active', 'light restarts; reading the saved settings back')
      await sleep(1500)
      info = await link.waitInfo(16000, { signal })
      checkInfo(info)
      const verifyNonce = newNonce()
      const vr = await link.request(CMD.VERIFY, buildVerifyPayload(verifyNonce, settings.net.ssid), 'verify', 4000)
      if (!vr.ok) throw new FlowError('verify-failed', `The light could not confirm its saved settings (${vr.code}).`)
      const want = await expectedDigests(settings, verifyNonce)
      if (vr.fields.core !== want.core) throw new FlowError('verify-mismatch', 'After the restart the light reports different Wi-Fi or key data than was sent. The settings did NOT persist correctly. Run setup again.')
      const localSame = vr.fields.local === want.local
      if (!localSame && !info.heard) throw new FlowError('verify-mismatch', 'After the restart the light reports a different slot or Companion address than was sent. Run setup again.')
      result.local = {
        firmwareVerified: true, settingsReadBackAfterReboot: true, paired: info.paired, slot: info.slot, networks: info.nets,
        companionChangedSince: !localSame, ctrlSet: info.ctrl,
      }
      step('verify', 'done', 'Wi-Fi, key, slot and Companion address read back from flash after a restart')
    }

    // ---- 7. live: is it actually working on the network? (separate from the local result)
    step('live', 'active', 'waiting for the light to join Wi-Fi and receive tally data')
    const end = Date.now() + liveMs
    let last = info
    while (Date.now() < end) {
      check()
      try {
        last = await link.waitInfo(2500, { signal })
      } catch (e) {
        if (e.code === 'aborted') throw e
        break
      }
      ui.step('live', 'active', `Wi-Fi ${last.joined ? 'joined' : 'not joined yet'}, Companion ${last.heard ? 'heard' : 'not heard yet'}`)
      if (last.joined && last.heard && last.fresh) break
      await sleep(1500)
    }
    result.live = { joined: last.joined, heard: last.heard, fresh: last.fresh, shown: last.shown, slot: last.slot, uptimeS: last.uptimeS }
    const receiving = last.joined && last.heard && last.fresh
    step('live', receiving ? 'done' : 'warn', receiving ? 'Tally data received' : 'fresh tally data not confirmed yet')
    result.outcome = 'done'
  } catch (e) {
    const aborted = signal?.aborted || e?.code === 'aborted'
    result.outcome = aborted ? 'aborted' : e?.code === 'declined' ? 'declined' : 'failed'
    result.error = aborted ? { code: 'aborted', message: 'Cancelled.' } : { code: e?.code || 'error', message: e?.message || String(e) }
    if (live.step) ui.step(live.step, 'failed', result.error.message)
  } finally {
    signal?.removeEventListener('abort', forceClose)
    nonce?.fill(0)
    try { await closeLink() } catch { /* port already gone */ }
    try { await closeSession() } catch { /* port already gone */ }
    if (settings?.key) settings.key.fill(0)
  }
  return result
}

/** A light that is already running (no flashing): re-read the live status and local readback. */
export async function checkLive(port, { signal, sleep = sleepDefault } = {}) {
  const link = new Ct1Link(port, { sleep })
  try {
    await link.open()
    const info = await link.waitInfo(8000, { signal })
    return { ok: true, info }
  } catch (e) {
    return { ok: false, error: e instanceof LinkError ? e.message : String(e?.message || e) }
  } finally {
    await link.close()
  }
}
export { parseReply }
