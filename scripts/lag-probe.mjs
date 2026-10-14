/* global document */
// Drives the lag detective in a real window with a scripted feed and takes docs/screenshots/lag-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1, GCC_LAG_FIXTURE=1
//    (scripted readings instead of Windows counters: a disk stall, a ping spike, an FPS drop and a
//    long frame with nothing readable moving) and a throwaway data folder.
//  - The "game" is a stand-in: a copy of node.exe named gcclagprobe1.exe (a name no real program has),
//    started by this script and ended by its exact PID after its live path was checked.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//
// Run: node scripts/lag-probe.mjs [--out <dir>] [--port 9361]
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
const port = Number(argValue('--port') ?? 9361)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-lag-probe-'))
const dataDir = path.join(work, 'data')
const standInDir = path.join(work, 'standins')
fs.mkdirSync(dataDir)
fs.mkdirSync(standInDir)

const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.games = [
  {
    id: 'lag-probe',
    name: 'Lag Probe Shooter',
    exe: 'gcclagprobe1.exe',
    bypassProfileId: null,
    boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
    gammaPreset: 'off',
    overlay: false
  }
]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(data, null, 2))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let devPid = null
let standInPid = null
let browser = null

function startStandIn() {
  const file = path.join(standInDir, 'gcclagprobe1.exe')
  fs.copyFileSync(process.execPath, file)
  const child = spawn(file, ['-e', 'setTimeout(() => {}, 900000)'], { stdio: 'ignore', windowsHide: true })
  console.log('started stand-in PID', child.pid)
  return child.pid
}
function stopStandIn(pid) {
  const r = endPidIfUnder(pid, standInDir)
  console.log('stand-in PID', pid, r.ended ? 'ended after its live path was checked' : `not ended: ${r.reason}`)
}

try {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_LAG_FIXTURE: '1' }
  delete env.ELECTRON_RENDERER_URL
  const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  devPid = child.pid
  console.log('started dev app, PID', devPid, 'data folder', dataDir)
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
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  const gotoPage = async (label) => {
    await page.locator('nav .nav-item', { hasText: label }).first().click()
    await sleep(400)
  }
  const shot = async (name, locator) => {
    await sleep(400)
    const file = path.join(outDir, `lag-${name}.png`)
    await (locator ?? page).screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }
  const lagCard = (title) => page.locator('section.card', { has: page.locator('h2', { hasText: title }) }).first()

  // ---- nothing running yet -------------------------------------------------------------------------
  await gotoPage('Overlay')
  await sleep(3000)
  await page.getByText('The lag detective is on. It starts when a game from your list runs.').waitFor({ timeout: 15000 })
  check(true, 'with no game running the Overlay page says the lag detective is on and waiting')

  // ---- a game runs: the badge counts events as they are found --------------------------------------
  standInPid = startStandIn()
  await page.getByText('No lag events this session').waitFor({ timeout: 20000 })
  check(true, 'a running game shows "No lag events this session"')
  await page.getByText(/[1-9][0-9]* lag events? this session/).waitFor({ timeout: 60000 })
  const first = await lagCard('Lag detective').innerText()
  console.log('badge:', first.replace(/\s+/g, ' '))
  check(/A frame took 168 ms/.test(first), 'the first event is the scripted long frame, named in the badge')
  await shot('overlay-badge', lagCard('Lag detective'))

  // The whole script is 130 s; wait for the four events, then for the last one's 5 s after-window.
  await page.getByText(/4 lag events this session/).waitFor({ timeout: 120000 })
  check(true, 'all four scripted events were counted (disk stall, ping spike, FPS drop, long frame)')
  await sleep(7000)

  // ---- the game ends: the incidents are in its session -----------------------------------------------
  stopStandIn(standInPid)
  standInPid = null
  await gotoPage('Sessions')
  await page.waitForSelector('.sessions-row', { timeout: 30000 })
  const rowText = (await page.locator('.sessions-row-head').first().innerText()).replace(/\s+/g, ' ')
  console.log('row:', rowText)
  check(/4 lag events/.test(rowText), 'the finished session shows "4 lag events" in the history list')
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8'))
  check(saved.version === 3 && saved.lag.enabled === true && saved.lag.sensitivity === 'normal', 'sessions.json is version 3 with the switches')
  const inc = saved.sessions[0].incidents
  check(Array.isArray(inc) && inc.length === 4, 'the session record holds the four incidents')
  console.log(inc.map((i) => `${i.kind}/${i.verdict}: ${i.headline}`).join('\n'))
  check(inc[0].causes[0].kind === 'disk' && inc[0].suspects[0].name === 'TiWorker' && /Windows Update/.test(inc[0].suggestion), 'incident 1: disk, TiWorker, "pause updates while gaming" as a suggestion')
  check(inc[1].kind === 'ping' && inc[1].causes[0].kind === 'network', 'incident 2: a ping spike with a full network link')
  check(inc[2].kind === 'fps-drop' && inc[2].suspects[0].name === 'obs64', 'incident 3: an FPS drop while obs64 used the CPU')
  check(inc[3].verdict === 'nothing-obvious' && inc[3].suggestion === null, 'incident 4: nothing obvious, and no invented cause or suggestion')
  check(!/[A-Za-z]:\\|--/.test(JSON.stringify(inc)), 'no path or command line is stored')

  await page.locator('.sessions-row-head').first().click()
  await page.getByRole('region', { name: 'Lag incidents' }).waitFor()
  const heads = await page.locator('.lag-head').allInnerTexts()
  check(heads.length === 4, 'the Incidents list shows four rows')
  await shot('incidents', page.locator('.sessions-detail'))
  await page.locator('.lag-head').nth(0).click()
  await page.locator('.lag-chart svg').first().waitFor()
  const open = await page.locator('.lag-incident').first().innerText()
  check(/Busiest programs/.test(open) && /tiworker\.exe/i.test(open) && /Windows Update/.test(open), 'the open incident shows the suspects and the suggestion')
  await shot('incident-open', page.locator('.lag-incident').first())
  await page.locator('.lag-head').nth(3).click()
  check(/Nothing obvious/.test(await page.locator('.lag-incident').nth(3).innerText()), 'the fourth says nothing obvious')

  // ---- settings: sensitivity, off, clear -----------------------------------------------------------------
  await shot('settings', lagCard('Lag detective'))
  await page.getByRole('button', { name: 'High', exact: true }).click()
  await page.waitForFunction(() => document.body.innerText.includes('a frame over 35 ms'), null, { timeout: 8000 })
  check(JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).lag.sensitivity === 'high', 'High is saved in sessions.json')
  await page.getByRole('button', { name: 'Normal', exact: true }).click()
  await page.getByRole('switch', { name: 'Explain lag while a game runs' }).click()
  await page.waitForFunction(() => true)
  await sleep(500)
  check(JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).lag.enabled === false, 'switching it off is saved')
  await page.getByRole('switch', { name: 'Explain lag while a game runs' }).click()
  await sleep(500)
  await page.getByRole('button', { name: 'Clear incidents' }).click()
  const dlg = page.getByRole('dialog')
  await dlg.waitFor()
  check(/sessions themselves stay/.test(await dlg.innerText()), 'clearing asks first and says the sessions stay')
  await dlg.getByRole('button', { name: /^Delete 4 incidents$/ }).click()
  await sleep(800)
  const after = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8'))
  check(after.sessions.length === 1 && after.sessions[0].incidents === undefined, 'Clear incidents removed them and kept the session')

  // ---- light theme ----------------------------------------------------------------------------------------
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  await sleep(300)
  await shot('settings-light', lagCard('Lag detective'))

  check(pageErrors.length === 0, `no page errors (${pageErrors.join('; ')})`)
  console.log('ALL CHECKS PASSED')
} catch (err) {
  console.error(String(err?.stack ?? err))
  process.exitCode = 1
} finally {
  if (standInPid !== null) stopStandIn(standInPid)
  if (browser) await browser.close().catch(() => undefined)
  if (devPid !== null) stopDevApp({ pid: devPid, port, cli, dataDir, root })
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  } catch (err) {
    console.log(`could not remove the throwaway folder ${work}: ${err.message}`)
  }
}
