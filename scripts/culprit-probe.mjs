// Drives the cross-product culprit link in a real window: a perf.tabcost line (written the way Vex writes
// it) just after a scripted lag incident shows up as a possible cause in "What else happened around then",
// with its evidence and a confidence inside the existing caps, and the Black Box timeline lists it in words.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1, GCC_LAG_FIXTURE=1
//    (scripted readings), a throwaway data folder and a throwaway PCBB_DIR. The real PCBlackBox folder is
//    never used.
//  - The "game" is a stand-in: a copy of node.exe named gccculpritprobe1.exe, started by this script and
//    ended by its exact PID after its live path was checked.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//
// Run: node scripts/culprit-probe.mjs [--port 9575]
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
const port = Number(argValue('--port') ?? 9575)

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-culprit-probe-'))
const dataDir = path.join(work, 'data')
const standInDir = path.join(work, 'standins')
const pcbbDir = path.join(work, 'pcbb')
for (const d of [dataDir, standInDir, pcbbDir]) fs.mkdirSync(d)

const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.games = [
  {
    id: 'culprit-probe',
    name: 'Culprit Probe Shooter',
    exe: 'gccculpritprobe1.exe',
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
  const file = path.join(standInDir, 'gccculpritprobe1.exe')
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
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_LAG_FIXTURE: '1', PCBB_DIR: pcbbDir }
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

  // ---- a game runs long enough for the scripted incidents ----------------------------------------------------
  standInPid = startStandIn()
  await page.locator('nav .nav-item', { hasText: 'Overlay' }).first().click()
  await page.getByText(/[2-9] lag events this session/).waitFor({ timeout: 120000 })
  await sleep(7000)
  stopStandIn(standInPid)
  standInPid = null

  await page.locator('nav .nav-item', { hasText: 'Sessions' }).first().click()
  await page.waitForSelector('.sessions-row', { timeout: 30000 })
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8'))
  const inc = saved.sessions[0].incidents
  check(Array.isArray(inc) && inc.length >= 1, `the session record holds incidents (${inc?.length})`)
  const sessionsVersion = saved.version
  console.log('sessions.json version', sessionsVersion)

  // ---- a perf.tabcost line, as Vex writes it, 4 s after incident 1 (fixture) ---------------------------------
  const written = new Date(new Date(inc[0].at).getTime() + 4000)
  const fixture = {
    v: 1,
    id: '01ZZZZZZZZZZZZZZZZZZZZZZZZ',
    t: written.toISOString(),
    src: 'vex',
    kind: 'perf.tabcost',
    data: {
      windowMs: 300000,
      spanMs: 120000,
      totalCpuSec: 48,
      cpuMeasured: true,
      verdict: 'notable',
      top: [
        { kind: 'site', name: 'video.example.com', cpuPct: 62, cpuShare: 0.7, memMB: 700, tabs: 1 },
        { kind: 'private', cpuPct: 5, cpuShare: 0.05, memMB: 100, tabs: 0 }
      ]
    }
  }
  const dayFile = path.join(pcbbDir, `events-${written.toISOString().slice(0, 10)}.ndjson`)
  fs.appendFileSync(dayFile, JSON.stringify(fixture) + '\n')

  await page.locator('.sessions-row-head').first().click()
  await page.getByRole('region', { name: 'Lag incidents' }).waitFor()
  await page.locator('.lag-head').nth(0).click()
  await page.getByRole('button', { name: 'What else happened around then' }).first().click()
  await page.getByText('A browser tab on video.example.com was using about 62% of a core').first().waitFor({ timeout: 15000 })
  const near = await page.locator('.lag-near-list').first().innerText()
  console.log('neighbourhood:', near.replace(/\s+/g, ' '))
  check(/Possible cause/.test(near), 'the neighbourhood shows the browser tab as a possible cause')
  const pct = Number((/About (\d+)% sure/.exec(near) ?? [])[1])
  check(pct > 0 && pct <= 90, `its confidence is inside the existing caps (${pct}%)`)
  check(/averaged over 2 minutes/.test(near), 'the evidence says it is an average')
  check(/using about 62% of a core/.test(near), 'the timeline lists the perf.tabcost line in words')
  check(pageErrors.length === 0, `no page errors (${pageErrors.join('; ')})`)
  const after = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8'))
  check(after.version === sessionsVersion, 'sessions.json version is unchanged and holds no tab cause')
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
