/* global document */
// Drives the Doctor's "Hardware health" part in a real window and takes docs/screenshots/health-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1, a throwaway
//    data folder, a throwaway Black Box folder (PCBB_DIR) and no automatic read at start.
//  - Phase 1 injects canned Windows output through GCC_HEALTH_FIXTURE (honoured in safe mode only):
//    a warning drive, hardware errors, a laptop battery and a nearly full game drive. health.json is
//    seeded with a month-old reading so the trend sentence can be seen.
//  - Phase 2 starts the app again on an empty data folder WITHOUT the fixture, so the real read-only
//    queries run on this PC (Get-PhysicalDisk, Get-WinEvent, root/wmi classes). Nothing is written to
//    Windows; the only file written is health.json in the throwaway data folder.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//
// Run: node scripts/health-probe.mjs [--out <dir>] [--port 9568]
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
const port = Number(argValue('--port') ?? 9568)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-health-probe-uniq7431-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

const M = 'GCCHEALTH1 '
const fixture = {
  storage:
    M +
    JSON.stringify([
      { id: '0', name: 'Samsung SSD 870 EVO 500GB', media: 'SSD', health: 'Healthy', op: 'OK', wear: 5, temp: 43, re: 0, we: 0, poh: 8200 },
      { id: '1', name: 'WD Blue 2TB', media: 'HDD', health: 'Warning', op: 'OK', wear: null, temp: 52, re: 14, we: 2, poh: 31000 }
    ]),
  events: M + JSON.stringify({ whea: { n: 4, err: null }, shutdowns: { n: 1, err: null }, storage: { n: 0, err: null }, gpuResets: { n: 0, err: null } }),
  power: M + JSON.stringify({ battery: { present: true, designMWh: 56000, fullMWh: 41000, err: null }, zone: { tempC: 51.2, err: null } }),
  drives: [
    { drive: 'C:', freeBytes: 180 * 1024 ** 3, totalBytes: 465 * 1024 ** 3, holdsGames: false },
    { drive: 'D:', freeBytes: 9 * 1024 ** 3, totalBytes: 1863 * 1024 ** 3, holdsGames: true }
  ]
}

function seededHealth() {
  const oldDay = new Date(Date.now() - 31 * 86_400_000).toISOString().slice(0, 10)
  return {
    version: 1,
    lastRunAt: null,
    verdicts: {},
    latest: [],
    days: [
      {
        day: oldDay,
        disks: { '0': { name: 'Samsung SSD 870 EVO 500GB', wearPct: 3, tempC: 40, readErrors: 0, writeErrors: 0 } },
        freePct: { C: 52, D: 6 },
        events: { whea: 0, shutdowns: 0, storage: 0, gpuResets: 0 },
        batteryWearPct: 20,
        zoneTempC: null
      }
    ]
  }
}

const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let child = null
let browser = null
let log = ''
let currentData = ''

function startApp(env) {
  currentData = env.GCC_DATA_DIR
  child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  console.log('started dev app, PID', child.pid)
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
}

async function connect() {
  let ok = false
  for (let i = 0; i < 120 && !ok; i++) {
    try {
      ok = (await fetch(`http://127.0.0.1:${port}/json/version`)).ok
    } catch {
      await sleep(500)
    }
  }
  if (!ok) throw new Error(`the app did not open the debugging port ${port} in time.\n${log.slice(-2000)}`)
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  const isMain = (p) => !/overlay|crosshair|sounds/.test(p.url())
  let page = context.pages().find(isMain)
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = context.pages().find(isMain)
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 2100 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  return page
}

async function stopApp(dataDir) {
  if (browser) await browser.close().catch(() => undefined)
  browser = null
  if (child && child.pid !== undefined) {
    const r = stopDevApp({ pid: child.pid, port, cli, dataDir, root })
    console.log('stopped:', JSON.stringify(r))
  }
  child = null
  await sleep(1500)
}

function blackBoxLines(dir) {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => /^events-.*\.ndjson$/.test(f))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/).filter(Boolean))
    .map((l) => JSON.parse(l))
}

try {
  // ---- phase 1: canned Windows output --------------------------------------------------------------
  const data1 = path.join(work, 'data-fixture')
  const pcbb1 = path.join(work, 'pcbb-fixture')
  fs.mkdirSync(data1)
  fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(data1, 'data.json'))
  fs.writeFileSync(path.join(data1, 'health.json'), JSON.stringify(seededHealth(), null, 2))
  const fixtureFile = path.join(work, 'health-fixture.json')
  fs.writeFileSync(fixtureFile, JSON.stringify(fixture))

  startApp({ ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: data1, PCBB_DIR: pcbb1, GCC_HEALTH_FIXTURE: fixtureFile, GCC_HEALTH_NO_AUTO: '1' })
  let page = await connect()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  const shot = async (name, locator) => {
    await sleep(500)
    const file = path.join(outDir, `health-${name}.png`)
    await (locator ?? page).screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }

  await page.locator('nav .nav-item', { hasText: 'Doctor' }).first().click()
  const card = page.locator('.card', { hasText: 'Hardware health' }).last()
  await card.locator('.health-row').first().waitFor({ timeout: 60000 })
  const text = await card.innerText()
  check(/Act soon/.test(text) && /Watch/.test(text) && /Not available|OK/.test(text), 'the verdict words OK / Watch / Act soon are shown as text')
  check(/WD Blue 2TB/.test(text) && /Windows says the drive is warning/.test(text), 'the warning drive is listed with what Windows said')
  check(/What it means for games/.test(text) && /What you can do/.test(text), 'each problem says what it means for games and what the person can do')
  check(/wear went from 3% to 5% in a month/.test(text), 'the trend says the SSD wear went from 3% to 5% in a month')
  check(/Free space on D:/.test(text) && /holds game folders/.test(text), 'the game drive free space is shown')
  check(/Battery wear/.test(text) && /26.8% worn/.test(text), 'the battery wear is shown')
  check(/test data \(safe mode\)/.test(text), 'the page says the data is test data in safe mode')
  const hw = fs.readFileSync(path.join(data1, 'health.json'), 'utf8')
  const stored = JSON.parse(hw)
  check(stored.version === 1 && stored.days.length === 2, 'health.json has its own version and now two daily readings')
  const bb = blackBoxLines(pcbb1).filter((e) => e.kind === 'health.change')
  check(bb.length >= 3 && bb.every((e) => e.src === 'gcc' && typeof e.data.item === 'string'), `the Black Box got ${bb.length} health.change lines`)
  check(!JSON.stringify(bb).includes('Samsung SSD 870 EVO 500GB serial'), 'no serial number in the Black Box lines')
  await shot('doctor', card)

  // manual read: inside a minute it shows the stored read and says so
  await card.getByRole('button', { name: 'Read again' }).click()
  await card.getByText(/showing it instead of asking Windows again/).waitFor({ timeout: 20000 })
  check(true, 'a second manual read inside a minute is limited and says so')

  await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  await shot('doctor-light', card)
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'dark'))
  check(pageErrors.length === 0, `no page errors (${pageErrors.join(' | ')})`)
  await stopApp(data1)

  // ---- phase 2: the real read-only queries on this PC -----------------------------------------------
  const data2 = path.join(work, 'data-real')
  const pcbb2 = path.join(work, 'pcbb-real')
  fs.mkdirSync(data2)
  fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(data2, 'data.json'))
  startApp({ ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: data2, PCBB_DIR: pcbb2, GCC_HEALTH_NO_AUTO: '1', GCC_HEALTH_FIXTURE: '' })
  page = await connect()
  const errors2 = []
  page.on('pageerror', (e) => errors2.push(e.message))
  await page.locator('nav .nav-item', { hasText: 'Doctor' }).first().click()
  const card2 = page.locator('.card', { hasText: 'Hardware health' }).last()
  await card2.locator('.health-row').first().waitFor({ timeout: 90000 })
  const text2 = await card2.innerText()
  console.log('--- real read on this PC ---\n' + text2 + '\n--- end ---')
  check(!/test data/.test(text2), 'phase 2 did not use the fixture')
  check(/Read /.test(text2) && !/could not be read/.test(text2), 'the real read finished without an error')
  const real = JSON.parse(fs.readFileSync(path.join(data2, 'health.json'), 'utf8'))
  check(real.latest.length >= 5 && real.days.length === 1, `health.json holds ${real.latest.length} items and one daily reading`)
  console.log('real verdicts:', JSON.stringify(real.verdicts))
  await shot('doctor-real', card2)
  check(errors2.length === 0, `no page errors in phase 2 (${errors2.join(' | ')})`)
  await stopApp(data2)
  console.log('PASS')
} finally {
  if (child) await stopApp(currentData)
  if (browser) await browser.close().catch(() => undefined)
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  } catch (err) {
    console.log(`could not remove the throwaway folder ${work}: ${err.message}`)
  }
}
