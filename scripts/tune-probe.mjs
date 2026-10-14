// Drives the Auto-tune card in a real window and takes docs/screenshots/tune-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a throwaway
//    data folder. In safe mode every system change is only logged, so nothing on this PC is changed;
//    the reads (power plan, registry values, CPU layout) are real.
//  - Starts ONE dummy "game": a copy of PING.EXE named DemoTuneGame.exe in a temp folder, which the
//    demo profile points at. It is stopped by its exact PID after its live path is checked.
//  - Seeds autotune.json with SYNTHETIC learned results (made up here, printed as "fixture") so the
//    table has something to show. There is no FPS source in safe mode, so no real trial can be
//    measured here: the measurement itself is covered by the unit and simulation tests. What this
//    drives for real: the page, the IPC channels, the game start going through Auto-tune, the kept
//    tweak being applied through the advanced boost and its restore record, the overrides, pause,
//    reset and the stored file.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//
// Run: node scripts/tune-probe.mjs [--out <dir>] [--port 9361]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { endPidIfExe, stopDevApp } from './lib/probe-stop.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const argValue = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const outDir = argValue('--out') ?? path.join(root, 'docs', 'screenshots')
const port = Number(argValue('--port') ?? 9377)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-tune-probe-'))
const dummyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-tune-dummy-'))

const demo = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
demo.games[0].exe = 'DemoTuneGame.exe'
demo.games[0].name = 'Demo Shooter'
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(demo, null, 2))
const gameId = demo.games[0].id

// ---- synthetic learned state (FIXTURE) ------------------------------------------------------------
const stat = (low, avg, blocks, hoursAgo) => ({ at: new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString(), blocks, fps1Low: low, fpsAvg: avg })
const kept = {
  status: 'kept',
  on: { sessions: [stat(98, 141, 66, 40), stat(101, 144, 72, 30), stat(99, 142, 58, 20), stat(100, 143, 64, 10), stat(102, 145, 70, 5)] },
  off: { sessions: [stat(91, 140, 60, 38), stat(93, 141, 68, 28), stat(90, 139, 62, 18), stat(92, 141, 66, 8), stat(94, 142, 61, 3)] },
  failures: 0,
  reason: 'The gain is clear and above the 2% and 1 fps floor.',
  decidedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
  override: null,
  effect: { metric: 'fps1Low', diff: 7.8, diffPercent: 8.4, ci95: [4.9, 10.7], sessionsOn: 5, sessionsOff: 5, blocksOn: 330, blocksOff: 317 }
}
const dropped = {
  status: 'dropped',
  on: { sessions: [stat(92, 140, 60, 35), stat(91, 141, 64, 25), stat(93, 140, 62, 15), stat(92, 142, 58, 6)] },
  off: { sessions: [stat(92, 141, 61, 36), stat(92, 140, 63, 26), stat(91, 141, 59, 16), stat(93, 140, 65, 7)] },
  failures: 0,
  reason: 'No clear difference: the data rules out a gain of 2 fps or more (4 sessions on, 4 off): turned off for this game.',
  decidedAt: new Date(Date.now() - 4 * 3600 * 1000).toISOString(),
  override: null,
  effect: { metric: 'fps1Low', diff: 0.2, diffPercent: 0.2, ci95: [-1.1, 1.5], sessionsOn: 4, sessionsOff: 4, blocksOn: 244, blocksOff: 248 }
}
const testing = {
  status: 'testing',
  on: { sessions: [stat(92, 141, 40, 12), stat(94, 142, 36, 2)] },
  off: { sessions: [stat(91, 140, 44, 13), stat(92, 141, 38, 1), stat(90, 139, 41, 0.5)] },
  failures: 0,
  reason: null,
  decidedAt: null,
  override: null,
  effect: null
}
const autotune = {
  version: 1,
  paused: false,
  games: {
    [gameId]: {
      enabled: true,
      mode: 'single',
      resets: 0,
      seed: 1234567,
      minBlocks: 12,
      maxSessionsPerArm: 10,
      units: { 'power.minProcessor': kept, 'game.ecoQosOff': dropped, 'capture.gameDvrOff': testing },
      skipped: { 'game.cpuSetPCores': 'This CPU has only one core type.' },
      wasted: 2,
      log: [
        { at: new Date(Date.now() - 40 * 3600 * 1000).toISOString(), text: `Auto-tune is on for Demo Shooter. From the next time the game starts, GCC alternates tweaks on and off between play sessions and measures them.` },
        { at: new Date(Date.now() - 10 * 3600 * 1000).toISOString(), text: 'Processor minimum state 100% (on): counted 70 usable blocks (12 min of steady play). Thrown away: 90 warm-up seconds, 3 menu/idle blocks.' },
        { at: new Date(Date.now() - 4 * 3600 * 1000).toISOString(), text: 'Keep out of efficiency mode (EcoQoS): dropped, turned off for this game. No clear difference: the data rules out a gain of 2 fps or more (4 sessions on, 4 off): turned off for this game.' },
        { at: new Date(Date.now() - 2 * 3600 * 1000).toISOString(), text: 'Processor minimum state 100%: kept. +8.4% 1% low (+7.8 fps, 95% range +4.9 to +10.7 fps; 5 sessions / 330 blocks on, 5 sessions / 317 blocks off). The gain is clear and above the 2% and 1 fps floor.' }
      ]
    }
  }
}
fs.writeFileSync(path.join(dataDir, 'autotune.json'), JSON.stringify(autotune, null, 2))
console.log('fixture: autotune.json holds SYNTHETIC learned results (not measured on this PC)')

// ---- the dummy game ---------------------------------------------------------------------------------
const dummyExe = path.join(dummyDir, 'DemoTuneGame.exe')
fs.copyFileSync('C:\\Windows\\System32\\PING.EXE', dummyExe)
const dummy = spawn(dummyExe, ['-n', '2000', '127.0.0.1'], { windowsHide: true, stdio: 'ignore' })
console.log('started dummy game, PID', dummy.pid)

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
const pid = child.pid
console.log('started dev app (electron-vite), PID', pid, 'data folder', dataDir)
let log = ''
child.stdout.on('data', (d) => (log += d))
child.stderr.on('data', (d) => (log += d))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

function cleanup() {
  const d = endPidIfExe(dummy.pid, dummyExe)
  console.log('dummy game PID', dummy.pid, d.ended ? 'ended after its live path matched' : `not ended: ${d.reason}`)
  // node_modules is a junction to the main checkout: compare against the real folder the Electron binary lives in
  const real = fs.realpathSync(path.join(root, 'node_modules'))
  const res = stopDevApp({ pid, port, cli, dataDir, root: path.dirname(real) })
  console.log('dev app processes ended:', res.stopped.join(', ') || 'none', res.notKilled.length > 0 ? `NOT ended: ${res.notKilled.join(', ')}` : '')
}

let browser
try {
  let ws = null
  for (let i = 0; i < 240 && ws === null; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) ws = (await res.json()).webSocketDebuggerUrl
    } catch {
      await sleep(500)
    }
  }
  if (ws === null) throw new Error(`the app did not open the debugging port ${port} in time.\n${log.slice(-2000)}`)
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  let page = context.pages().find((p) => !p.url().includes('overlay'))
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = context.pages().find((p) => !p.url().includes('overlay'))
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 2600 })
  await page.waitForSelector('.nav-item', { timeout: 60000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  const shot = async (name, locator) => {
    await sleep(600)
    const file = path.join(outDir, `tune-${name}.png`)
    if (locator) await locator.screenshot({ path: file })
    else await page.screenshot({ path: file, fullPage: true })
    console.log('saved', path.relative(root, file))
  }

  await page.locator('nav .nav-item', { hasText: 'Boost' }).first().click()
  const card = page.getByRole('region', { name: 'Auto-tune for Demo Shooter' })
  await card.waitFor({ timeout: 60000 })
  // the game is detected by the process watcher every 2 s, and Auto-tune takes over the start
  await card.getByText(/This session is not a trial|This session:/).waitFor({ timeout: 60000 })

  const table = card.getByRole('table', { name: 'Auto-tune results' })
  const rows = await table.locator('tbody tr').count()
  check(rows === 8, `the table lists the 8 testable tweaks (saw ${rows})`)
  const tableText = await table.innerText()
  check(!/placebo|Trim background|Timer resolution|Fullscreen optimizations/i.test(tableText), 'no placebo or "stays after exit" tweak is in the table')
  check(/Keeping: \+8\.4% 1% low .*5 sessions \/ 330 blocks on, 5 sessions \/ 317 blocks off/.test(tableText.replace(/\s+/g, ' ')), 'a kept tweak shows its percentage together with sample sizes')
  check(/Dropped: No clear difference/.test(tableText), 'a dropped tweak shows its reason')
  check(/Testing: 2 sessions on \(76 blocks\), 3 off \(123 blocks\)/.test(tableText.replace(/\s+/g, ' ')), 'a tweak under test shows sessions and blocks collected')
  console.log('state badge:', (await card.locator('.badge-text').allInnerTexts()).join(' | '))
  check(/Learning 2\/7 tweaks/.test(await card.innerText()), 'the state reads "Learning 2/7 tweaks" (the one that cannot be tested on this PC is not counted)')
  const notice = await card.getByText(/This session is not a trial/).first().innerText()
  console.log('current session notice:', notice.replace(/\s+/g, ' '))
  console.log('card text:', (await card.innerText()).replace(/\s+/g, ' ').slice(0, 1500))
  check(/overlay is off/i.test(await card.innerText()),'with the overlay off the card says no trial is run and why')

  // Auto-tune handled the game start: the kept tweak went through the advanced boost (safe mode: logged, not done)
  const sessionFile = path.join(dataDir, 'boost2-session.json')
  for (let i = 0; i < 20 && !fs.existsSync(sessionFile); i++) await sleep(500)
  if (fs.existsSync(sessionFile)) {
    const rec = JSON.parse(fs.readFileSync(sessionFile, 'utf8'))
    const tweaks = [...new Set(rec.items.map((i) => i.tweak))]
    console.log('restore record tweaks:', tweaks.join(', '))
    check(tweaks.length === 1 && tweaks[0] === 'power.minProcessor', 'only the kept tweak was applied through the advanced boost, nothing under test and nothing dropped')
  } else {
    // this PC already has the kept value (e.g. minimum processor state is already 100%): nothing to change is not an error
    check(/Nothing to change/.test(await card.innerText()), 'the kept tweak was already in place on this PC: the card says nothing needed changing, no error')
  }
  await shot('card', card)

  // overrides
  await card.getByRole('button', { name: /^Always keep Processor minimum state 100% off$/ }).click()
  await card.getByText('Off (your choice).').waitFor({ timeout: 10000 })
  check(/Learning|Done/.test(await card.innerText()), 'a hand decision is shown as the owner\'s')
  await card.getByRole('button', { name: /^Always keep Processor minimum state 100% off$/ }).click()
  await card.getByText(/^Keeping: \+8\.4%/).first().waitFor({ timeout: 10000 })

  // pause, then back
  await card.getByRole('switch', { name: 'Pause auto-tuning (all games)' }).click()
  await card.getByText(/^Paused \(/).waitFor({ timeout: 10000 })
  await shot('paused', card)
  await card.getByRole('switch', { name: 'Pause auto-tuning (all games)' }).click()
  await card.getByText(/^Learning /).waitFor({ timeout: 10000 })

  // fast mode and back
  await card.getByRole('button', { name: 'Fast: whole Safe preset' }).click()
  await card.getByText('The whole Safe preset against nothing').waitFor({ timeout: 10000 })
  await shot('fast', card)
  await card.getByRole('button', { name: 'One tweak at a time' }).click()

  // apply what it learned
  await card.getByRole('button', { name: 'Apply what it learned now' }).click()
  await card.getByText(/(Saved what it learned as Demo Shooter's advanced boost choices|Applied what it learned to Demo Shooter now|What it learned is already in place for Demo Shooter)/).first().waitFor({ timeout: 15000 })
  await shot('applied', card)

  // the explanation and the caveat
  await card.getByText('How trials work, and how sure they can be').click()
  await card.getByText(/Frame rates are noisy/).waitFor({ timeout: 5000 })
  await shot('explained', card)

  // reset
  await card.getByRole('button', { name: 'Reset learned settings for this game' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Reset' }).click()
  await card.getByText(/Learning 0\/8 tweaks/).waitFor({ timeout: 10000 })
  await shot('reset', card)

  // the stored file: versioned, bounded
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'autotune.json'), 'utf8'))
  check(stored.version === 1 && stored.games[gameId].resets === 1, 'autotune.json is version 1 and records the reset')
  check(Object.keys(stored.games[gameId].units).length === 0 || stored.games[gameId].units['power.minProcessor'] !== undefined, 'the file is readable after the changes')
  check(pageErrors.length === 0, `no page errors (${pageErrors.join(' | ')})`)
  console.log('safe-mode log lines:', log.split(/\r?\n/).filter((l) => l.includes('[safe mode]')).length)
} catch (err) {
  console.error(String(err))
  console.error('app output tail:\n' + log.slice(-1500))
  process.exitCode = 1
} finally {
  await browser?.close().catch(() => undefined)
  cleanup()
}
