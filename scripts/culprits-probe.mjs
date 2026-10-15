/* global document */
// Drives the Culprits card on the Sessions page in a real window and takes
// docs/screenshots/culprits-{dark,light}.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a
//    throwaway data folder. sessions.json is written by this script (no game is started): eight
//    sessions with twelve lag events (Windows Update, a browser, a disk stall, one unexplained,
//    one from a helper this app starts, one with an odd program name).
//  - The Markdown save dialog is replaced in safe mode by GCC_DOCTOR_DIR (a throwaway folder).
//  - A second run with only three sessions with events checks the "not enough data yet" state.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Ends only the processes it started, through scripts/lib/probe-stop.mjs.
//
// Run: node scripts/culprits-probe.mjs [--out <dir>] [--port 9588]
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
const basePort = Number(argValue('--port') ?? 9588)
fs.mkdirSync(outDir, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

const series = Array.from({ length: 16 }, () => 10)
function incident(id, at, cause, suspect, verdict = 'dominant') {
  return {
    id,
    at: at.toISOString(),
    kind: 'frametime',
    value: 90,
    normal: 14,
    seconds: 1,
    verdict,
    headline: 'A long frame',
    details: [],
    causes: cause ? [{ kind: cause, score: 0.8, text: 'Reading moved' }] : [],
    suspects: suspect ? [{ name: suspect.name, what: suspect.what, share: 40 }] : [],
    suggestion: null,
    timeline: { startOffset: -10, frametimeMs: series, fps: series, pingMs: series, cpu: series, gpu: series, disk: series }
  }
}

function at(daysAgo, hour, minute) {
  const d = new Date()
  d.setDate(d.getDate() - daysAgo)
  d.setHours(hour, minute, 0, 0)
  return d
}

function mkSession(id, game, gameId, exe, daysAgo, hour, incidents) {
  const start = at(daysAgo, hour, 0)
  const end = new Date(start.getTime() + 60 * 60000)
  return {
    id,
    gameId,
    gameName: game,
    exe,
    startedAt: start.toISOString(),
    endedAt: end.toISOString(),
    durationMs: 3_600_000,
    applied: { bypass: null, boost: false, gamma: null, crosshair: false, overlay: true },
    restore: 'clean',
    endReason: 'game-exited',
    problems: [],
    notes: [],
    clockWarning: false,
    summary: { frames: 100000, avgFps: 120, low1Fps: 80, low01Fps: 60, spikes: 2, maxFrametimeMs: 30, avgCpuLoad: 40, avgGpuLoad: 90 },
    incidents
  }
}

const UPDATE = { name: 'TiWorker', what: 'cpu' }
const CHROME = { name: 'chrome', what: 'cpu' }
const SHOOTER = ['Probe Shooter', 'probe-shooter', 'gccculpritprobe1.exe']
const RACER = ['Probe Racer', 'probe-racer', 'gccculpritprobe2.exe']

function fullSessions() {
  return [
    mkSession('c1', ...SHOOTER, 1, 20, [incident('i1', at(1, 20, 10), 'cpu-process', UPDATE), incident('i2', at(1, 20, 40), 'cpu-process', UPDATE)]),
    mkSession('c2', ...SHOOTER, 2, 21, [incident('i3', at(2, 21, 5), 'cpu-process', UPDATE), incident('i4', at(2, 21, 30), 'cpu-process', UPDATE)]),
    mkSession('c3', ...RACER, 3, 20, [incident('i5', at(3, 20, 20), 'cpu-process', UPDATE), incident('i6', at(3, 21, 0), 'cpu-process', UPDATE)]),
    mkSession('c4', ...SHOOTER, 4, 14, [incident('i7', at(4, 14, 5), 'cpu-process', CHROME), incident('i8', at(4, 14, 30), 'cpu-process', CHROME)]),
    mkSession('c5', ...RACER, 5, 15, [incident('i9', at(5, 15, 5), 'cpu-process', CHROME), incident('i10', at(5, 15, 15), 'disk', null)]),
    mkSession('c6', ...SHOOTER, 6, 22, [incident('i11', at(6, 22, 5), null, null, 'nothing-obvious')]),
    mkSession('c7', ...RACER, 7, 19, [incident('i12', at(7, 19, 5), 'cpu-process', { name: 'winws', what: 'cpu' }), incident('i13', at(7, 19, 25), 'cpu-process', { name: 'C:\\Users\\Someone\\evil;x.exe', what: 'cpu' })]),
    mkSession('c8', ...RACER, 8, 12, [])
  ]
}

async function run(label, sessions, port, body) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-culprits-probe-'))
  const dataDir = path.join(work, 'data')
  const exportDir = path.join(work, 'export')
  fs.mkdirSync(dataDir)
  fs.mkdirSync(exportDir)
  const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
  data.games = [SHOOTER, RACER].map(([name, id, exe]) => ({
    id,
    name,
    exe,
    bypassProfileId: null,
    boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
    gammaPreset: 'off',
    overlay: false
  }))
  fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(data, null, 2))
  const sessionsFile = JSON.stringify({ version: 5, sessions, active: [], lag: { enabled: true, sensitivity: 'normal' } }, null, 2)
  fs.writeFileSync(path.join(dataDir, 'sessions.json'), sessionsFile)

  const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
  let devPid = null
  let browser = null
  try {
    const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_DOCTOR_DIR: exportDir }
    delete env.ELECTRON_RENDERER_URL
    const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    devPid = child.pid
    console.log(`[${label}] started dev app, PID`, devPid, 'port', port, 'data folder', dataDir)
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
    await page.waitForSelector('.nav-item', { timeout: 30000 })
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(e.message))
    await page.locator('nav .nav-item', { hasText: 'Sessions' }).first().click()
    const card = page.locator('section.card', { has: page.locator('h2', { hasText: 'Culprits' }) })
    await card.waitFor({ timeout: 30000 })
    await card.scrollIntoViewIfNeeded()
    await body({ page, card, exportDir, dataDir, sessionsFile })
    check(pageErrors.length === 0, `[${label}] no page errors (${pageErrors.join('; ')})`)
  } finally {
    if (browser) await browser.close().catch(() => undefined)
    if (devPid !== null) stopDevApp({ pid: devPid, port, cli, dataDir, root })
    try {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
    } catch (err) {
      console.log(`could not remove the throwaway folder ${work}: ${err.message}`)
    }
  }
}

try {
  await run('full', fullSessions(), basePort, async ({ page, card, exportDir, dataDir, sessionsFile }) => {
    const shot = async (name) => {
      await sleep(400)
      const file = path.join(outDir, `culprits-${name}.png`)
      await card.screenshot({ path: file })
      console.log('saved', path.relative(root, file))
    }
    const rows = await card.locator('.culprit-row').allInnerTexts()
    check(rows.length === 4, `four culprits are listed (${rows.length}): ${rows.map((r) => r.split('\n')[0]).join(' | ')}`)
    const first = rows[0]
    check(/TiWorker\.exe/.test(first) && /ranked first in 6 of 13 lag events/.test(first.replace(/\s+/g, ' ')), `Windows Update ranks first with 6 of 13 (${first.replace(/\s+/g, ' ')})`)
    check(/mostly between 20:00 and 22:00/.test(first), 'its typical time is 20:00 to 22:00')
    check(/Probe Shooter \(4\)/.test(first) && /Probe Racer \(2\)/.test(first), 'the games it coincided with are named')
    check(/Windows Update ran during the game/.test(first), 'text advice for Windows Update')
    check((await card.locator('.culprit-row').first().getByRole('button').count()) === 0, 'Windows Update has no link button')
    const text = await card.innerText()
    check(/chrome\.exe/.test(text), 'the browser is listed')
    check(!/winws/i.test(text), 'a helper this app starts is not listed')
    check(/had no program or cause that ranked first/.test(text), 'unexplained events are counted')
    check(!/Someone|evil|[A-Z]:\\/.test(text), 'no path or user name on screen')
    check(/A program \(name hidden\)/.test(text), 'an odd program name is shown masked')
    check(/not proof/.test(text), 'the counts-only note is shown')
    await shot('dark')

    // the chrome row links to an existing page
    const chromeRow = card.locator('.culprit-row', { hasText: 'chrome.exe' })
    const linkBtn = chromeRow.getByRole('button', { name: 'Open Game boost' })
    check((await linkBtn.count()) === 1, 'the browser row offers Open Game boost')

    // export
    await card.getByRole('button', { name: 'Save as Markdown' }).click()
    await card.getByText('Saved', { exact: true }).waitFor({ timeout: 15000 })
    const files = fs.readdirSync(exportDir).filter((f) => f.endsWith('.md'))
    check(files.length === 1, `one Markdown file was written (${files.join(', ')})`)
    const md = fs.readFileSync(path.join(exportDir, files[0]), 'utf8')
    check(/TiWorker\.exe ranked first in 6 of 13/.test(md) && /not proof/.test(md), 'the Markdown has the leaderboard')
    check(!/Someone|evil|[A-Za-z]:\\|gccculpritprobe/.test(md), 'the Markdown has no path, user name or program file')
    check(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8') === sessionsFile, 'sessions.json was not changed (read-only)')

    // light theme
    await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
    await card.scrollIntoViewIfNeeded()
    await shot('light')

    // the link opens the existing page
    await linkBtn.click()
    await page.locator('h1', { hasText: 'Game boost' }).first().waitFor({ timeout: 15000 })
    console.log('ok: Open Game boost opened the Game boost page')
  })

  await run('few', fullSessions().slice(0, 3), basePort + 1, async ({ card }) => {
    const text = await card.innerText()
    check(/Not enough data yet/.test(text), 'with only 3 sessions with events it says not enough data yet')
    check((await card.locator('.culprit-row').count()) === 0, 'no culprit rows are shown')
    check(await card.getByRole('button', { name: 'Save as Markdown' }).isDisabled(), 'the save button is disabled')
  })
  console.log('ALL CHECKS PASSED')
} catch (err) {
  console.error(String(err?.stack ?? err))
  process.exitCode = 1
}
