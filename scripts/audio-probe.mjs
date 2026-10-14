/* global document -- used inside page.waitForFunction, which runs in the page */
// Drives the Audio page (microphone + soundboard in one place) in a safe-mode dev run and takes
// docs/screenshots/audio-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a throwaway
//    data folder, so no hotkey, gamma, boost or helper change reaches the system and the real
//    %APPDATA% data is untouched.
//  - The microphone engine is the FAKE engine (tests/fixtures/fake-mic-engine.mjs): no audio device
//    is opened, and micboost.exe / its settings.json are never touched.
//  - NO SOUND IS PLAYED. The probe never presses a pad or a Test button of the soundboard, so no
//    output device is opened for playback. (Opening the Routing tab lists the output devices, which
//    is a read of their names.) How ducking behaves against the engine is covered by
//    tests/audio-hub.test.ts with the fake engine over real pipes.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\.
//  - Ends what it started one PID at a time, after each PID's live command line proves it is this
//    run's (see scripts/lib/probe-stop.mjs); no tree kill, nothing by name.
//
// Run: node scripts/audio-probe.mjs [--out <dir>] [--port 9371]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { stopDevApp } from './lib/probe-stop.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const argValue = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const outDir = argValue('--out') ?? path.join(root, 'docs', 'screenshots')
const port = Number(argValue('--port') ?? 9371)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-audio-probe-'))
const media = path.join(dataDir, 'fixture-sounds')
fs.mkdirSync(media)

// Three tiny files of digital silence: they are listed and decoded for a waveform, never played.
function wav(file, seconds) {
  const rate = 22050
  const n = Math.round(seconds * rate)
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + n * 2, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(n * 2, 40)
  fs.writeFileSync(file, buf)
}
wav(path.join(media, 'one.wav'), 1)
wav(path.join(media, 'two.wav'), 1)
wav(path.join(media, 'three.wav'), 1)
const importFolder = path.join(dataDir, 'folder-to-import')
fs.mkdirSync(importFolder)
wav(path.join(importFolder, 'from-folder-a.wav'), 1)
wav(path.join(importFolder, 'from-folder-b.wav'), 1)

const sound = (id, name, file, over = {}) => ({
  id,
  name,
  categoryId: null,
  file: { path: path.join(media, file), copied: false },
  volume: 1,
  hotkey: null,
  loop: false,
  trimStartMs: null,
  trimEndMs: null,
  durationMs: null,
  color: 'violet',
  route: 'both',
  favourite: false,
  ...over
})
const soundsJson = {
  version: 1,
  categories: [
    { id: 'c-memes', name: 'Memes', nextHotkey: null, randomHotkey: null, color: 'amber' },
    { id: 'c-game', name: 'Game', nextHotkey: null, randomHotkey: null, color: 'cyan' }
  ],
  sounds: [
    sound('s-one', 'One', 'one.wav', { color: 'cyan', categoryId: 'c-memes', hotkey: 'CommandOrControl+Shift+1' }),
    sound('s-two', 'Two', 'two.wav', { color: 'green', categoryId: 'c-memes', favourite: true }),
    sound('s-three', 'Three', 'three.wav', { color: 'amber', categoryId: 'c-game', route: 'headphones' })
  ],
  settings: {
    masterVolume: 0.8,
    // The cable output is OFF for the probe: nothing may reach a virtual microphone.
    cable: { enabled: false, deviceId: null, deviceLabel: null, volume: 1 },
    headphones: { enabled: true, deviceId: null, deviceLabel: null, volume: 0.6 },
    overlap: 'stop-previous',
    hotkeysEnabled: true,
    hotkeysAlways: true,
    stopAllHotkey: null,
    duckVoice: false,
    duckAmountDb: 12,
    duckAttackMs: 80,
    duckReleaseMs: 500,
    copyIntoDataFolder: false
  }
}
fs.writeFileSync(path.join(dataDir, 'sounds.json'), JSON.stringify(soundsJson, null, 2))
const demo = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(demo, null, 2))
const gameId = demo.games[0].id
const gameName = demo.games[0].name

const fakeEngine = path.join(root, 'tests', 'fixtures', 'fake-mic-engine.mjs')
const micSettings = {
  auto_level: true, target: -14, drive: 3, clarity: 7, denoise: 0.7, gain: 10, threshold: -24, ratio: 3, makeup: 6, gate: true,
  gate_threshold: -52, gate_range: 60, highpass: 80, release: 80, ceiling: -1, max_boost: 45, level_speed: 1200, call_safe: false,
  preset: 'Clear', input_name: null, output_name: null, monitor_name: null
}
fs.writeFileSync(
  path.join(dataDir, 'mic.json'),
  JSON.stringify({ version: 1, app: { startProcessing: false, startMinimised: false, enginePath: fakeEngine, importPath: null }, settings: micSettings, extra: {} }, null, 2)
)

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_SOUNDS_IMPORT_FOLDER: importFolder }
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
const pid = child.pid
console.log('started dev app, PID', pid, 'data folder', dataDir)
let log = ''
child.stdout.on('data', (d) => (log += d))
child.stderr.on('data', (d) => (log += d))
let exited = null
child.on('exit', (code, signal) => {
  exited = `exit code ${code} signal ${signal}`
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const check = (cond, what) => {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'))

let browser
let failed = false
try {
  let ws = null
  for (let i = 0; i < 120 && ws === null; i++) {
    if (exited) throw new Error(`the dev process ended before the app was ready (${exited}).\n${log.slice(-3000)}`)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) ws = (await res.json()).webSocketDebuggerUrl
    } catch {
      // not listening yet
    }
    if (ws === null) await sleep(500)
  }
  if (ws === null) throw new Error(`the app did not open the debugging port ${port} in time.\n${log.slice(-2000)}`)
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  const mainPage = () => context.pages().find((p) => !/overlay|sounds-engine|crosshair/.test(p.url()))
  let page = mainPage()
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = mainPage()
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 1500 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  const shot = async (name, locator) => {
    await sleep(500)
    const file = path.join(outDir, `audio-${name}.png`)
    if (locator) await locator.screenshot({ path: file })
    else await page.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }
  const toastText = async () => (await page.locator('.toast').allInnerTexts()).join(' | ')
  const tab = (name) => page.getByRole('button', { name, exact: true })

  // 1. one nav item, one page ----------------------------------------------------------------
  const navLabels = await page.locator('nav .nav-item span:not(.nav-dot):not(.sr-only)').allInnerTexts()
  console.log('sidebar:', navLabels.join(', '))
  check(navLabels.includes('Audio') && !navLabels.includes('Microphone') && !navLabels.includes('Sounds'), 'the sidebar has one Audio item and no separate Microphone or Sounds item')
  await page.locator('nav .nav-item', { hasText: 'Audio' }).first().click()
  await page.getByRole('heading', { name: 'Audio', level: 1 }).waitFor({ timeout: 15000 })
  await page.getByRole('region', { name: 'Audio status' }).waitFor()
  check(await page.getByText('How this works', { exact: true }).first().isVisible(), 'the first-visit explanation is shown')
  check(await page.getByText('CABLE Output (VB-Audio Virtual Cable)').first().isVisible(), 'it names the device to pick as the microphone')
  const tabNames = await page.locator('.audio-tabs button').allInnerTexts()
  check(['Microphone', 'Soundboard', 'Routing and devices', 'Hotkeys'].every((t, i) => tabNames[i] === t), `four tabs in order (${tabNames.join(', ')})`)
  // The engine is idle until the page opens it: device lists appear on the Microphone tab.
  await page.waitForFunction(() => [...document.querySelectorAll('select option')].some((o) => (o.textContent ?? '').includes('Fake USB Mic')), null, { timeout: 30000 })
  await shot('microphone-idle')

  // 2. the strip: Start, live meter, Stop all sounds on every tab -----------------------------
  await page.getByRole('region', { name: 'Audio status' }).getByRole('button', { name: 'Start', exact: true }).click()
  await page.getByText('Microphone on', { exact: true }).waitFor({ timeout: 15000 })
  await sleep(2000)
  const stripMeter = await page.getByRole('meter', { name: 'Microphone input level' }).getAttribute('aria-valuetext')
  console.log('strip meter:', stripMeter)
  check(stripMeter !== null && stripMeter !== 'silent', 'the strip meter moves while the microphone runs')
  for (const t of ['Soundboard', 'Routing and devices', 'Hotkeys', 'Microphone']) {
    await tab(t).click()
    check(await page.getByRole('region', { name: 'Audio status' }).getByRole('button', { name: 'Stop all sounds' }).isVisible(), `the strip (with Stop all sounds) is on the ${t} tab`)
  }

  // 3. Test my mic ---------------------------------------------------------------------------
  await page.getByRole('button', { name: 'Test my mic', exact: true }).click()
  await page.getByText(/^(Good|Too quiet|Noisy room|Too loud|Nothing heard)$/).first().waitFor({ timeout: 20000 })
  const verdict = await page.locator('section[aria-label="Test my mic"] .badge').first().innerText()
  console.log('verdict:', verdict)
  check(await page.getByText('Room noise').isVisible(), 'the test shows the level numbers it read')
  await shot('test-mic', page.locator('section[aria-label="Test my mic"]'))

  // 4. a preset per game -----------------------------------------------------------------------
  const gameSelect = page.getByLabel(gameName, { exact: true }).first()
  await gameSelect.selectOption('Loud')
  await sleep(700)
  check(readJson('mic.json').app.gamePresets[gameId] === 'Loud', `the preset for ${gameName} is saved in mic.json`)
  await shot('microphone-running')

  // 5. the soundboard: favourites, route, folder import ---------------------------------------
  await tab('Soundboard').click()
  await page.waitForSelector('.snd-grid', { timeout: 30000 })
  check(await page.getByRole('region', { name: 'Favourites' }).isVisible(), 'the favourites row is shown (Two is a favourite)')
  check((await page.locator('.snd-pad').count()) === 4, 'three sounds, and the favourite again in its row')
  check(await page.locator('.snd-pad', { hasText: 'Three' }).getByText('You only').isVisible(), 'a headphones-only sound says so on its pad')
  await page.getByRole('button', { name: 'Add to favourites: One' }).click()
  await sleep(600)
  check(readJson('sounds.json').sounds.find((s) => s.id === 's-one').favourite === true, 'a favourite is saved in sounds.json')
  await page.getByRole('button', { name: 'Add a folder' }).click()
  await page.getByText(/2 added/).first().waitFor({ timeout: 15000 })
  check(readJson('sounds.json').sounds.length === 5, 'a folder import added its two sound files (user files only, nothing downloaded)')
  // category colour and order, keyboard reachable
  await page.getByRole('button', { name: /^Game \(1\)/ }).click()
  await page.getByRole('button', { name: 'Move earlier' }).click()
  await sleep(500)
  check(readJson('sounds.json').categories[0].id === 'c-game', 'a category moved earlier (saved order)')
  await page.getByRole('radio', { name: 'Pink' }).click()
  await sleep(500)
  check(readJson('sounds.json').categories.find((c) => c.id === 'c-game').color === 'pink', 'a category colour is saved')
  await page.getByRole('button', { name: /^All sounds/ }).click()
  // editor: route and match volume
  await page.locator('.snd-pad', { hasText: 'Two' }).first().getByRole('button', { name: 'Edit Two' }).click()
  await page.getByRole('dialog').waitFor()
  await page.getByLabel('Plays to').selectOption('mic')
  await page.getByRole('button', { name: 'Save' }).click()
  await page.getByRole('dialog').waitFor({ state: 'detached', timeout: 10000 })
  check(readJson('sounds.json').sounds.find((s) => s.id === 's-two').route === 'mic', 'the route "microphone cable only" is saved')
  await shot('soundboard')

  // 6. routing and devices ---------------------------------------------------------------------
  await tab('Routing and devices').click()
  await page.getByText('Where your voice and your sounds go').waitFor()
  await page.getByText('Virtual cable found').waitFor({ timeout: 20000 })
  check(true, 'the cable is detected from the engine device list')
  await page.getByLabel('Lower my microphone while a sound plays').click().catch(async () => {
    await page.getByRole('switch', { name: 'Lower my microphone while a sound plays' }).click()
  })
  await sleep(700)
  check(readJson('sounds.json').settings.duckVoice === true, 'the duck setting is saved in sounds.json')
  check(readJson('mic.json').settings.target === -14, 'mic.json still holds the real loudness (nothing lowered is ever saved)')
  await shot('routing')

  // 7. hotkeys: a duplicate is refused with the reason -----------------------------------------
  await tab('Hotkeys').click()
  await page.getByText('Hotkey per sound').waitFor()
  await page.getByRole('button', { name: /Hotkey for Three/ }).click()
  await page.keyboard.press('Control+Shift+Digit1')
  await sleep(700)
  const toast = await toastText()
  console.log('toast:', toast)
  check(/already used|already/.test(toast), 'a key another sound already uses is refused with the reason')
  await shot('hotkeys')

  // 8. light theme -----------------------------------------------------------------------------
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await sleep(500)
  await page.locator('nav .nav-item', { hasText: 'Audio' }).first().click()
  await tab('Microphone').click()
  await sleep(1200)
  await shot('light')
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Dark', exact: true }).click()

  await page.locator('nav .nav-item', { hasText: 'Audio' }).first().click()
  await page.getByRole('region', { name: 'Audio status' }).getByRole('button', { name: 'Stop', exact: true }).click()
  await page.getByText('Microphone off', { exact: true }).waitFor({ timeout: 10000 })
  check(pageErrors.length === 0, `no uncaught page errors (${pageErrors.join(' | ')})`)
  console.log('PROBE PASSED')
} catch (err) {
  failed = true
  console.error('PROBE FAILED:', err instanceof Error ? err.message : err)
} finally {
  await browser?.close().catch(() => undefined)
  const r = stopDevApp({ pid, port, cli, dataDir, root })
  console.log('ended:', r.stopped.join(', ') || 'none', r.notKilled.length > 0 ? `NOT ended: ${r.notKilled.join(', ')}` : '')
  await sleep(1000)
  fs.rmSync(dataDir, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
