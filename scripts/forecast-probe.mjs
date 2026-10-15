/* global document */
// Drives the pre-game forecast (the "Before you play" row on a game card, the line under the Ready
// check, and Quick find) in a real window and takes docs/screenshots/forecast-*.png.
//
//  - Starts the app the way `pnpm dev` does with GCC_SAFE_MODE=1 and a throwaway data folder. Sessions,
//    a stored health read, a leftover journal entry and the live readings (GCC_FORECAST_FIXTURE) are
//    written by this script; no game is started and nothing on this PC is read.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Ends only the processes it started, through scripts/lib/probe-stop.mjs.
//
// Run: node scripts/forecast-probe.mjs [--out <dir>] [--port 9583]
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
const port = Number(argValue('--port') ?? 9583)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-forecast-probe-before-you-play-'))
const dataDir = path.join(work, 'data')
fs.mkdirSync(dataDir, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

const game = (id, name, exe, presetId) => ({
  id,
  name,
  exe,
  bypassProfileId: null,
  boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
  gammaPreset: 'off',
  overlay: false,
  ...(presetId ? { presetId } : {})
})
const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.games = [game('probe-shooter', 'Probe Shooter', 'gccforecastprobe1.exe', 'probe-preset'), game('probe-new', 'Probe New Game', 'gccforecastprobe2.exe')]
data.library = { ...(data.library ?? {}), confirmedDirs: { 'probe-preset': 'D:\\Games\\ProbeShooter' } }
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(data, null, 2))

const DAY = 86_400_000
const T0 = Date.now() - 12 * DAY
let n = 0
const throttle = (share) => ({
  v: 1,
  playSec: 900,
  throttledSec: Math.round(900 * share),
  share,
  bySec: { thermal: Math.round(900 * share), powerLimit: 0, powerMode: 0, unknown: 0, driverManaged: 0, powerSaving: 0 },
  unreadSec: 0,
  dominant: 'thermal',
  worst: null,
  timeline: 'tttttnnnnn',
  gpuVendor: null,
  evidence: { gpuTempMax: 88, clockRatioMin: 0.7, powerDrawMaxW: null, powerLimitW: null, cpuFreqPctMin: null, onBatterySec: 0, powerScheme: null, reasonsSeen: [] },
  missing: []
})
const incident = (at, id) => ({
  id,
  at: new Date(at).toISOString(),
  kind: 'frametime',
  value: 90,
  normal: 16,
  seconds: 2,
  verdict: 'probable',
  headline: 'A processor-heavy program was busy',
  details: [],
  causes: [],
  suspects: [{ name: 'chrome.exe', what: 'cpu', share: 35 }],
  suggestion: null,
  timeline: { startOffset: -10, frametimeMs: [], fps: [], pingMs: [], cpu: [], gpu: [], disk: [] }
})
function session(gameId, gameName, exe, day, hot) {
  const start = T0 + day * DAY
  const minutes = 50
  const s = {
    id: `s-forecast-${n++}`,
    gameId,
    gameName,
    exe,
    startedAt: new Date(start).toISOString(),
    endedAt: new Date(start + minutes * 60_000).toISOString(),
    durationMs: minutes * 60_000,
    applied: { bypass: null, boost: false, gamma: null, crosshair: false, overlay: false },
    restore: 'clean',
    endReason: 'game-exited',
    problems: [],
    notes: [],
    clockWarning: false,
    summary: { frames: 200000, avgFps: 100, low1Fps: 60, low01Fps: null, spikes: 8, maxFrametimeMs: 60, avgCpuLoad: 50, avgGpuLoad: 90, ...(hot ? { throttle: throttle(0.4) } : {}) },
    context: { gpuDriver: '32.0.15.6094', osBuild: '10.0.26100' }
  }
  if (hot) s.incidents = [incident(start + 600_000, `i-forecast-${n}`)]
  return s
}
const sessions = []
for (let d = 0; d < 6; d++) sessions.push(session('probe-shooter', 'Probe Shooter', 'gccforecastprobe1.exe', d, d >= 2))
sessions.push(session('probe-new', 'Probe New Game', 'gccforecastprobe2.exe', 3, false))
fs.writeFileSync(path.join(dataDir, 'sessions.json'), JSON.stringify({ version: 5, sessions, active: [], lag: { enabled: true, sensitivity: 'normal' } }, null, 2))

const item = (id, group, title, verdict, reading, meaning, todo) => ({ id, group, title, verdict, reading, meaning, todo, needsAdmin: false })
fs.writeFileSync(
  path.join(dataDir, 'health.json'),
  JSON.stringify({
    version: 1,
    lastRunAt: new Date().toISOString(),
    verdicts: {},
    latest: [item('space-D', 'space', 'Free space on D:', 'act', 'D: has 6 GB free of 500 GB (1%).', 'Games load, patch and write shader caches slowly on a nearly full drive.', 'Free up space on that drive.')],
    days: []
  })
)
fs.writeFileSync(
  path.join(dataDir, 'journal.json'),
  JSON.stringify({
    version: 1,
    entries: [
      {
        id: 'j-forecast-1',
        at: new Date(Date.now() - 2 * DAY).toISOString(),
        source: 'boost',
        what: 'Raised Probe Shooter priority to high',
        target: 'gccforecastprobe1.exe',
        before: 'normal',
        after: 'high',
        reversible: 'yes',
        persistent: false,
        gameName: 'Probe Shooter',
        status: 'failed',
        failedAt: 'restore',
        note: 'The app ended before it was put back.'
      }
    ],
    compacted: 0
  })
)
const fixtureFile = path.join(work, 'forecast-fixture.json')
fs.writeFileSync(
  fixtureFile,
  JSON.stringify({ runningPrograms: ['chrome.exe', 'explorer.exe'], memory: { freeBytes: 9 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 }, currentDriver: '32.0.15.6200', currentOsBuild: '10.0.26100' })
)

const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let devPid = null
let browser = null

try {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_HEALTH_NO_AUTO: '1', GCC_FORECAST_FIXTURE: fixtureFile }
  delete env.ELECTRON_RENDERER_URL
  const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  devPid = child.pid
  console.log('started dev app, PID', devPid, 'port', port, 'data folder', dataDir)
  let log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  let ready = false
  for (let i = 0; i < 120 && !ready; i++) {
    try {
      ready = (await fetch(`http://127.0.0.1:${port}/json/version`)).ok
    } catch {
      await sleep(500)
    }
  }
  if (!ready) throw new Error(`the app did not open the debugging port ${port} in time.\n${log.slice(-2000)}`)
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  const isMain = (p) => !/overlay|crosshair|sounds/.test(p.url())
  let page = context.pages().find(isMain)
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = context.pages().find(isMain)
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 2000 })
  await page.waitForSelector('.nav-item', { timeout: 90000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  const shot = async (name, locator) => {
    await sleep(400)
    const file = path.join(outDir, `forecast-${name}.png`)
    await (locator ?? page).screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }

  // 1. The Ready check on the Dashboard has one line per game.
  const ready1 = page.locator('[data-testid="ready-forecast-probe-shooter"]')
  await ready1.waitFor({ timeout: 30000 })
  await page.getByText(/to fix before playing/).first().waitFor({ timeout: 30000 })
  check(/fix before playing/.test(await ready1.innerText()), 'the Ready check carries the game headline')
  await shot('ready-dark', page.locator('section.ready-card'))

  // 2. The game card's "Before you play" row.
  await page.locator('nav .nav-item', { hasText: 'Games' }).first().click()
  const row = page.locator('[data-testid="forecast-probe-shooter"]')
  await row.waitFor({ timeout: 30000 })
  await row.locator('summary').click()
  const text = await row.innerText()
  check(/fix before playing/i.test(text), 'a Fix before playing group is shown')
  check(/watch/i.test(text), 'a Watch group is shown')
  check(/Changes from an earlier session were not put back/.test(text), 'leftover changes are listed')
  check(/Raised Probe Shooter priority to high/.test(text), 'the journal wording is reused')
  check(/Low free space on D:/.test(text), 'free space names the game drive')
  check(/6 GB free of 500 GB/.test(text), 'free space evidence is the health reading')
  check(/chrome\.exe is running and has slowed this game before/.test(text), 'the known culprit that is running now is named')
  check(/32\.0\.15\.6094/.test(text) && /32\.0\.15\.6200/.test(text), 'the driver change shows both versions')
  check(/held clocks back/.test(text), 'throttling history is shown')
  check(/not checked/i.test(text) && /Wi-Fi/.test(text), 'the unmeasured Wi-Fi is listed as not checked')
  check(!/\bfps\b.*predict|predicted/i.test(text), 'no performance prediction')
  const order = ['Fix before playing', 'Watch']
  check(text.toLowerCase().indexOf(order[0].toLowerCase()) < text.toLowerCase().indexOf(order[1].toLowerCase()), 'Fix comes before Watch')
  await row.scrollIntoViewIfNeeded()
  await shot('card-dark', row)

  // 3. A link opens the existing page and does nothing else.
  await row.locator('[data-testid="fc-link-probe-shooter-journal"]').click()
  await page.locator('h1', { hasText: 'Doctor' }).first().waitFor({ timeout: 15000 })
  check(true, 'the journal link opens the Doctor')
  await page.locator('nav .nav-item', { hasText: 'Games' }).first().click()

  // 4. The thin-history game says so, and lists only current-state items.
  const thin = page.locator('[data-testid="forecast-probe-new"]')
  await thin.waitFor({ timeout: 30000 })
  await thin.locator('summary').click()
  await thin.getByTestId('fc-thin').waitFor({ timeout: 15000 })
  const thinText = await thin.innerText()
  check(/Not enough history yet: 1 session of Probe New Game/.test(thinText), 'thin history is stated honestly')
  check(!/graphics driver changed|held back lately|has slowed this game before/i.test(thinText), 'no history-based risk is made up')
  await thin.scrollIntoViewIfNeeded()
  await shot('thin-dark', thin)

  // 5. Quick find shows the forecast in place.
  await page.keyboard.press('Control+k')
  const palette = page.locator('.palette')
  await palette.waitFor({ timeout: 10000 })
  await palette.getByRole('combobox').fill('before you play')
  await palette.getByRole('option', { name: /Before you play: Probe Shooter/ }).click()
  await palette.getByText(/to fix before playing/).first().waitFor({ timeout: 15000 })
  check(/fix before playing/i.test(await palette.innerText()), 'Quick find shows the forecast')
  await shot('quickfind-dark', palette)
  await page.keyboard.press('Escape')

  // 6. Light theme.
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  if (!(await row.evaluate((e) => e.open))) await row.locator('summary').click()
  await row.scrollIntoViewIfNeeded()
  await shot('card-light', row)
  await page.locator('nav .nav-item', { hasText: 'Dashboard' }).first().click()
  await page.locator('section.ready-card').waitFor({ timeout: 15000 })
  await shot('ready-light', page.locator('section.ready-card'))

  check(pageErrors.length === 0, `no page errors (${pageErrors.join('; ')})`)
  console.log('ALL CHECKS PASSED')
} catch (err) {
  console.error(String(err?.stack ?? err))
  process.exitCode = 1
} finally {
  if (browser) await browser.close().catch(() => undefined)
  if (devPid !== null) stopDevApp({ pid: devPid, port, cli, dataDir, root })
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  } catch (err) {
    console.log(`could not remove the throwaway folder ${work}: ${err.message}`)
  }
}
