/* global document */
// Drives the Battery page in a real window and takes docs/screenshots/battery-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a throwaway data folder.
//  - The devices are made up: GCC_BATTERY_FIXTURE names a json file with their readings (honoured in safe mode
//    only), and battery.json is seeded with a day of history. NO real device is asked: in safe mode the app never
//    opens a HID device.
//  - Changes the fixture while the app runs (the mouse drops below the line) and checks the page follows and the
//    low notice is sent (safe mode prints it instead of showing it).
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//
// Run: node scripts/battery-probe.mjs [--out <dir>] [--port 9591]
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
const port = Number(argValue('--port') ?? 9591)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-battery-probe-uniq5127-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

const MIN = 60_000
const HOUR = 60 * MIN
const now = Date.now()

/** One point every ten minutes between two times, the level going from `from` to `to`. */
function stretch(startAgoMs, endAgoMs, from, to, charging = false) {
  const out = []
  const steps = Math.round((startAgoMs - endAgoMs) / (10 * MIN))
  for (let i = 0; i <= steps; i++) out.push({ t: now - startAgoMs + i * 10 * MIN, p: Math.round(from + ((to - from) * i) / steps), c: charging })
  return out
}

// The headset: an evening of use, off overnight, in use again since this morning (about 3 % per hour).
const headsetHistory = [...stretch(26 * HOUR, 21 * HOUR, 92, 77), ...stretch(7 * HOUR, 0, 83, 62)]
// The mouse: used, charged for an hour, used again (about 1.5 % per hour).
const mouseHistory = [...stretch(25 * HOUR, 20 * HOUR, 36, 28), ...stretch(20 * HOUR - 10 * MIN, 19 * HOUR, 30, 55, true), ...stretch(9 * HOUR, 0, 55, 41)]

const headset = { id: 'arctis-nova-5', name: 'Arctis Nova 5', kind: 'headset', link: '2.4 GHz receiver' }
const mouse = { id: 'wraith-w1', name: 'Wraith W1', kind: 'mouse', link: '2.4 GHz receiver' }
const seeded = {
  version: 2,
  settings: { enabled: true, lowThreshold: 20, notifyLow: true, notifyFull: false, taskbar: true },
  devices: {
    [headset.id]: { name: headset.name, kind: headset.kind, link: headset.link, history: headsetHistory },
    [mouse.id]: { name: mouse.name, kind: mouse.kind, link: mouse.link, history: mouseHistory }
  }
}

const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
const dataDir = path.join(work, 'data')
const fixtureFile = path.join(work, 'battery-fixture.json')
const setFixture = (readings) => fs.writeFileSync(fixtureFile, JSON.stringify({ readings }))
let child = null
let browser = null
let log = ''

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
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  return page
}

try {
  fs.mkdirSync(dataDir)
  fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))
  fs.writeFileSync(path.join(dataDir, 'battery.json'), JSON.stringify(seeded, null, 2))
  setFixture([
    { ...headset, state: 'on', percent: 62, charging: false },
    { ...mouse, state: 'on', percent: 41, charging: false }
  ])

  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, PCBB_DIR: path.join(work, 'pcbb'), GCC_BATTERY_FIXTURE: fixtureFile, GCC_BATTERY_POLL_MS: '1000' }
  child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  console.log('started dev app, PID', child.pid)
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))

  const page = await connect()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(m.text())
  })
  const shot = async (name) => {
    await sleep(500)
    const file = path.join(outDir, `battery-${name}.png`)
    await page.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }

  await page.locator('nav .nav-item', { hasText: 'Battery' }).first().click()
  await page.locator('h1', { hasText: 'Battery' }).waitFor({ timeout: 20000 })
  const cards = page.locator('.bat-grid .card')
  await cards.nth(1).waitFor({ timeout: 20000 })
  check((await cards.count()) === 2, 'two device cards')
  const headsetCard = page.locator('.bat-grid .card', { hasText: 'Arctis Nova 5' })
  const mouseCard = page.locator('.bat-grid .card', { hasText: 'Wraith W1' })
  await headsetCard.getByText('62%').waitFor({ timeout: 20000 })
  const headText = await headsetCard.innerText()
  const mouseText = await mouseCard.innerText()
  check(/62%/.test(headText) && /On battery/.test(headText), 'the headset shows 62% and "On battery"')
  check(/41%/.test(mouseText) && /On battery/.test(mouseText), 'the mouse shows 41% and "On battery"')
  check(/About \d+(\.5)? hours of use left/.test(headText), `the headset has a time-left estimate (${/About[^\n]*/.exec(headText)?.[0]})`)
  check(/About \d+(\.5)? (hours|days) of use left/.test(mouseText), `the mouse has a time-left estimate (${/About[^\n]*/.exec(mouseText)?.[0]})`)
  check(/% per hour of use/.test(headText), 'the rate it is based on is shown')
  check((await page.locator('.bat-grid svg.graph').count()) === 2, 'each card has its history chart')
  check((await headsetCard.getByRole('meter').getAttribute('aria-valuenow')) === '62', 'the level bar is a meter with the level as its value')
  check(/Made-up devices/.test(await page.locator('.page').innerText()), 'the page says the devices are made up (fixture)')
  check(/Green band = charging/.test(mouseText), 'the mouse chart explains its charging band')
  await shot('page')

  // The pointer over the chart reads out the level at that time.
  const chart = headsetCard.locator('svg.graph')
  const box = await chart.boundingBox()
  await page.mouse.move(box.x + box.width * 0.85, box.y + box.height / 2)
  await headsetCard.locator('.bat-readout', { hasText: /\d+%/ }).waitFor({ timeout: 5000 })
  check(/\d\d:\d\d.*: \d+%/.test(await headsetCard.locator('.bat-readout').innerText()), `hovering the chart shows a time and a level (${await headsetCard.locator('.bat-readout').innerText()})`)
  await shot('hover')
  await page.mouse.move(5, 5)

  await page.getByRole('group', { name: 'History range' }).getByRole('button', { name: '7 days' }).click()
  await headsetCard.getByText('7 days ago').waitFor({ timeout: 5000 })
  check(true, 'the range switches to 7 days')
  await page.getByRole('group', { name: 'History range' }).getByRole('button', { name: '24 hours' }).click()

  // The mouse drops below the line while the app runs.
  setFixture([
    { ...headset, state: 'on', percent: 62, charging: false },
    { ...mouse, state: 'on', percent: 18, charging: false }
  ])
  await mouseCard.getByText('Battery low').waitFor({ timeout: 15000 })
  check(/18%/.test(await mouseCard.innerText()), 'the page follows the device: 18% and "Battery low"')
  for (let i = 0; i < 20 && !/notification: Wraith W1: battery low/.test(log); i++) await sleep(250)
  check(/\[safe mode\] notification: Wraith W1: battery low - 18% left/.test(log), 'the low notice was sent once the level crossed the line (printed, because safe mode shows nothing outside the window)')
  await sleep(2500)
  check((log.match(/notification: Wraith W1: battery low/g) ?? []).length === 1, 'the notice is not repeated at the next readings')
  await shot('low')

  // A lower line: 18% is no longer "low", and the choice is saved.
  await page.getByRole('group', { name: 'Low battery level' }).getByRole('button', { name: '10%' }).click()
  await mouseCard.getByText('On battery').waitFor({ timeout: 10000 })
  for (let i = 0; i < 20 && JSON.parse(fs.readFileSync(path.join(dataDir, 'battery.json'), 'utf8')).settings.lowThreshold !== 10; i++) await sleep(250)
  check(JSON.parse(fs.readFileSync(path.join(dataDir, 'battery.json'), 'utf8')).settings.lowThreshold === 10, 'the chosen line is saved in battery.json')

  // The headset is switched off, the mouse goes on its cable.
  setFixture([
    { ...headset, state: 'off', percent: null, charging: false },
    { ...mouse, link: 'USB cable', state: 'on', percent: 19, charging: true }
  ])
  await headsetCard.getByText('Headset is off').waitFor({ timeout: 15000 })
  await mouseCard.getByText('Charging').first().waitFor({ timeout: 15000 })
  const offText = await headsetCard.innerText()
  check(/62%/.test(offText) && /Last level: read/.test(offText), 'a headset that is off keeps its last level and says when it was read')
  check(/USB cable/.test(await mouseCard.innerText()), 'the mouse on its cable says so')
  await shot('off-and-charging')

  await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  await shot('light')
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'dark'))

  // Switched off: nothing is asked any more.
  await page.getByRole('switch', { name: 'Read the battery levels' }).click()
  await page.getByText('Reading is switched off').waitFor({ timeout: 10000 })
  check(await page.getByRole('button', { name: 'Check now' }).isDisabled(), '"Check now" is disabled while reading is off')

  const sideways = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  check(!sideways, 'nothing scrolls sideways at 1280 px')
  await page.setViewportSize({ width: 980, height: 640 })
  await sleep(400)
  check(!(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)), 'nothing scrolls sideways at 980 px')
  check(pageErrors.length === 0, `no page errors (${pageErrors.join(' | ')})`)
  console.log('PASS')
} finally {
  if (browser) await browser.close().catch(() => undefined)
  if (child && child.pid !== undefined) console.log('stopped:', JSON.stringify(stopDevApp({ pid: child.pid, port, cli, dataDir, root })))
  await sleep(1500)
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  } catch (err) {
    console.log(`could not remove the throwaway folder ${work}: ${err.message}`)
  }
}
