// Drives the Audio page's App volumes tab in a real window and takes docs/screenshots/mixer-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a
//    throwaway data folder (a long unique name). Windows' audio is replaced by a JSON file
//    (GCC_MIXER_FAKE): NO real volume or mute on this PC is read-changed or changed in the first
//    runs. The last run uses Windows itself READ-ONLY (safe mode refuses every change) to prove the
//    real session list loads.
//  - The "game" is a stand-in: a copy of node.exe named gccmixprobe1.exe, started by this script and
//    ended by its exact PID after its live path is proved to be inside the throwaway folder.
//  - The microphone engine is the fake engine (tests/fixtures/fake-mic-engine.mjs).
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\. Ends the dev app with scripts/lib/probe-stop.mjs
//    (each PID's live command line proved ours; no tree kill, nothing by name).
//
// Run: node scripts/mixer-probe.mjs [--out <dir>] [--port 9571]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { endPidIfUnder, stopDevApp } from './lib/probe-stop.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const argValue = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const outDir = argValue('--out') ?? path.join(root, 'docs', 'screenshots')
const port = Number(argValue('--port') ?? 9571)
fs.mkdirSync(outDir, { recursive: true })
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-mixer-probe-unique-8f3a1c-'))
const dataDir = path.join(work, 'data')
const standInDir = path.join(work, 'standins')
fs.mkdirSync(dataDir)
fs.mkdirSync(standInDir)
const fakeFile = path.join(work, 'fake-audio.json')

const gameId = 'mix-probe-game'
const gameName = 'Mixer Probe Game'
const gameExe = 'gccmixprobe1.exe'
const demo = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
demo.games = [
  {
    id: gameId,
    name: gameName,
    exe: gameExe,
    bypassProfileId: null,
    boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
    gammaPreset: 'off',
    overlay: false
  }
]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(demo, null, 2))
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

const session = (exe, name, volume, muted, state, pid) => ({ id: `{probe}|${exe}|${pid}`, pid, exe, name, volume, muted, state, system: false })
const DISCORD_VOL = 0.7312345
const fake = {
  sessions: [
    session('discord.exe', 'Discord', DISCORD_VOL, false, 1, 1001),
    session('chrome.exe', 'Chrome', 0.5, false, 1, 1002),
    session('spotify.exe', 'Spotify', 0.9, false, 1, 1003),
    { id: '{probe}|systemsounds', pid: 0, exe: '', name: '', volume: 1, muted: false, state: 0, system: true }
  ]
}
const readFake = () => JSON.parse(fs.readFileSync(fakeFile, 'utf8'))
const writeFake = (f) => fs.writeFileSync(fakeFile, JSON.stringify(f, null, 2))
const vol = (exe) => readFake().sessions.find((s) => s.exe === exe)
writeFake(fake)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const check = (cond, what) => {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'))
async function until(what, fn, ms = 20000) {
  const t = Date.now()
  while (Date.now() - t < ms) {
    if (fn()) return
    await sleep(250)
  }
  throw new Error(`TIMED OUT waiting for: ${what}`)
}

const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let current = null
async function launch(extraEnv) {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_MIXER_POLL_MS: '1000', ...extraEnv }
  delete env.ELECTRON_RENDERER_URL
  if (!extraEnv.GCC_MIXER_FAKE) delete env.GCC_MIXER_FAKE
  const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  console.log('started dev app, PID', child.pid, 'data folder', dataDir)
  let log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  let ws = null
  for (let i = 0; i < 160 && ws === null; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) ws = (await res.json()).webSocketDebuggerUrl
    } catch {
      await sleep(500)
    }
  }
  if (ws === null) throw new Error(`the app did not open the debugging port ${port} in time.\n${log.slice(-2000)}`)
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  const find = () => context.pages().find((p) => !/overlay|sounds-engine|crosshair/.test(p.url()))
  let page = find()
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = find()
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 1100 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()) })
  await page.waitForSelector('nav .nav-item', { state: 'attached', timeout: 90000 }).catch(async (e) => { await page.screenshot({ path: path.join(work, 'fail.png') }).catch(() => undefined); fs.copyFileSync(path.join(work, 'fail.png'), path.join(os.tmpdir(), 'mixer-fail.png')); throw new Error(e.message + ' | ' + log.slice(-800) + ' | page: ' + pageErrors.join(' ; ') + ' | urls: ' + context.pages().map((p) => p.url()).join(' ')) })
  current = { pid: child.pid, browser, page, pageErrors }
  return current
}
function endApp() {
  if (!current) return
  const r = stopDevApp({ pid: current.pid, port, cli, dataDir, root })
  console.log('ended:', r.stopped.join(', ') || 'none', r.notKilled.length > 0 ? `NOT ended: ${r.notKilled.join(', ')}` : '')
  current = null
}
const standIns = new Set()
function startGame() {
  const file = path.join(standInDir, gameExe)
  if (!fs.existsSync(file)) fs.copyFileSync(process.execPath, file)
  const child = spawn(file, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore', windowsHide: true })
  standIns.add(child.pid)
  console.log('started stand-in game, PID', child.pid)
  return child.pid
}
function stopGame(pid) {
  const r = endPidIfUnder(pid, standInDir)
  console.log('stand-in', pid, r.ended ? 'ended' : `not ended: ${r.reason}`)
  standIns.delete(pid)
}
async function openMixer(page) {
  await page.locator('nav .nav-item', { hasText: 'Audio' }).first().click()
  await page.getByRole('heading', { name: 'Audio', level: 1 }).waitFor({ timeout: 15000 })
  await page.locator('.audio-tabs').getByRole('button', { name: 'App volumes', exact: true }).click()
  await page.getByText('Apps making sound').waitFor({ timeout: 20000 })
}
const shot = async (page, name) => {
  await sleep(500)
  const file = path.join(outDir, `mixer-${name}.png`)
  await page.screenshot({ path: file })
  console.log('saved', path.relative(root, file))
}

let failed = false
try {
  // ---- run 1: rule, apply, mid-game app, exact restore ------------------------------------------------
  let { page, pageErrors } = await launch({ GCC_MIXER_FAKE: fakeFile })
  await openMixer(page)
  const rows = await page.locator('.mixer-row').count()
  check(rows === 4, `the tab lists the three apps and the system sounds row (${rows} rows)`)
  check(await page.getByText('A Windows system process').count() + (await page.getByText('Windows system sounds').count()) > 0, 'the system sounds row is shown as protected')
  check((await page.getByRole('slider', { name: 'Volume of Windows system sounds' }).count()) === 0, 'the protected row has no slider')
  check((await page.getByRole('slider', { name: 'Volume of Discord' }).inputValue()) === '73', 'Discord shows 73%')
  await shot(page, 'dark')

  // make the rule through the page
  const add = page.getByLabel(`Add a program to the rule for ${gameName}`)
  for (const exe of ['discord.exe', 'chrome.exe', 'vlc.exe']) {
    await add.fill(exe)
    await page.getByRole('button', { name: 'Add program' }).click()
  }
  await page.getByLabel('Volume for discord.exe').selectOption('60')
  await page.getByLabel('Volume for vlc.exe').selectOption('30')
  await page.getByLabel('Mute for chrome.exe').selectOption('mute')
  // the "chrome" line has no volume: it was added with 50, so clear it to "leave as it is"
  await page.getByLabel('Volume for chrome.exe').selectOption('')
  await page.getByRole('button', { name: 'Save rule' }).click()
  await until('the rule is saved in mixer.json', () => fs.existsSync(path.join(dataDir, 'mixer.json')) && Object.keys(readJson('mixer.json').rules).length === 1)
  const rule = readJson('mixer.json').rules[gameId].entries
  check(rule.length === 3 && rule.find((e) => e.app === 'discord.exe').volume === 60 && rule.find((e) => e.app === 'chrome.exe').mute === true, 'mixer.json holds the rule')
  check(readJson('mixer.json').version === 1, 'mixer.json has its own version (1)')
  check(vol('discord.exe').volume === DISCORD_VOL, 'saving a rule changed no volume (nothing automatic)')
  await shot(page, 'rule')

  let game = startGame()
  await until('Discord goes to 60% and Chrome is muted', () => Math.abs(vol('discord.exe').volume - 0.6) < 1e-6 && vol('chrome.exe').muted === true)
  check(vol('spotify.exe').volume === 0.9 && vol('spotify.exe').muted === false, 'Spotify (not in the rule) was not touched')
  const held = readJson('mixer.json').held
  check(held.find((h) => h.exe === 'discord.exe').volume === DISCORD_VOL, 'the exact earlier Discord volume is written down while the game runs')
  // vlc was not running when the game started: it opens later
  const f1 = readFake()
  f1.sessions.push(session('vlc.exe', 'VLC', 0.85, false, 1, 1004))
  writeFake(f1)
  await until('VLC (opened after the game started) gets the rule', () => Math.abs(vol('vlc.exe').volume - 0.3) < 1e-6)
  await shot(page, 'game-running')
  // the history has a line
  const journal = () => readJson('journal.json').entries.filter((e) => e.source === 'mixer')
  await until('the journal has the mixer line', () => journal().length >= 1)
  check(journal()[0].status === 'applied' && /Discord 60%/.test(journal()[0].what), `History line written: ${journal()[0].what}`)

  stopGame(game)
  await until('everything is put back exactly', () => vol('discord.exe').volume === DISCORD_VOL && vol('chrome.exe').muted === false && vol('vlc.exe').volume === 0.85)
  check(readJson('mixer.json').held.length === 0, 'the record of earlier values is empty again')
  await until('the history line is settled', () => journal()[0].status === 'restored')
  check(true, 'the History line says restored')

  // ---- a slider by hand, then "Restore my volumes" ---------------------------------------------------------
  const spot = page.getByRole('slider', { name: 'Volume of Spotify' })
  await spot.focus()
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await until('Spotify moved by hand', () => vol('spotify.exe').volume < 0.9)
  await page.getByRole('button', { name: /^Restore my volumes/ }).click()
  await until('Restore my volumes puts Spotify back exactly', () => vol('spotify.exe').volume === 0.9 && vol('spotify.exe').muted === false)

  // ---- not supported: said plainly --------------------------------------------------------------------------
  const f2 = readFake()
  f2.unsupported = 'No playback device is active on this PC.'
  writeFake(f2)
  await page.getByText('Not available on this PC', { exact: true }).waitFor({ timeout: 15000 })
  check(await page.getByText('No playback device is active on this PC.').first().isVisible(), 'a PC that cannot do this says so, with the reason')
  const f3 = readFake()
  delete f3.unsupported
  writeFake(f3)
  await page.getByText('Not available on this PC', { exact: true }).waitFor({ state: 'detached', timeout: 15000 })

  // light theme screenshot
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await sleep(400)
  await openMixer(page)
  await shot(page, 'light')
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Dark', exact: true }).click()
  check(pageErrors.length === 0, `no uncaught page errors (${pageErrors.join(' | ')})`)

  // ---- run 2: a crash during a game, then the next start ---------------------------------------------------------
  game = startGame()
  await until('the rule applies again', () => Math.abs(vol('discord.exe').volume - 0.6) < 1e-6, 90000)
  await current.browser.close().catch(() => undefined)
  endApp() // ends the app without any exit path: a crash
  stopGame(game) // the game is gone too, so the next start does not see it
  check(Math.abs(vol('discord.exe').volume - 0.6) < 1e-6 && readJson('mixer.json').held.length > 0, 'after the crash the volumes are still changed, and the record is on disk')
  ;({ page, pageErrors } = await launch({ GCC_MIXER_FAKE: fakeFile }))
  await until('the next start puts them back exactly', () => vol('discord.exe').volume === DISCORD_VOL && vol('chrome.exe').muted === false && vol('vlc.exe').volume === 0.85, 60000)
  check(readJson('mixer.json').held.length === 0, 'recovery cleared the record')
  await current.browser.close().catch(() => undefined)
  endApp()

  // ---- run 3: Windows itself, READ-ONLY (safe mode refuses every change) -----------------------------------------------
  ;({ page, pageErrors } = await launch({}))
  await openMixer(page)
  await sleep(1500)
  const real = await page.locator('.mixer-row').count()
  console.log('real Windows sessions listed (names not recorded):', real)
  check((await page.getByText('Not available on this PC', { exact: true }).count()) === 0, 'the real Windows session list loads on this PC')
  check(await page.getByText('Safe mode', { exact: true }).first().isVisible(), 'safe mode says that nothing is changed')
  await current.browser.close().catch(() => undefined)
  endApp()
  console.log('PROBE PASSED')
} catch (err) {
  failed = true
  console.error('PROBE FAILED:', err instanceof Error ? err.message : err)
} finally {
  await current?.browser.close().catch(() => undefined)
  endApp()
  for (const pid of standIns) stopGame(pid)
  await sleep(1000)
  fs.rmSync(work, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
