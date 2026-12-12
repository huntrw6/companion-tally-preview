// This file drives the public simulation only. No network, storage or serial APIs.
const $ = (id) => document.getElementById(id)
const selected = (group) => document.querySelector(`input[name="${group}"]:checked`).value
const stepText = {
  firmware: 'Example image selected; no download',
  connect: 'Example 4 MB ESP8266; no USB connection',
  check: 'Example settings area checked',
  flash: 'Example write and verification',
  start: 'Example board restart',
  settings: 'Example settings saved',
  verify: 'Example settings read back',
  live: 'Example tally received',
}
function reset() {
  $('s-settings').hidden = selected('task') !== 'setup'
  for (const section of document.querySelectorAll('[data-board]')) section.hidden = section.dataset.board !== selected('board')
  $('result').hidden = true
  for (const step of document.querySelectorAll('[data-step]')) step.querySelector('.detail').textContent = ''
}
for (const input of document.querySelectorAll('input[name="task"], input[name="board"]')) input.addEventListener('change', reset)
$('splash').addEventListener('change', () => { $('code-wrap').hidden = !$('splash').checked })
$('open').addEventListener('change', () => { $('password').placeholder = $('open').checked ? 'No password needed' : 'Demo only' })
$('clear').addEventListener('click', () => {
  $('slot').value = '1'
  $('open').checked = $('hidden').checked = $('splash').checked = false
  $('code-wrap').hidden = true
  $('password').placeholder = 'Demo only'
  reset()
})
$('start').addEventListener('click', () => {
  reset()
  const setup = selected('task') === 'setup'
  const slot = $('slot').value.trim()
  const validSlot = /^\d+$/.test(slot) && Number(slot) >= 1 && Number(slot) <= 64
  $('err-slot').textContent = setup && !validSlot ? 'Enter a camera slot from 1 to 64.' : ''
  if (setup && !validSlot) { $('slot').focus(); return }
  for (const step of document.querySelectorAll('[data-step]')) {
    step.querySelector('.detail').textContent = !setup && ['settings', 'verify'].includes(step.dataset.step) ? 'Skipped: keep existing settings' : stepText[step.dataset.step]
  }
  $('result').hidden = false
  $('headline').textContent = setup ? 'Simulated setup complete' : 'Simulated update complete'
  $('local-badge').textContent = 'Example'
  $('local-text').textContent = setup ? `Camera slot ${Number(slot)} configured in the example. No firmware or settings were written.` : 'Example firmware update with settings preserved. No board was connected.'
  $('live-badge').textContent = 'Demo'
  $('live-text').textContent = 'In a real setup, check that Companion sees the light online and verify it follows the correct camera before use.'
  $('result').scrollIntoView({block: 'nearest'})
})
reset()
