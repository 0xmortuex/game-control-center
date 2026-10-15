/* global document */
// Drives the Game Conductor run sheet in a real window and takes docs/screenshots/conductor-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a
//    throwaway data folder. The owner's %APPDATA%\game-control-center is never touched.
//  - The "game" is a stand-in: a copy of node.exe named gccconductorprobe1.exe (a name no real
//    program has) in a throwaway folder, started by this script and ended by exact PID after its
//    live path is verified.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//
// Run: node scripts/conductor-probe.mjs [--out <dir>] [--port 9571]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { endPidIfUnder, stopLikeTaskkill } from './lib/probe-stop.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const argValue = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const outDir = argValue('--out') ?? path.join(root, 'docs', 'screenshots')
const port = Number(argValue('--port') ?? 9571)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-conductor-probe-'))
const dataDir = path.join(work, 'data')
const standInDir = path.join(work, 'standins')
fs.mkdirSync(dataDir)
fs.mkdirSync(standInDir)

const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.games = [
  {
    id: 'cd-probe',
    name: 'Conductor Probe',
    exe: 'gccconductorprobe1.exe',
    bypassProfileId: null,
    boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: false, powerPlan: 'none', relaunchClosed: true },
    gammaPreset: 'light',
    overlay: true
  }
]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(data, null, 2))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}
const readConductor = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'conductor.json'), 'utf8'))
  } catch {
    return null
  }
}

const standIns = new Set()
function startStandIn() {
  const file = path.join(standInDir, 'gccconductorprobe1.exe')
  if (!fs.existsSync(file)) fs.copyFileSync(process.execPath, file)
  const child = spawn(file, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore', windowsHide: true })
  standIns.add(child.pid)
  console.log('started stand-in PID', child.pid)
  return child.pid
}
function stopStandIn(pid) {
  const r = endPidIfUnder(pid, standInDir)
  console.log('stand-in PID', pid, r.ended ? 'ended after its live path was verified' : `not ended: ${r.reason}`)
  standIns.delete(pid)
}

const appPids = new Set()
async function launch() {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
  delete env.ELECTRON_RENDERER_URL
  const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
  const child = spawn(process.execPath, [cli, 'dev', ...(process.env.CONDUCTOR_VITE_CONFIG ? ['-c', process.env.CONDUCTOR_VITE_CONFIG] : []), '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  appPids.add(child.pid)
  console.log('started dev app, PID', child.pid, 'data folder', dataDir)
  let log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  let ok = false
  for (let i = 0; i < 120 && !ok; i++) {
    try {
      ok = (await fetch(`http://127.0.0.1:${port}/json/version`)).ok
    } catch {
      await sleep(500)
    }
  }
  if (!ok) throw new Error(`the app did not open the debugging port ${port} in time.\n${log.slice(-2000)}`)
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  const isMain = (p) => !p.url().includes('overlay') && !p.url().includes('crosshair') && !p.url().includes('sounds')
  let page = context.pages().find(isMain)
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = context.pages().find(isMain)
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 1500 })
  await page.waitForSelector('.nav-item', { timeout: 60000 }).catch(async (e) => {
    console.log('APP LOG', log.slice(-1500))
    console.log('PAGE URL', page.url(), 'TEXT', (await page.locator('body').innerText().catch(() => '?')).slice(0, 600))
    throw e
  })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  return { pid: child.pid, browser, page, pageErrors }
}

const shot = async (page, name, locator) => {
  await sleep(400)
  const file = path.join(outDir, `conductor-${name}.png`)
  if (locator) await locator.screenshot({ path: file })
  else await page.screenshot({ path: file })
  console.log('saved', path.relative(root, file))
}

let app = null
try {
  app = await launch()
  const { page } = app

  await page.locator('nav .nav-item', { hasText: 'Games' }).first().click()
  await sleep(500)
  await page.locator('summary', { hasText: 'Run sheet' }).first().click()
  const sheet = page.getByTestId('runsheet')
  await sheet.waitFor({ timeout: 10000 })
  const rows = await sheet.locator('[data-testid^="rs-before:"]').count()
  check(rows === 10, `the Before list shows all 10 start steps (${rows})`)
  check(/Dry run/.test(await sheet.innerText()), 'the sheet says it is a dry run')
  check(/Will run/.test(await sheet.getByTestId('rs-before:gamma').innerText()), 'gamma is listed as will run')
  check(/Not set up/.test(await sheet.getByTestId('rs-before:bypass').innerText()), 'the bypass says why it will not run (not set up)')
  await shot(page, 'sheet', sheet)

  // switch gamma off and move the overlay below the crosshair
  await sheet.getByRole('switch', { name: /Set the screen gamma/ }).click()
  await page.waitForFunction(() => document.querySelector('[data-testid="rs-before:gamma"]')?.textContent?.includes('Switched off'), null, { timeout: 5000 })
  check(readConductor()?.games?.['cd-probe']?.off?.includes('gamma'), 'conductor.json holds the switched-off gamma step')
  await sheet.getByRole('button', { name: 'Move down: Show the stats overlay' }).click()
  await page.waitForFunction(() => document.querySelector('[data-testid="rs-before:crosshair"]') && true, null, { timeout: 5000 })
  await sleep(500)
  const order = readConductor()?.games?.['cd-probe']?.order ?? []
  check(order.indexOf('crosshair') >= 0 && order.indexOf('crosshair') < order.indexOf('overlay'), `the order was saved (${order.join(', ')})`)
  const ids = await sheet.locator('[data-testid^="rs-before:"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')))
  check(ids.indexOf('rs-before:crosshair') < ids.indexOf('rs-before:overlay'), 'the list shows the new order')
  await shot(page, 'sheet-edited', sheet)

  // a real run
  const pid = startStandIn()
  await page.waitForFunction(() => document.querySelector('[data-testid="runsheet"]')?.textContent?.includes('this game is running') || document.querySelector('[data-testid="runsheet"]')?.textContent?.includes('This game is running'), null, { timeout: 25000 })
  await sleep(1000)
  const live = await sheet.getByTestId('rs-before:overlay').innerText()
  check(/Done in this run/.test(live), 'while it runs the overlay step says it was done in this run')
  check(/Switched off/.test(await sheet.getByTestId('rs-before:gamma').innerText()), 'gamma stayed switched off during the run')
  await shot(page, 'sheet-running', sheet)
  stopStandIn(pid)
  await page.waitForFunction(() => document.querySelector('[data-testid="runsheet"]')?.textContent?.includes('Last run of'), null, { timeout: 40000 })
  const text = await sheet.innerText()
  check(/Restored 1 of 1 change, 0 failed\./.test(text), 'the summary says "Restored 1 of 1 change, 0 failed."')
  const last = readConductor()?.games?.['cd-probe']?.last
  check(last && last.endedAt && last.steps.find((s) => s.id === 'overlay')?.undo === 'restored', 'conductor.json keeps the last run')
  await shot(page, 'sheet-after', sheet)

  // light theme
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  await shot(page, 'sheet-light', sheet)

  // reset
  await sheet.getByRole('button', { name: 'Reset this sheet' }).click()
  await page.waitForFunction(() => !document.querySelector('[data-testid="runsheet"]')?.textContent?.includes('Reset this sheet'), null, { timeout: 5000 })
  const after = readConductor()?.games?.['cd-probe']
  check(after && after.off.length === 0 && after.order.length === 0, 'Reset clears the choice and keeps the last run')

  check(app.pageErrors.length === 0, `no page errors (${app.pageErrors.join('; ')})`)
  console.log('ALL CHECKS PASSED')
} catch (err) {
  console.error(String(err?.stack ?? err))
  process.exitCode = 1
} finally {
  for (const p of [...standIns]) stopStandIn(p)
  if (app?.browser) await app.browser.close().catch(() => undefined)
  for (const p of appPids) {
    const r = stopLikeTaskkill(p, { port, dataDir, root })
    console.log('stopped dev app PID', p, r.stdout)
  }
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  } catch (err) {
    console.log(`could not remove the throwaway folder ${work}: ${err.message}`)
  }
}
