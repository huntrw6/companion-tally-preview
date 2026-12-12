// The page: form, progress, confirmation dialogs, result. All device work is in flow.js; nothing here touches storage, cookies, URLs or the network
// except fetching manifest.json and the firmware image from this same site (see manifest.js; connect-src 'self').
import { runFlow, checkLive } from './flow.js'
import { validateForm } from './validate.js'
import { macText } from './ct1.js'
import { loadLocalBundle } from './local-bundle.js'

const $ = (id) => document.getElementById(id)
let bundle, bundleLoading = false
const FIELDS = ['ssid', 'password', 'code', 'controller', 'slot', 'groupKey']

const state = { mode: 'setup', board: 'esp12e', running: false, port: null, form: { ok: false, errors: {} }, touched: new Set(), abort: null, secrets: [], lastResult: null, validateSeq: 0 }

// ------------------------------------------------------------------ compatibility
function compatibility() {
  if (!globalThis.isSecureContext) return { title: 'This page needs HTTPS', text: 'Web Serial only works on pages served over HTTPS (or from localhost). Open the HTTPS address of this site instead.' }
  if (!('serial' in navigator)) return { title: 'This browser cannot flash boards', text: 'Use a desktop version of Google Chrome or Microsoft Edge. Firefox, Safari, phones and tablets do not support Web Serial.' }
  return null
}

// ------------------------------------------------------------------ small helpers
function redact(text) {
  let out = String(text)
  for (const s of state.secrets) if (s.length >= 4) out = out.split(s).join('•••')
  return out
}
function log(line) {
  const el = $('log')
  const text = redact(line)
  if (!text) return
  el.textContent += `${text}\n`
  if (el.textContent.length > 60000) el.textContent = el.textContent.slice(-40000)
  el.scrollTop = el.scrollHeight
}
function setNotice(text) {
  const el = $('notice')
  el.textContent = redact(text || '')
  el.hidden = !text
}
function readForm() {
  return {
    ssid: $('ssid').value, open: $('open').checked, password: $('password').value, hidden: $('hidden').checked, splash: $('splash').checked,
    code: $('code').value, controller: $('controller').value.trim(), slot: $('slot').value, groupKey: $('groupKey').value,
  }
}
function showErrors(all = false) {
  for (const f of FIELDS) {
    const el = $(`err-${f}`)
    if (el) el.textContent = all || state.touched.has(f) ? state.form.errors?.[f] ?? '' : ''
  }
}
async function revalidate() {
  const seq = ++state.validateSeq
  const form = readForm()
  const r = state.mode === 'setup' ? await validateForm(form) : { ok: true, value: null, errors: {} }
  if (seq !== state.validateSeq) return
  state.form = r.ok ? { ok: true, value: r.value, errors: {} } : { ok: false, errors: r.errors }
  const idEl = $('key-id')
  if (r.ok && r.value) { idEl.textContent = `Group key accepted (group id ${r.value.groupId}).`; idEl.hidden = false } else idEl.hidden = true
  showErrors()
  updateStart()
}
function updateStart() {
  const unsupported = compatibility()
  const ready = !state.running && !unsupported && Boolean(bundle) && !bundleLoading && (state.mode === 'update' || state.form.ok)
  $('start').disabled = !ready
  $('start-hint').textContent = unsupported ? '' : !bundle ? 'Load the verified local bundle above to enable flashing.' : state.mode === 'setup' && !state.form.ok ? 'Fill in the settings above to enable flashing.' : ''
}
function applyMode() {
  state.mode = document.querySelector('input[name=task]:checked').value
  state.board = document.querySelector('input[name=board]:checked').value
  $('s-settings').hidden = state.mode !== 'setup'
  for (const el of document.querySelectorAll('[data-board]')) el.hidden = el.dataset.board !== state.board
  revalidate()
}
function resetRun() {
  for (const li of document.querySelectorAll('#steps li')) { li.removeAttribute('data-state'); li.querySelector('.detail').textContent = '' }
  $('result').hidden = true
  setNotice('')
}
function stepUi(id, st, detail) {
  const li = document.querySelector(`#steps li[data-step="${id}"]`)
  if (!li) return
  li.dataset.state = st
  if (detail !== undefined) li.querySelector('.detail').textContent = redact(detail)
}

// ------------------------------------------------------------------ confirmation dialogs (typed, exact)
function confirmDialog(req) {
  const dlg = $('confirm-dialog')
  let phrase, title, okText, body
  if (req.kind === 'erase-settings') {
    phrase = 'ERASE SETTINGS AREA'
    title = "Erase this board's saved settings?"
    okText = 'Erase settings area and continue'
    const why = { incompatible: "The settings area of this board holds data that is not from Companion Tally firmware, so the light cannot use it.", requested: 'You asked for a clean slate.', unusable: req.detail || "The light's settings storage is unusable." }[req.reason]
    body = `<p>${why}</p><p>This <strong>permanently deletes</strong> the saved Wi-Fi networks, the pairing key, the light's settings and its message counter on this board (flash region 0x${req.region.address.toString(16)}, ${Math.round(req.region.size / 1024)}&nbsp;KiB). It can not be undone. The rest of the chip is not erased.</p>` +
      `<p>If this board is a light that is in use, it will drop out of Companion until it is set up again. <strong>Back up first</strong> if you may need the old contents (for example with <code>esptool read_flash</code>; a backup contains the old Wi-Fi password, so store it safely).</p>`
  } else {
    phrase = 'REPLACE PAIRING'
    title = 'This light is already paired'
    okText = 'Replace pairing and continue'
    body = `<p>The light (MAC ${req.mac}) is already paired with a Companion group, using slot ${req.slot}. Continuing <strong>replaces its pairing, saved Wi-Fi networks and light settings</strong> with the ones you entered. If this light is in use at a venue it will stop following the old Companion.</p><p>If you only wanted to update the firmware, cancel and choose <em>Update firmware, keep settings</em>.</p>`
  }
  $('confirm-title').textContent = title
  $('confirm-body').innerHTML = body
  $('confirm-label').textContent = `To continue, type ${phrase} exactly:`
  const input = $('confirm-input'), ok = $('confirm-ok')
  input.value = ''
  ok.textContent = okText
  ok.disabled = true
  return new Promise((resolve) => {
    const finish = (value) => { cleanup(); dlg.close(); resolve(value) }
    const onInput = () => { ok.disabled = input.value !== phrase }
    const onOk = () => { if (input.value === phrase) finish(true) }
    const onCancel = (e) => { e?.preventDefault?.(); finish(false) }
    const cleanup = () => { input.removeEventListener('input', onInput); ok.removeEventListener('click', onOk); $('confirm-cancel').removeEventListener('click', onCancel); dlg.removeEventListener('cancel', onCancel) }
    input.addEventListener('input', onInput); ok.addEventListener('click', onOk); $('confirm-cancel').addEventListener('click', onCancel); dlg.addEventListener('cancel', onCancel)
    dlg.showModal()
    input.focus()
  })
}

// ------------------------------------------------------------------ result
function badge(el, kind, text) { el.className = `badge ${kind}`; el.textContent = text }
const receivesTally = (live) => Boolean(live?.joined && live.heard && live.fresh)
const setupHeadline = (live) => receivesTally(live) ? 'Tally data received — verify the camera in Companion' : 'Saved on the board — fresh tally data not confirmed yet'
function liveText(live) {
  if (!live) return 'Not checked.'
  const parts = [`Wi-Fi: ${live.joined ? 'joined' : 'not joined yet'}`, `Companion: ${live.heard ? 'the light has received data from Companion' : 'not heard yet'}`]
  if (live.heard) parts.push(`tally data ${live.fresh ? 'is arriving' : 'not fresh at this moment'}`)
  return `${parts.join(' · ')}.`
}
function renderResult(result) {
  state.lastResult = result
  const el = $('result')
  el.hidden = false
  const next = $('next')
  next.textContent = ''
  const add = (tag, text, parent = next) => { const e = document.createElement(tag); e.textContent = redact(text); parent.append(e); return e }
  $('recheck').hidden = true
  $('another').hidden = true
  if (result.outcome !== 'done') {
    const aborted = result.outcome === 'aborted', declined = result.outcome === 'declined'
    $('headline').textContent = aborted ? 'Cancelled' : declined ? 'Stopped, as you decided' : 'Not finished'
    badge($('local-badge'), declined ? 'warn' : 'bad', declined ? 'Unchanged' : 'Incomplete')
    badge($('live-badge'), 'warn', 'Not checked')
    const w = result.writes || {}
    $('local-text').textContent = redact((result.error?.message || '') + (aborted ? ' ' + (w.app ? 'The firmware was already written; settings may be incomplete: set the light up again.' : 'If flashing had started, the board may not start until you flash it again.') : '') + (w.app && !aborted && !declined ? ' The firmware was written; the settings were not completed.' : ''))
    $('live-text').textContent = 'Not checked.'
    add('p', 'Try again with the button above. Nothing was sent to any server.')
    $('retry').hidden = false
    return
  }
  const setup = result.mode === 'setup'
  const confirmed = receivesTally(result.live)
  $('headline').textContent = setup ? setupHeadline(result.live) : 'Firmware updated, settings kept'
  badge($('local-badge'), 'ok', 'Verified')
  $('local-text').textContent = setup
    ? `Firmware ${result.firmware.version} written and verified (SHA-256 of the download, MD5 by the board). Wi-Fi, key, slot ${result.local.slot} and Companion address were read back from the light after a restart. MAC ${result.mac}.`
    : `Firmware ${result.firmware.version} written and verified. The settings area was not written${result.local.settingsKept ? ': paired, slot and networks are unchanged' : ''}. MAC ${result.mac}.`
  badge($('live-badge'), confirmed ? 'ok' : 'warn', confirmed ? 'Tally received' : 'Not yet')
  $('live-text').textContent = liveText(result.live)
  $('recheck').hidden = false
  if (setup) {
    $('another').hidden = Number(state.lastSlot) >= 64
    add('p', 'What happens next', next).style.fontWeight = '700'
    const ul = add('ul', '')
    add('li', `In Companion, the light registers itself the first time it reports in: look for MAC ${result.mac} in the ESP Tally lights, using slot ${result.local.slot}. A light that Companion already knows keeps the slot Companion has for it.`, ul)
    add('li', `Companion still needs a trigger per camera: map the switcher input of camera ${result.local.slot} to slot ${result.local.slot} (action “Tally: set slot state”).`, ul)
    if (!confirmed) {
      add('li', 'Not confirmed yet is normal if the light is not on the venue Wi-Fi right now. Power it there and look for it in Companion. If it never appears: check the Wi-Fi name and password, that UDP port 7771 on the Companion computer is reachable from the light (firewall, routing, VPN), and that the group key and address are the ones of this Companion.', ul)
    }
    add('li', 'Do not treat the light as ready for a show until Companion shows it online and you have seen it follow a test cut.', ul)
  } else {
    add('p', 'Open Companion and check that the light is online in the ESP Tally lights, then test it off air.')
  }
}

// ------------------------------------------------------------------ running
async function run(port) {
  state.running = true
  $('bundle').disabled = true
  state.abort = new AbortController()
  state.port = port
  const form = state.mode === 'setup' ? readForm() : null
  state.secrets = form ? [form.ssid, form.password, form.code, form.controller, form.groupKey, form.groupKey.trim()].filter(Boolean) : []
  resetRun()
  $('log').textContent = ''
  $('start').disabled = true
  $('abort').hidden = false
  $('retry').hidden = true
  for (const el of document.querySelectorAll('#s-task input, #s-board input')) el.disabled = true
  state.lastSlot = form?.slot
  const settings = state.mode === 'setup' ? { ...state.form.value, key: state.form.value.key.slice() } : undefined
  log(`Starting ${state.mode === 'setup' ? 'setup' : 'firmware update'} for board ${state.board}`)
  let result
  try {
    result = await runFlow({
      mode: state.mode, board: state.board, port, settings, fast: !$('slow').checked, eraseSettings: state.mode === 'setup' && $('erase-settings').checked,
      pinnedManifestSha256: bundle.pinned, fetch: bundle.fetch, signal: state.abort.signal,
      ui: { step: stepUi, log, notice: setNotice, confirm: confirmDialog },
    })
  } catch (e) {
    result = { outcome: 'failed', mode: state.mode, writes: {}, error: { code: 'unexpected', message: `Unexpected error: ${e?.message || e}` } }
  }
  state.running = false
  $('bundle').disabled = false
  state.abort = null
  $('abort').hidden = true
  for (const el of document.querySelectorAll('#s-task input, #s-board input')) el.disabled = false
  log(`Finished: ${result.outcome}${result.error ? ` (${result.error.code})` : ''}`)
  renderResult(result)
  await revalidate()
}
async function onStart() {
  if (state.running || !bundle || bundleLoading) return
  $('bundle').disabled = true
  if (state.mode === 'setup' && !state.form.ok) { $('bundle').disabled = false; showErrors(true); return }
  let port = state.port
  if (!port) {
    try { port = await navigator.serial.requestPort() } catch (e) { setNotice(e?.name === 'NotFoundError' ? 'No port was chosen.' : `Could not open the port chooser: ${e?.message || e}`); $('bundle').disabled = false; return }
  }
  await run(port)
}
async function onRetry() { if (bundle && !bundleLoading && !state.running && state.port) await run(state.port) }
async function onRecheck() {
  if (!state.port || state.running) return
  $('recheck').disabled = true
  const r = await checkLive(state.port)
  $('recheck').disabled = false
  if (!r.ok) { $('live-text').textContent = r.error; return }
  const live = { joined: r.info.joined, heard: r.info.heard, fresh: r.info.fresh }
  const confirmed = receivesTally(live)
  badge($('live-badge'), confirmed ? 'ok' : 'warn', confirmed ? 'Tally received' : 'Not yet')
  $('live-text').textContent = liveText(live)
  if (state.lastResult?.mode === 'setup') $('headline').textContent = setupHeadline(live)
}
function clearAll() {
  state.form.value?.key?.fill(0)
  for (const f of FIELDS) $(f).value = ''
  $('slot').value = '1'
  for (const id of ['open', 'hidden', 'splash']) $(id).checked = false
  $('code-wrap').hidden = true
  state.secrets = []
  state.touched.clear()
  revalidate()
}

// ------------------------------------------------------------------ boot
async function init() {
  const problem = compatibility()
  if (problem) { $('unsupported').hidden = false; $('unsupported-title').textContent = problem.title; $('unsupported-text').textContent = problem.text }
  for (const el of document.querySelectorAll('input[name=task], input[name=board]')) el.addEventListener('change', applyMode)
  for (const el of document.querySelectorAll('[data-field]')) {
    el.addEventListener('input', revalidate)
    el.addEventListener('blur', () => { state.touched.add(el.dataset.field); showErrors() })
  }
  $('open').addEventListener('change', () => { $('password').disabled = $('open').checked; if ($('open').checked) $('password').value = ''; revalidate() })
  $('splash').addEventListener('change', () => { $('code-wrap').hidden = !$('splash').checked; if (!$('splash').checked) $('code').value = ''; revalidate() })
  $('show-password').addEventListener('change', () => { $('password').type = $('show-password').checked ? 'text' : 'password' })
  $('start').addEventListener('click', onStart)
  $('abort').addEventListener('click', () => state.abort?.abort())
  $('retry').addEventListener('click', onRetry)
  $('recheck').addEventListener('click', onRecheck)
  $('another').addEventListener('click', () => { const n = Math.min(64, Number($('slot').value) + 1); $('slot').value = String(n); resetRun(); revalidate() })
  $('clear').addEventListener('click', clearAll)
  addEventListener('pagehide', () => { for (const f of FIELDS) $(f).value = '' })
  addEventListener('pageshow', (e) => { if (e.persisted) clearAll() })
  applyMode()
  $('bundle').addEventListener('change', async (event) => {
    if (state.running || bundleLoading || problem) return
    bundleLoading = true
    bundle = undefined
    state.port = null
    $('retry').hidden = $('recheck').hidden = $('result').hidden = true
    $('bundle').disabled = true
    $('bundleStatus').textContent = 'Verifying the selected bundle…'
    updateStart()
    try {
      bundle = await loadLocalBundle(event.target.files)
      $('fw-version').textContent = bundle.manifest.firmwareVersion
      $('build-id').textContent = 'verified local bundle'
      $('bundleStatus').textContent = 'Bundle verified. Choose a board and connect it over USB.'
    } catch (e) {
      $('fw-version').textContent = '—'
      $('build-id').textContent = 'not loaded'
      $('bundleStatus').textContent = e?.message || 'Bundle verification failed.'
    } finally {
      $('bundle').value = ''
      $('bundle').disabled = false
      bundleLoading = false
      updateStart()
    }
  })
  updateStart()
}
init()
