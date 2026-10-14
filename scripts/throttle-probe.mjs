// Drives the Throttling views in a real window and takes docs/screenshots/throttle-*.png.
//
//  - Starts ONE safe-mode dev app (electron-vite dev, GCC_SAFE_MODE=1, GCC_THROTTLE_FIXTURE=1)
//    against a throwaway data folder. The sensor readings are MADE UP by the fixture
//    (src/main/overlay/throttle-fixture.ts): no hardware is read for the live card and nothing is
//    ever written to a GPU, CPU or power setting. sessions.json is made up here too.
//  - Clicks inside the page over the DevTools protocol only. No OS-level input. Does not build.
//  - Ends only the process it started, by its exact PID, after scripts/lib/probe-stop.mjs
//    re-reads that PID's live path and command line.
//
// Run: node scripts/throttle-probe.mjs [--out <dir>] [--port 9371]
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-throttle-probe-'))
const dataDir = path.join(work, 'data')
fs.mkdirSync(dataDir)
fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))

const th = (over) => ({
  v: 1,
  playSec: 2400,
  throttledSec: 0,
  share: 0,
  bySec: { thermal: 0, powerLimit: 0, powerMode: 0, unknown: 0, driverManaged: 0, powerSaving: 0 },
  unreadSec: 0,
  dominant: null,
  worst: null,
  timeline: 'n'.repeat(60),
  gpuVendor: 'nvidia',
  evidence: { gpuTempMax: 70, clockRatioMin: null, powerDrawMaxW: 104, powerLimitW: 115, cpuFreqPctMin: null, onBatterySec: 0, powerScheme: 'Balanced', reasonsSeen: [] },
  missing: [],
  ...over
})
const summary = (throttle) => ({ frames: 52000, avgFps: 86, low1Fps: 61, low01Fps: 48, spikes: 3, maxFrametimeMs: 44.2, avgCpuLoad: 38, avgGpuLoad: 96, bottleneck: null, throttle })
const base = (id, gameName, startedAt, minutes, sum) => ({
  id,
  gameId: 'roblox',
  gameName,
  exe: 'RobloxPlayerBeta.exe',
  startedAt,
  endedAt: new Date(Date.parse(startedAt) + minutes * 60000).toISOString(),
  durationMs: minutes * 60000,
  applied: { bypass: null, boost: false, gamma: null, crosshair: false, overlay: true },
  restore: 'clean',
  endReason: 'game-exited',
  problems: [],
  notes: [],
  clockWarning: false,
  summary: sum
})
const now = Date.now()
const ago = (h) => new Date(now - h * 3600_000).toISOString()
const hot = th({
  playSec: 2400,
  throttledSec: 780,
  share: 0.33,
  bySec: { thermal: 600, powerLimit: 180, powerMode: 0, unknown: 0, driverManaged: 0, powerSaving: 60 },
  dominant: 'thermal',
  worst: { atSec: 1260, durSec: 420, kind: 'thermal', scope: 'gpu', text: 'GPU at 84 C, clocks 1695 of 2520 MHz, load 99%, reason: software thermal slowdown, power 92 of 115 W, 1 C below its thermal limit, fan 100%.' },
  timeline: 'nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnttttttttttppppnnnsssssss'.slice(0, 60).padEnd(60, 'n'),
  evidence: { gpuTempMax: 84, clockRatioMin: 0.67, powerDrawMaxW: 115, powerLimitW: 115, cpuFreqPctMin: null, onBatterySec: 0, powerScheme: 'Balanced', reasonsSeen: ['sw_power_cap', 'sw_thermal_slowdown'] },
  missing: ['cpu-counters']
})
const battery = th({
  playSec: 1500,
  throttledSec: 1100,
  share: 0.73,
  bySec: { thermal: 0, powerLimit: 0, powerMode: 1100, unknown: 0, driverManaged: 0, powerSaving: 0 },
  dominant: 'power-mode',
  worst: { atSec: 100, durSec: 1100, kind: 'power-mode', scope: 'cpu', text: 'CPU: CPU load 88%, running at 58% of its maximum frequency, on battery, power plan Power saver.' },
  timeline: '-nbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'.slice(0, 60),
  gpuVendor: 'other',
  evidence: { gpuTempMax: null, clockRatioMin: null, powerDrawMaxW: null, powerLimitW: null, cpuFreqPctMin: 58, onBatterySec: 1500, powerScheme: 'Power saver', reasonsSeen: [] },
  missing: ['gpu-nvidia-only', 'gpu-clocks']
})
const fine = th({ playSec: 1800, bySec: { thermal: 0, powerLimit: 0, powerMode: 0, unknown: 0, driverManaged: 0, powerSaving: 240 }, evidence: { gpuTempMax: 68, clockRatioMin: null, powerDrawMaxW: 98, powerLimitW: 115, cpuFreqPctMin: 100, onBatterySec: 0, powerScheme: 'Balanced', reasonsSeen: [] } })
const sessions = [
  base('t-hot', 'Roblox', ago(1), 41, summary(hot)),
  base('t-battery', 'Roblox', ago(6), 27, summary(battery)),
  base('t-fine', 'Roblox', ago(20), 31, summary(fine)),
  base('t-old', 'Roblox', ago(30), 20, { ...summary(null), throttle: undefined })
]
// the file is oldest first; the page lists newest first
fs.writeFileSync(path.join(dataDir, 'sessions.json'), JSON.stringify({ version: 4, sessions: [...sessions].reverse(), active: [] }, null, 2))

let log = ''
let pid = null
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let exit = 0
try {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_THROTTLE_FIXTURE: '1' }
  delete env.ELECTRON_RENDERER_URL
  const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  pid = child.pid
  console.log(`started dev app, PID ${pid}, data folder ${dataDir}`)
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  let up = false
  for (let i = 0; i < 120 && !up; i++) {
    try {
      up = (await fetch(`http://127.0.0.1:${port}/json/version`)).ok
    } catch {
      await sleep(500)
    }
  }
  if (!up) throw new Error(`debugging port ${port} did not open.\n${log.slice(-1500)}`)
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const ctx = browser.contexts()[0]
  const isMain = (p) => !/overlay|crosshair|sounds/.test(p.url())
  let page = ctx.pages().find(isMain)
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = ctx.pages().find(isMain)
  }
  if (!page) throw new Error('no app window')
  await page.setViewportSize({ width: 1280, height: 1100 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const go = async (label) => {
    await page.locator('nav .nav-item', { hasText: label }).first().click()
    await sleep(500)
  }
  const shot = async (name, locator) => {
    await sleep(300)
    const file = path.join(outDir, `throttle-${name}.png`)
    if (locator) await locator.screenshot({ path: file })
    else await page.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }

  // Live card on the Overlay page. The fixture cycle is 100 s: 0-30 fine, 30-60 hot, 60-80 power cap, 80-100 idle.
  await go('Overlay')
  await page.getByRole('button', { name: 'Show overlay' }).click()
  const card = page.locator('.card', { has: page.locator('h2, h3', { hasText: /^Throttling$/ }) }).first()
  await card.waitFor({ timeout: 20000 })
  const seen = new Set()
  const want = { fine: /Not throttled/, thermal: /thermal throttling/i, power: /power limit|power cap/i, idle: /low to save power/ }
  const got = {}
  for (let i = 0; i < 130 && Object.keys(got).length < 4; i++) {
    const t = await card.innerText()
    for (const [k, re] of Object.entries(want)) {
      if (!got[k] && re.test(t)) {
        got[k] = true
        if (k === 'thermal') await shot('live-thermal', card)
        if (k === 'power') await shot('live-power-cap', card)
        if (k === 'idle') await shot('live-idle', card)
        seen.add(k)
      }
    }
    await sleep(1000)
  }
  check(got.thermal, 'the live card said thermal throttling during the hot stretch')
  check(got.power, 'the live card said power limit during the capped stretch')
  check(got.idle, 'the live card said low clocks at light load are power saving')
  const live = await card.innerText()
  check(/GPU at \d+ C|clocks \d+ of 2520 MHz|load \d+%/.test(live), 'the live card quotes the numbers')
  await page.getByRole('button', { name: 'Hide overlay' }).click()

  // Sessions detail.
  await go('Sessions')
  await page.waitForSelector('.sessions-row-head', { timeout: 15000 })
  const heads = page.locator('.sessions-row-head')
  check((await heads.count()) === 4, 'four sessions listed')
  const open = async (i) => {
    await heads.nth(i).click()
    await sleep(300)
  }
  await open(0)
  let sec = page.locator('section[aria-label="Throttling"]').first()
  let txt = await sec.innerText()
  check(/held back 33% of the session, mostly by heat/.test(txt), 'the hot session says 33% held back, mostly heat: ' + txt.replace(/\s+/g, ' ').slice(0, 400) + ' ERRORS: ' + errors.join(' / '))
  check(/Worst stretch/.test(txt) && /21:00 for 7:00/.test(txt), 'it names the worst stretch with time and length')
  await sec.locator('summary').first().click() // the advice is in a details element
  await sleep(200)
  txt = await sec.innerText()
  check(/clean dust|Clean dust/.test(txt) && /fan curve/.test(txt), 'it gives the honest cooling advice')
  await shot('sessions-thermal', sec)
  await open(0)
  await open(1)
  sec = page.locator('section[aria-label="Throttling"]').first()
  txt = await sec.innerText()
  check(/battery or the Windows power mode/.test(txt) && /NVIDIA-only/.test(txt), 'the battery session names the power mode and the NVIDIA-only limit')
  await shot('sessions-battery', sec)
  await open(1)
  await open(2)
  sec = page.locator('section[aria-label="Throttling"]').first()
  check(/No throttling was seen/.test(await sec.innerText()), 'a fine session says no throttling was seen')
  await shot('sessions-fine', sec)
  await open(2)
  await open(3)
  sec = page.locator('section[aria-label="Throttling"]').first()
  check(/recorded before the throttle view existed/.test(await sec.innerText()), 'an old session says why it has no summary')
  await open(3)

  // Game boost page coach card line.
  await go('Game boost')
  const boostCard = page.locator('section[aria-label="Why is my game limited?"]').first()
  await boostCard.waitFor({ timeout: 10000 }).catch(() => undefined)
  const body = await page.locator('.th-line').first().innerText().catch(() => '')
  check(/Throttling:/.test(body), `the Game boost coach card has the throttling line ("${body.replace(/\s+/g, ' ')}")`)
  await shot('boost-line', page.locator('.card', { has: page.locator('.th-line') }).first())
  check(errors.length === 0, `no page errors (${errors.join('; ') || 'none'})`)
  await browser.close().catch(() => undefined)
} catch (err) {
  console.error('FAILED:', err instanceof Error ? err.message : err)
  exit = 1
} finally {
  if (pid !== null) {
    const r = stopDevApp({ pid, port, cli, dataDir, root })
    console.log('stopped PIDs', JSON.stringify(r))
  }
  fs.rmSync(work, { recursive: true, force: true })
}
process.exit(exit)
