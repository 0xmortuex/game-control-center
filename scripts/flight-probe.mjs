/* global document */
// Drives the flight recorder additions in a real window: ranked causes with confidence and evidence,
// the Black Box perf.hitch line, "Export this incident" and "What else happened around then".
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1, GCC_LAG_FIXTURE=1
//    (scripted readings), a throwaway data folder, a throwaway PCBB_DIR and GCC_DOCTOR_DIR (the save
//    dialog is replaced by that folder in safe mode). The real PCBlackBox folder is never used.
//  - The "game" is a stand-in: a copy of node.exe named gccflightprobe1.exe, started by this script and
//    ended by its exact PID after its live path was checked.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//
// Run: node scripts/flight-probe.mjs [--port 9671]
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
const port = Number(argValue('--port') ?? 9671)

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-flight-probe-'))
const dataDir = path.join(work, 'data')
const standInDir = path.join(work, 'standins')
const pcbbDir = path.join(work, 'pcbb')
const exportDir = path.join(work, 'exports')
for (const d of [dataDir, standInDir, pcbbDir, exportDir]) fs.mkdirSync(d)

const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.games = [
  {
    id: 'flight-probe',
    name: 'Flight Probe Shooter',
    exe: 'gccflightprobe1.exe',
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
  const file = path.join(standInDir, 'gccflightprobe1.exe')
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
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_LAG_FIXTURE: '1', PCBB_DIR: pcbbDir, GCC_DOCTOR_DIR: exportDir }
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

  // ---- a game runs for the first two scripted events (disk stall at 20 s, ping spike at 45 s) -----------
  standInPid = startStandIn()
  // The Overlay page's badge counts the events as they are found.
  await page.locator('nav .nav-item', { hasText: 'Overlay' }).first().click()
  await page.getByText(/[2-9] lag events this session/).waitFor({ timeout: 120000 })
  await sleep(7000) // the second event's 5 s after-window
  stopStandIn(standInPid)
  standInPid = null

  // ---- the session holds incidents with confidence, evidence and the context -------------------------------
  await page.locator('nav .nav-item', { hasText: 'Sessions' }).first().click()
  await page.waitForSelector('.sessions-row', { timeout: 30000 })
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8'))
  check(saved.version === 4, 'sessions.json is still version 4')
  const inc = saved.sessions[0].incidents
  check(Array.isArray(inc) && inc.length >= 2, `the session record holds the incidents (${inc?.length})`)
  const top = inc[0].causes[0]
  console.log('incident 1 top cause:', JSON.stringify(top))
  check(top.kind === 'disk' && typeof top.confidence === 'number' && top.confidence > 0.6 && top.confidence <= 0.9, 'incident 1: disk with a corroborated confidence between 60% and 90%')
  check(Array.isArray(top.evidence) && top.evidence.some((e) => /disk queue/.test(e)) && top.evidence.some((e) => /TiWorker/.test(e)), 'incident 1: the evidence names the queue and TiWorker')
  check(inc[0].context && inc[0].context.frametimeLongMs.length > 5 && inc[0].context.frametimeLongMs.length <= 32, 'incident 1: the long frame-time context is kept and bounded')

  // ---- the Black Box got one compact perf.hitch per incident, with a ref ------------------------------------
  const files = fs.readdirSync(pcbbDir).filter((f) => f.endsWith('.ndjson'))
  const lines = files.flatMap((f) => fs.readFileSync(path.join(pcbbDir, f), 'utf8').split('\n').filter(Boolean))
  const hitches = lines.map((l) => JSON.parse(l)).filter((e) => e.kind === 'perf.hitch')
  check(hitches.length === inc.length, `one perf.hitch per incident (${hitches.length})`)
  check(hitches.every((e) => e.ref?.file === 'sessions.json' && inc.some((i) => i.id === e.ref.id)), 'every perf.hitch carries a ref to sessions.json and an incident id')
  check(hitches.every((e) => !('timeline' in e.data) && !('suspects' in e.data) && Buffer.byteLength(JSON.stringify(e)) < 1200), 'no payload copy, each line under 1.2 KB')

  // ---- export one incident ---------------------------------------------------------------------------------
  await page.locator('.sessions-row-head').first().click()
  await page.getByRole('region', { name: 'Lag incidents' }).waitFor()
  await page.locator('.lag-head').nth(0).click()
  await page.getByText(/About \d+% sure\./).first().waitFor()
  check(true, 'the open incident shows "About N% sure." and its evidence lines')
  await page.getByRole('button', { name: 'Export this incident' }).first().click()
  await page.getByText(/Saved to /).first().waitFor({ timeout: 15000 })
  const exported = fs.readdirSync(exportDir).filter((f) => f.startsWith('lag-incident-'))
  check(exported.length === 1, `one export file was written (${exported.join(', ')})`)
  const md = fs.readFileSync(path.join(exportDir, exported[0]), 'utf8')
  check(/Ranked causes/.test(md) && /sure: /.test(md) && /disk queue/.test(md), 'the export lists ranked causes with confidence and evidence')
  const user = os.userInfo().username
  check(!md.toLowerCase().includes(user.toLowerCase()) && !/[A-Za-z]:\\/.test(md), 'the export holds no user name and no path')

  await page.getByRole('button', { name: "Export this session's incidents" }).click()
  await sleep(1500)
  check(fs.readdirSync(exportDir).some((f) => f.startsWith('lag-incidents-')), "the session's incidents export was written")

  // ---- what else happened ------------------------------------------------------------------------------------
  await page.getByRole('button', { name: 'What else happened around then' }).first().click()
  await page.locator('.lag-near-list li').first().waitFor({ timeout: 15000 })
  const near = await page.locator('.lag-near-list').first().innerText()
  console.log('neighbourhood:', near.replace(/\s+/g, ' '))
  check(/started/.test(near), 'the neighbourhood lists the game start from the Black Box')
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
