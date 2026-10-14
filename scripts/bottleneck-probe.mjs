// Drives the Bottleneck coach cards in a real window and takes docs/screenshots/bottleneck-*.png.
//
//  - Starts ONE safe-mode dev app (electron-vite dev, GCC_SAFE_MODE=1) against a throwaway data
//    folder. The sessions.json in it is made up here (synthetic verdicts); no game is started.
//  - Clicks inside the page over the DevTools protocol only. No OS-level input. Does not build.
//  - Ends only the process it started, by its exact PID, after scripts/lib/probe-stop.mjs
//    re-reads that PID's live path and command line.
//
// Run: node scripts/bottleneck-probe.mjs [--out <dir>] [--port 9361]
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
const port = Number(argValue('--port') ?? 9361)
fs.mkdirSync(outDir, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-bottleneck-probe-'))
const dataDir = path.join(work, 'data')
fs.mkdirSync(dataDir)
fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))

const evidence = (over) => ({
  fpsAvg: null,
  gpuAvg: null,
  gpuHighSec: 0,
  cpuAvg: null,
  maxCoreAvg: null,
  maxCoreP95: null,
  ramFreeMinPct: null,
  commitMaxPct: null,
  diskAvg: null,
  diskP95: null,
  gpuTempMax: null,
  cpuTempMax: null,
  clockRatioMin: null,
  frametimeCv: null,
  spikeSec: 0,
  spikeDiskSec: 0,
  pingAvg: null,
  pingP95: null,
  capFps: null,
  ...over
})
const summary = (bottleneck, over = {}) => ({ frames: 52000, avgFps: 86, low1Fps: 61, low01Fps: 48, spikes: 3, maxFrametimeMs: 44.2, avgCpuLoad: 38, avgGpuLoad: 96, bottleneck, ...over })
const base = (id, gameId, gameName, exe, startedAt, minutes, sum) => ({
  id,
  gameId,
  gameName,
  exe,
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
const sessions = [
  base('b-cpu', 'valorant', 'Valorant', 'VALORANT-Win64-Shipping.exe', ago(30), 41, summary({ v: 1, kind: 'cpu-main-thread', confidence: 0.84, level: 'high', activeSec: 2200, totalSec: 2460, evidence: evidence({ fpsAvg: 212, gpuAvg: 52, cpuAvg: 27, maxCoreAvg: 91, maxCoreP95: 99, ramFreeMinPct: 38, diskAvg: 6, diskP95: 30, gpuTempMax: 63, cpuTempMax: 71, frametimeCv: 0.09 }), secondary: null, inferred: false, missing: ['clocks', 'ping'] }, { avgFps: 212, avgGpuLoad: 52, avgCpuLoad: 27 })),
  base('b-nocap', 'roblox', 'Roblox', 'RobloxPlayerBeta.exe', ago(20), 25, null),
  base('b-old', 'roblox', 'Roblox', 'RobloxPlayerBeta.exe', ago(10), 18, summary(null, { avgGpuLoad: 55 })),
  base('b-unclear', 'roblox', 'Roblox', 'RobloxPlayerBeta.exe', ago(5), 33, summary({ v: 1, kind: 'unclear', confidence: 0, level: 'low', activeSec: 1500, totalSec: 1980, evidence: evidence({ fpsAvg: 77, gpuAvg: 71, cpuAvg: 49, maxCoreAvg: 61, maxCoreP95: 72, ramFreeMinPct: 41, diskAvg: 9, diskP95: 22, frametimeCv: 0.21 }), secondary: 'gpu-bound', inferred: false, missing: ['temps', 'clocks', 'ping'] })),
  base('b-gpu', 'valorant', 'Valorant', 'VALORANT-Win64-Shipping.exe', ago(1), 52, summary({ v: 1, kind: 'gpu-bound', confidence: 0.91, level: 'high', activeSec: 2940, totalSec: 3120, evidence: evidence({ fpsAvg: 86, gpuAvg: 97, gpuHighSec: 2790, cpuAvg: 38, maxCoreAvg: 52, maxCoreP95: 61, ramFreeMinPct: 34, commitMaxPct: 58, diskAvg: 8, diskP95: 40, gpuTempMax: 74, cpuTempMax: 66, clockRatioMin: 0.97, frametimeCv: 0.11, pingAvg: 22, pingP95: 31 }), secondary: null, inferred: false, missing: [] }))
]
fs.writeFileSync(path.join(dataDir, 'sessions.json'), JSON.stringify({ version: 3, sessions, active: [] }, null, 2))

let log = ''
let pid = null
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let exit = 0
try {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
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
    const file = path.join(outDir, `bottleneck-${name}.png`)
    if (locator) await locator.screenshot({ path: file })
    else await page.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }

  // Sessions detail: the GPU-bound session.
  await go('Sessions')
  await page.waitForSelector('.sessions-row-head', { timeout: 15000 })
  const heads = page.locator('.sessions-row-head')
  const n = await heads.count()
  check(n === 5, `five sessions listed (found ${n})`)
  async function openRow(index) {
    await heads.nth(index).click()
    await sleep(300)
  }
  // Newest first: 0 gpu, 1 unclear, 2 old, 3 nocap, 4 cpu.
  await openRow(0)
  let sec = page.locator('section[aria-label="Why is my game limited?"]').first()
  let txt = await sec.innerText()
  check(/GPU-bound/.test(txt) && /high confidence/.test(txt), 'the GPU-bound verdict with its confidence is shown')
  check(/faster CPU will not help/i.test(txt), 'and it says a faster CPU will not help')
  check(/GPU 97% on average/.test(txt), 'and it quotes the GPU number')
  await shot('sessions-gpu-bound', sec)
  await openRow(0)

  await openRow(1)
  sec = page.locator('section[aria-label="Why is my game limited?"]').first()
  txt = await sec.innerText()
  check(/Unclear/.test(txt) && /No single limit stood out/.test(txt), 'an unclear run says so rather than guessing')
  await shot('sessions-unclear', sec)
  await openRow(1)

  await openRow(2)
  sec = page.locator('section[aria-label="Why is my game limited?"]').first()
  check(/before the bottleneck coach existed/.test(await sec.innerText()), 'a session from before the coach says why it has no verdict')
  await openRow(2)

  await openRow(3)
  sec = page.locator('section[aria-label="Why is my game limited?"]').first()
  txt = await sec.innerText()
  check(/no frames were captured/i.test(txt) && /overlay/i.test(txt), 'a session with no frames says exactly what is missing and how to enable it')
  await shot('sessions-no-frames', sec)
  await openRow(3)

  await openRow(4)
  sec = page.locator('section[aria-label="Why is my game limited?"]').first()
  txt = await sec.innerText()
  check(/CPU main-thread-bound/.test(txt) && /will not raise FPS|Lowering resolution/.test(txt), 'the CPU main-thread verdict names what would not help')
  await shot('sessions-cpu-main', sec)

  // Dashboard line.
  await go('Dashboard')
  await page.waitForSelector('.bn-line', { timeout: 10000 })
  const line = await page.locator('.bn-line').innerText()
  check(/Last session \(Valorant\): GPU-bound/.test(line), `the Dashboard line reads "${line.replace(/\s+/g, ' ')}"`)
  await shot('dashboard-line', page.locator('section[aria-label="Recent sessions"]'))

  // Game boost page for the selected game.
  await go('Game boost')
  await page.waitForSelector('section[aria-label="Why is my game limited?"]', { timeout: 10000 })
  const boostCard = page.locator('section[aria-label="Why is my game limited?"]')
  const boostTxt = await boostCard.innerText()
  check(/(GPU-bound|CPU main-thread-bound|Unclear|no frames|before the bottleneck)/i.test(boostTxt), 'the Game boost page shows the card for the selected game')
  await shot('boost-card', boostCard)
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
