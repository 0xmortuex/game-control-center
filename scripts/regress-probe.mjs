/* global document */
// Drives the "What changed?" card on the Sessions page in a real window and takes
// docs/screenshots/regress-*.png.
//
//  - Starts the app the way `pnpm dev` does with GCC_SAFE_MODE=1 and a throwaway data folder. The
//    sessions (a driver change that coincides with a drop, a Windows build change from a Black Box
//    line that coincides with nothing, and a second game with too few sessions) are written into
//    that folder by this script; no game is started.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Ends only the processes it started, through scripts/lib/probe-stop.mjs.
//
// Run: node scripts/regress-probe.mjs [--out <dir>] [--port 9577]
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
const port = Number(argValue('--port') ?? 9577)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-regress-probe-what-changed-'))
const dataDir = path.join(work, 'data')
fs.mkdirSync(path.join(dataDir, 'pcbb-safe'), { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

const game = (id, name, exe) => ({
  id,
  name,
  exe,
  bypassProfileId: null,
  boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
  gammaPreset: 'off',
  overlay: false
})
const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.games = [game('probe-shooter', 'Probe Shooter', 'gccregressprobe1.exe'), game('probe-racer', 'Probe Racer', 'gccregressprobe2.exe')]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(data, null, 2))

const DAY = 86_400_000
// Recent enough that the Black Box's 90-day retention keeps the fixture line.
const T0 = Math.floor((Date.now() - 40 * DAY) / DAY) * DAY + 18 * 3_600_000
let n = 0
function session(gameId, gameName, exe, day, fps, driver) {
  const start = T0 + day * DAY
  const minutes = 45 + (day % 4) * 10
  return {
    id: `s-regress-${n++}`,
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
    summary: { frames: 200000, avgFps: fps, low1Fps: Math.round(fps * 0.62), low01Fps: null, spikes: fps > 90 ? 6 + (day % 3) : 40 + (day % 5) * 3, maxFrametimeMs: 60, avgCpuLoad: 50, avgGpuLoad: 90 },
    context: { gpuDriver: driver, osBuild: '10.0.26100' }
  }
}
const sessions = []
const before = [101, 104, 99, 102, 100, 103, 98, 101, 105, 100, 102, 99]
const after = [79, 82, 77, 80, 78, 81]
before.forEach((f, i) => sessions.push(session('probe-shooter', 'Probe Shooter', 'gccregressprobe1.exe', i, f, '31.0.15.4601')))
after.forEach((f, i) => sessions.push(session('probe-shooter', 'Probe Shooter', 'gccregressprobe1.exe', 12 + i, f, '32.0.15.6094')))
;[60, 61].forEach((f, i) => sessions.push(session('probe-racer', 'Probe Racer', 'gccregressprobe2.exe', 20 + i, f, '32.0.15.6094')))
fs.writeFileSync(path.join(dataDir, 'sessions.json'), JSON.stringify({ version: 5, sessions, active: [], lag: { enabled: true, sensitivity: 'normal' } }, null, 2))

// A Black Box line: Windows build changed between day 5 and day 6 (nothing happened to the FPS).
const event = { v: 1, id: '01JPROBE0000000000000000AA', t: new Date(T0 + 5.5 * DAY).toISOString(), src: 'gcc', kind: 'system.update', data: { changes: [{ field: 'osBuild', from: '10.0.26100', to: '10.0.26200' }] } }
fs.writeFileSync(path.join(dataDir, 'pcbb-safe', `events-${event.t.slice(0, 10)}.ndjson`), `${JSON.stringify(event)}\n`)

const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let devPid = null
let browser = null

try {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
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
  await page.setViewportSize({ width: 1280, height: 1100 })
  await page.waitForSelector('.nav-item', { timeout: 90000 }).catch(async (e) => { console.log('PAGES:', context.pages().map((p) => p.url()), log.slice(-1500)); console.log('PAGE:', (await page.locator('body').innerText()).slice(0, 600)); throw e })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  const shot = async (name, locator) => {
    await sleep(400)
    const file = path.join(outDir, `regress-${name}.png`)
    await (locator ?? page).screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }

  await page.locator('nav .nav-item', { hasText: 'Sessions' }).first().click()
  const card = page.locator('section.card', { has: page.locator('h2', { hasText: 'What changed?' }) })
  await card.waitFor({ timeout: 30000 })
  await card.getByText(/coincides with/).first().waitFor({ timeout: 30000 })
  await card.scrollIntoViewIfNeeded()
  const text = await card.innerText()
  check(/Graphics driver went from 31\.0\.15\.4601 to 32\.0\.15\.6094/.test(text), 'the driver change is listed')
  check(/Windows build went from 10\.0\.26100 to 10\.0\.26200/.test(text), 'the Black Box Windows change is listed')
  check(/Looks worse after/.test(text), 'the driver change is read as worse')
  check(/No clear change/.test(text), 'the Windows change is read as no clear change')
  check(/coincides with/.test(text) && /not proof of cause/.test(text), 'the wording says coincides with, not proof of cause')
  check(!/caused|because of|culprit/i.test(text), 'no causal wording')
  check(/12 sessions before/.test(text) || /6 sessions before/.test(text), 'sample sizes are shown')
  await shot('dark', card)

  // The second game has too few sessions.
  await card.getByLabel('Game').selectOption('probe-racer')
  await card.getByText(/Not enough sessions yet/).first().waitFor({ timeout: 15000 })
  check(true, 'a game with too few sessions says "Not enough sessions yet"')
  await shot('not-enough', card)

  // Light theme.
  await card.getByLabel('Game').selectOption('probe-shooter')
  await card.getByText(/coincides with/).first().waitFor({ timeout: 15000 })
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  await shot('light', card)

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
