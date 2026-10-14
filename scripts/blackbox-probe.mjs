/* global document, window */
// Drives the PC Black Box in a real window and takes docs/screenshots/blackbox-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1, a throwaway
//    data folder AND PCBB_DIR pointing at a throwaway folder: the owner's real
//    %LOCALAPPDATA%\PCBlackBox is never written (the script stats it before and after and says so).
//  - The "games" are stand-ins: copies of node.exe named gccblackboxprobe1.exe (a name no real
//    program has), started by this script and ended by exact PID after their live path is verified.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//
// Run: node scripts/blackbox-probe.mjs [--out <dir>] [--port 9361]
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
const port = Number(argValue('--port') ?? 9361)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-blackbox-probe-'))
const dataDir = path.join(work, 'data')
const standInDir = path.join(work, 'standins')
const pcbbDir = path.join(work, 'pcbb')
fs.mkdirSync(dataDir)
fs.mkdirSync(standInDir)

// What the real folder looks like now (read-only stat): it must be the same at the end.
const realDir = path.join(process.env.LOCALAPPDATA ?? '', 'PCBlackBox')
const realStat = () => {
  try {
    return fs
      .readdirSync(realDir)
      .map((n) => `${n}:${fs.statSync(path.join(realDir, n)).size}`)
      .join(',')
  } catch {
    return 'absent'
  }
}
const realBefore = realStat()

const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.games = [
  {
    id: 'bb-probe',
    name: 'Probe Shooter',
    exe: 'gccblackboxprobe1.exe',
    bypassProfileId: null,
    boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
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

const standIns = new Set()
function startStandIn() {
  const file = path.join(standInDir, 'gccblackboxprobe1.exe')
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
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, PCBB_DIR: pcbbDir }
  delete env.ELECTRON_RENDERER_URL
  const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
  const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  appPids.add(child.pid)
  console.log('started dev app, PID', child.pid, 'data folder', dataDir, 'black box folder', pcbbDir)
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
  await page.setViewportSize({ width: 1280, height: 1000 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  return { pid: child.pid, browser, page, pageErrors }
}

const eventsOnDisk = () => {
  const out = []
  if (!fs.existsSync(pcbbDir)) return out
  for (const f of fs.readdirSync(pcbbDir).filter((n) => /^events-.*\.ndjson$/.test(n))) {
    for (const line of fs.readFileSync(path.join(pcbbDir, f), 'utf8').split('\n')) if (line.trim() !== '') out.push(JSON.parse(line))
  }
  return out
}
const shot = async (page, name, locator) => {
  await sleep(400)
  const file = path.join(outDir, `blackbox-${name}.png`)
  if (locator) await locator.screenshot({ path: file })
  else await page.screenshot({ path: file })
  console.log('saved', path.relative(root, file))
}
const gotoPage = async (page, label) => {
  await page.locator('nav .nav-item', { hasText: label }).first().click()
  await sleep(300)
}

let app = null
try {
  app = await launch()
  const { page } = app

  // start-up baseline: the fingerprint is saved, no system.update yet
  await sleep(2000)
  check(fs.existsSync(path.join(pcbbDir, 'state-gcc.json')), 'start-up saved the OS/driver/version baseline in the throwaway Black Box folder')
  check(eventsOnDisk().filter((e) => e.kind === 'system.update').length === 0, 'and the first start records no system.update')

  // one game with gamma light and the overlay on
  await gotoPage(page, 'Sessions')
  await page.getByText('Timeline').first().waitFor({ timeout: 10000 })
  await page.getByText('Nothing recorded for this choice yet.').waitFor({ timeout: 10000 })
  await shot(page, 'timeline-empty', page.locator('.card', { hasText: 'Timeline' }).last())
  const one = startStandIn()
  await page.getByText('Playing now').waitFor({ timeout: 20000 })
  await sleep(3500)
  stopStandIn(one)
  await page.waitForSelector('.sessions-row', { timeout: 20000 })
  await sleep(1500)

  const events = eventsOnDisk()
  console.log(
    'events on disk:',
    events.map((e) => `${e.kind}${e.game ? `(${e.game})` : ''}`)
  )
  const sessions = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8'))
  const rec = sessions.sessions[0]
  const start = events.find((e) => e.kind === 'game.start')
  const stop = events.find((e) => e.kind === 'game.stop')
  check(start?.ref?.file === 'sessions.json' && start.ref.id === rec.id && start.src === 'gcc', 'game.start points at the session in sessions.json')
  check(stop?.ref?.id === rec.id && stop.data.restore === 'clean' && stop.data.durationMs === rec.durationMs, 'game.stop points at the same session and carries its duration')
  check(!JSON.stringify(stop).includes('summary') && !JSON.stringify(stop).includes('bottleneck'), 'the stop line copies no frame summary or verdict')
  const applies = events.filter((e) => e.kind === 'boost.apply')
  const restores = events.filter((e) => e.kind === 'boost.restore')
  check(applies.length > 0 && restores.length > 0, `changes were recorded (${applies.length} applied, ${restores.length} put back)`)
  const journal = JSON.parse(fs.readFileSync(path.join(dataDir, 'journal.json'), 'utf8'))
  check(applies.every((e) => e.ref.file === 'journal.json' && journal.entries.some((j) => j.id === e.ref.id)), 'every boost.apply points at a real journal.json entry')
  check(events.every((e) => Buffer.byteLength(JSON.stringify(e)) < 4096), 'every line is under 4 KB')

  // the Timeline shows it, newest first, with working links
  await page.waitForFunction(() => document.querySelectorAll('.bb-item').length >= 3, null, { timeout: 15000 })
  const items = await page.locator('.bb-item').allInnerTexts()
  console.log('timeline:', items.map((t) => t.replace(/\s+/g, ' ').slice(0, 90)))
  check(/Probe Shooter ended/.test(items[0] ?? ''), 'the newest item is the game ending')
  await shot(page, 'timeline', page.locator('.card', { hasText: 'Timeline' }).last())
  await page.getByRole('button', { name: 'Show this session' }).first().click()
  await page.waitForSelector('.sessions-detail', { timeout: 5000 })
  check(true, '"Show this session" opens that session row')
  await page.selectOption('#bb-kind', 'game.stop')
  await page.waitForFunction(() => document.querySelectorAll('.bb-item').length === 1, null, { timeout: 5000 })
  check(true, 'the kind filter narrows the timeline')
  await page.selectOption('#bb-kind', '')

  // Settings: the card, off stops recording, on again
  await gotoPage(page, 'Settings')
  const card = page.locator('.card', { hasText: 'PC Black Box' }).first()
  await card.waitFor()
  await shot(page, 'settings', card)
  const before = eventsOnDisk().length
  await card.getByRole('switch', { name: 'Record the timeline' }).click()
  await page.waitForFunction(() => document.querySelector('[role=switch][aria-label="Record the timeline"]')?.getAttribute('aria-checked') === 'false', null, { timeout: 5000 })
  check(JSON.parse(fs.readFileSync(path.join(dataDir, 'blackbox.json'), 'utf8')).enabled === false, 'blackbox.json says off')
  const two = startStandIn()
  await page.waitForFunction(() => true)
  await sleep(6000)
  stopStandIn(two)
  await sleep(2500)
  check(eventsOnDisk().length === before, 'with the switch off a whole game session adds no events')
  await card.getByRole('switch', { name: 'Record the timeline' }).click()
  await page.waitForFunction(() => document.querySelector('[role=switch][aria-label="Record the timeline"]')?.getAttribute('aria-checked') === 'true', null, { timeout: 5000 })

  // retention choice persists
  await card.locator('#bb-days').selectOption('30')
  await sleep(500)
  check(JSON.parse(fs.readFileSync(path.join(dataDir, 'blackbox.json'), 'utf8')).retentionDays === 30, 'the retention choice is saved')

  // Doctor row
  const report = await page.evaluate(() => window.gcc.invoke('doctor:run'))
  const row = report.checks.find((c) => c.id === 'blackbox')
  console.log('doctor row:', row)
  check(row && row.status === 'pass' && /day file/.test(row.detail), 'the Doctor has a PC Black Box row')

  // clear, with a confirmation
  await card.getByRole('button', { name: 'Clear the Black Box' }).click()
  const dlg = page.getByRole('dialog')
  await dlg.waitFor()
  await shot(page, 'clear-confirm')
  await dlg.getByRole('button', { name: 'Keep it' }).click()
  check(eventsOnDisk().length > 0, '"Keep it" keeps the events')
  await card.getByRole('button', { name: 'Clear the Black Box' }).click()
  await page.getByRole('dialog').getByRole('button', { name: /^Delete \d+ day file/ }).click()
  await page.waitForFunction(() => !document.querySelector('[role=dialog]'), null, { timeout: 5000 })
  check(eventsOnDisk().length === 0, 'after Delete the folder holds no event files')
  check(JSON.parse(fs.readFileSync(path.join(dataDir, 'blackbox.json'), 'utf8')).retentionDays === 30, 'the settings stay')
  check(fs.existsSync(path.join(dataDir, 'sessions.json')) && JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).sessions.length >= 1, 'the play history is untouched')

  // light theme timeline
  await gotoPage(page, 'Sessions')
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  await sleep(300)
  await shot(page, 'timeline-light', page.locator('.card', { hasText: 'Timeline' }).last())

  check(app.pageErrors.length === 0, `no page errors (${app.pageErrors.join('; ')})`)
  check(realStat() === realBefore, `the real %LOCALAPPDATA%\\PCBlackBox was not touched (${realBefore})`)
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
