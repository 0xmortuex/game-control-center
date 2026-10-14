/* global document, window */
// Drives the Sessions page and the quick-action strip in a real window and takes
// docs/screenshots/sessions-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a
//    throwaway data folder. Safe mode: no gamma, boost, helper or global hotkey is really changed.
//  - The "games" are stand-ins: copies of node.exe named gccsessionprobe1.exe / ...2.exe (names
//    no real program has), started by this script and stopped by their exact PID.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input. It
//    never opens the Microphone page and never clicks the microphone action (that would start
//    the owner's engine file).
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Closes what it started by its exact PID (and that process's own children).
//
// Run: node scripts/sessions-probe.mjs [--out <dir>] [--port 9351] [--skip-crash]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { stopLikeTaskkill } from './lib/probe-stop.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const argValue = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const outDir = argValue('--out') ?? path.join(root, 'docs', 'screenshots')
const port = Number(argValue('--port') ?? 9351)
const skipCrash = process.argv.includes('--skip-crash')
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-sessions-probe-'))
const dataDir = path.join(work, 'data')
const standInDir = path.join(work, 'standins')
const exportFile = path.join(work, 'exported-sessions.csv')
fs.mkdirSync(dataDir)
fs.mkdirSync(standInDir)

// Two probe games with names no real program has; the demo data's own games are removed so a real
// Roblox or VALORANT on this PC can never be matched.
const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
const game = (id, name, exe, over = {}) => ({
  id,
  name,
  exe,
  bypassProfileId: null,
  boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
  gammaPreset: 'off',
  overlay: false,
  ...over
})
data.games = [game('probe-one', 'Probe Shooter', 'gccsessionprobe1.exe', { gammaPreset: 'light', overlay: true }), game('probe-two', 'Probe, "Racer"', 'gccsessionprobe2.exe')]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(data, null, 2))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}
function killTree(pid) {
  // /T = this PID and what it started; nothing is selected by name.
  const r = stopLikeTaskkill(pid, { port, dataDir, root })
  console.log('stopped PID', pid, (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] ?? '')
}
const isAlive = (p) => {
  try {
    process.kill(p, 0)
    return true
  } catch {
    return false
  }
}

const standIns = new Set()
function startStandIn(exeName) {
  const file = path.join(standInDir, exeName)
  if (!fs.existsSync(file)) fs.copyFileSync(process.execPath, file)
  const child = spawn(file, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore', windowsHide: true })
  standIns.add(child.pid)
  console.log('started stand-in', exeName, 'PID', child.pid)
  return child.pid
}
function stopStandIn(pid) {
  killTree(pid)
  standIns.delete(pid)
}

const appPids = new Set()
async function launch() {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_SESSIONS_EXPORT_FILE: exportFile }
  delete env.ELECTRON_RENDERER_URL
  const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
  const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  appPids.add(child.pid)
  console.log('started dev app, PID', child.pid, 'data folder', dataDir)
  let log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  let ws = null
  for (let i = 0; i < 120 && ws === null; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) ws = (await res.json()).webSocketDebuggerUrl
    } catch {
      await sleep(500)
    }
  }
  if (ws === null) throw new Error(`the app did not open the debugging port ${port} in time.\n${log.slice(-2000)}`)
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  let page = context.pages().find((p) => !p.url().includes('overlay') && !p.url().includes('crosshair') && !p.url().includes('sounds'))
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = context.pages().find((p) => !p.url().includes('overlay') && !p.url().includes('crosshair') && !p.url().includes('sounds'))
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  return { pid: child.pid, browser, page, pageErrors, log: () => log }
}

let app = null
const shot = async (page, name, locator) => {
  await sleep(400)
  const file = path.join(outDir, `sessions-${name}.png`)
  if (locator) await locator.screenshot({ path: file })
  else await page.screenshot({ path: file })
  console.log('saved', path.relative(root, file))
}
const gotoPage = async (page, label) => {
  await page.locator('nav .nav-item', { hasText: label }).first().click()
  await sleep(300)
}
const quick = (page, label) => page.locator('.quick-item', { has: page.locator('.quick-label', { hasText: new RegExp(`^${label}$`) }) })
/** Wait until the strip item for `label` shows `text`; on timeout say what it shows instead. */
const waitItem = async (page, label, text) => {
  try {
    await page.waitForFunction(([l, x]) => [...document.querySelectorAll('.quick-item')].some((n) => n.querySelector('.quick-label')?.textContent === l && new RegExp(x).test(n.innerText)), [label, text], { timeout: 8000 })
  } catch (cause) {
    const now = await page.locator('.quick-item', { has: page.locator('.quick-label', { hasText: new RegExp(`^${label}$`) }) }).innerText()
    throw new Error(`"${label}" did not show /${text}/ within 8 s; it shows: ${JSON.stringify(now)}; toasts: ${JSON.stringify(await page.locator(".toasts").innerText())}`, { cause })
  }
}
const rowsText = async (page) => (await page.locator('.sessions-row-head').allInnerTexts()).map((t) => t.replace(/\s+/g, ' '))

try {
  app = await launch()
  const { page } = app

  // ---- the quick strip (Dashboard) --------------------------------------------------------------
  await gotoPage(page, 'Dashboard')
  await page.waitForSelector('.quick-item', { timeout: 15000 })
  const labels = await page.locator('.quick-label').allInnerTexts()
  console.log('quick actions:', labels.join(' | '))
  for (const l of ['Bypass', 'Restore boost', 'Gamma light', 'Crosshair', 'Overlay', 'Stop all sounds']) check(labels.includes(l), `the strip has "${l}"`)
  console.log('microphone action shown:', labels.includes('Microphone'), '(only when the engine file exists on this PC)')

  const bypass = quick(page, 'Bypass')
  check(await bypass.getByRole('button').first().isDisabled(), 'Bypass start is disabled in safe mode')
  // The owner's own winws (a Zapret task) may be running on this PC: then the reason is that one.
  check(/Safe mode|outside the app/.test(await bypass.innerText()), 'and it says why (safe mode, or a winws started outside the app)')
  const boost = quick(page, 'Restore boost')
  check(await boost.getByRole('button').first().isDisabled(), 'Restore boost is disabled while no boost is active')
  check(/No boost is active/.test(await boost.innerText()), 'and it says why')
  await shot(page, 'quick-strip', page.locator('.quick-strip'))

  // Gamma: the button toggles, the state text follows, the Dashboard card agrees.
  const gamma = quick(page, 'Gamma light')
  check(/Off/.test(await gamma.innerText()), 'gamma starts Off')
  await gamma.getByRole('button', { name: 'Turn on' }).click()
  await waitItem(page, 'Gamma light', 'Light')
  check(true, 'gamma strip button turns the gamma light on (state text now "Light")')
  await gamma.getByRole('button', { name: 'Turn off' }).click()
  await page.waitForFunction(() => [...document.querySelectorAll('.quick-item')].some((n) => n.innerText.includes('Gamma light') && /\bOff\b/.test(n.innerText)), null, { timeout: 8000 })
  check(true, 'and off again')

  const overlay = quick(page, 'Overlay')
  await overlay.getByRole('button', { name: 'Show' }).click()
  await waitItem(page, 'Overlay', 'Showing')
  check(true, 'the overlay button shows the overlay')
  await overlay.getByRole('button', { name: 'Hide' }).click()
  await waitItem(page, 'Overlay', 'Hidden')

  // A default crosshair is needed for the toggle (without one it says so, in words).
  await page.evaluate(async () => {
    const d = await window.gcc.invoke('data:get')
    await window.gcc.invoke('settings:update', { crosshair: { ...d.settings.crosshair, defaultPresetId: 'stock-ring-white' } })
  })
  const crosshair = quick(page, 'Crosshair')
  await crosshair.getByRole('button', { name: 'Show' }).click()
  await waitItem(page, 'Crosshair', 'Showing')
  check(true, 'the crosshair button shows the crosshair')
  await crosshair.getByRole('button', { name: 'Hide' }).click()
  await waitItem(page, 'Crosshair', 'Hidden')

  // ---- Settings: the new hotkeys follow the rules ------------------------------------------------
  await gotoPage(page, 'Settings')
  await page.getByText('Bypass start / stop').waitFor()
  const bypassKey = page.getByRole('button', { name: /Bypass start \/ stop hotkey/ })
  const press = async (button, combo) => {
    await button.click()
    await page.keyboard.press(combo)
    await sleep(500)
  }
  await press(bypassKey, 'Control+C') // reserved: "copy" in every program
  check(/copy/i.test(await page.locator('.toasts').innerText()), 'Ctrl+C is refused with the reason (copy in every program)')
  await page.locator('.toast .btn').first().click().catch(() => undefined)
  await press(bypassKey, 'Control+Shift+O') // the overlay's key
  check(/overlay hotkey/.test(await page.locator('.toasts').innerText()), 'the overlay hotkey is refused, naming it')
  await press(bypassKey, 'Alt+Shift+B')
  check(/Alt \+ Shift \+ B/.test(await bypassKey.innerText()), 'a free key is saved and shown')
  check(/Hotkeys are off in safe mode/.test(await page.locator('.card', { hasText: 'Hotkeys' }).first().innerText()), 'safe mode says per key that it is not registered')
  const micKey = page.getByRole('button', { name: /Microphone start \/ stop hotkey/ })
  await press(micKey, 'Alt+Shift+B') // same as the bypass key
  check(/"Bypass" quick action/.test(await page.locator('.toasts').innerText()), 'a key another quick action holds is refused, naming it')
  const savedQuick = JSON.parse(fs.readFileSync(path.join(dataDir, 'quick.json'), 'utf8'))
  check(savedQuick.version === 1 && savedQuick.hotkeys.bypass === 'Alt+Shift+B' && savedQuick.hotkeys.mic === null, 'quick.json holds exactly the one accepted key')
  await shot(page, 'settings-hotkeys', page.locator('.card', { hasText: 'Bypass start / stop' }).first())

  // ---- sessions: one game, with what was on ----------------------------------------------------
  await gotoPage(page, 'Sessions')
  await page.getByText('No finished sessions yet.').waitFor({ timeout: 10000 })
  await shot(page, 'empty')
  const one = startStandIn('gccsessionprobe1.exe')
  await page.getByText('Playing now').waitFor({ timeout: 20000 })
  check(/Probe Shooter/.test(await page.locator('.card', { hasText: 'Playing now' }).innerText()), 'a running game shows under "Playing now"')
  await sleep(2500)
  const activeFile = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8'))
  check(activeFile.version === 1 && activeFile.active.length === 1 && activeFile.active[0].gameId === 'probe-one', 'sessions.json already holds the running session (for crash recovery)')
  check(activeFile.active[0].applied.gamma === 'light' && activeFile.active[0].applied.overlay === true, 'it recorded gamma light and the overlay as on')
  await sleep(3000)
  stopStandIn(one)
  await page.waitForSelector('.sessions-row', { timeout: 20000 })
  let rows = await rowsText(page)
  console.log('history:', rows)
  check(rows.length === 1 && /Probe Shooter/.test(rows[0]) && /Gamma, Overlay/.test(rows[0]) && /Restored cleanly/.test(rows[0]), 'one finished session: gamma and overlay, restored cleanly')
  await page.locator('.sessions-row-head').first().click()
  const detail = await page.locator('.sessions-detail').innerText()
  check(/What was on/.test(detail) && /Gamma light: light/.test(detail) && /Overlay/.test(detail), 'the detail lists what was on')
  await shot(page, 'detail', page.locator('main.content'))
  // The dashboard says gamma is off again after the game: it was put back.
  await gotoPage(page, 'Dashboard')
  check(/Off/.test(await quick(page, 'Gamma light').innerText()), 'after the game exits the gamma is Off again')
  await gotoPage(page, 'Sessions')

  // ---- a second game alone (nothing applied for it) ---------------------------------------------
  const solo = startStandIn('gccsessionprobe2.exe')
  await page.getByText('Playing now').waitFor({ timeout: 20000 })
  await sleep(5000)
  stopStandIn(solo)
  await page.waitForFunction(() => document.querySelectorAll('.sessions-row').length === 2, null, { timeout: 20000 })
  rows = await rowsText(page)
  check(rows.length === 2 && /Probe, "Racer".*Nothing applied.*Restored cleanly/.test(rows[0]), 'a game with nothing configured is recorded as "Nothing applied"')

  // ---- two games at once --------------------------------------------------------------------------
  const a = startStandIn('gccsessionprobe1.exe')
  await sleep(2500)
  const b = startStandIn('gccsessionprobe2.exe')
  await page.waitForFunction(() => (document.querySelector('.card')?.parentElement?.innerText ?? '').includes('Playing now') && document.body.innerText.includes('Probe, "Racer"'), null, { timeout: 20000 })
  await sleep(2500)
  const activeBoth = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).active.map((s) => s.gameId).sort()
  check(JSON.stringify(activeBoth) === JSON.stringify(['probe-one', 'probe-two']), 'two games running at once are two active sessions')
  stopStandIn(a)
  await sleep(3000)
  stopStandIn(b)
  await page.waitForFunction(() => document.querySelectorAll('.sessions-row').length === 4, null, { timeout: 20000 })
  rows = await rowsText(page)
  check(rows.length === 4, 'four finished sessions now')
  const totals = await page.locator('.sessions-table tbody tr').allInnerTexts()
  console.log('totals:', totals.map((t) => t.replace(/\s+/g, ' ')))
  check(totals.length === 2, 'per-game totals list both games')
  check(totals.every((r) => !/ 0 s 0 s /.test(r.replace(/s+/g, ' '))), 'no game shows 0 s for this week while it has sessions')
  await shot(page, 'page', page.locator('main.content'))

  // ---- filters ------------------------------------------------------------------------------------
  await page.selectOption('#sess-game', 'probe-two')
  await page.waitForFunction(() => document.querySelectorAll('.sessions-row').length === 2, null, { timeout: 5000 })
  check(true, 'the game filter narrows the list to that game (2 of 4)')
  await page.selectOption('#sess-game', '')
  await page.selectOption('#sess-has', 'overlay')
  await page.waitForFunction(() => document.querySelectorAll('.sessions-row').length === 3, null, { timeout: 5000 })
  check(true, 'the "what was on: overlay" filter keeps the three sessions with the overlay (not the Racer-alone one)')
  await page.selectOption('#sess-has', '')
  await page.selectOption('#sess-restore', 'problems')
  await page.getByText('No session matches these filters.').waitFor({ timeout: 5000 })
  check(true, 'no session needed a restore review, so the problems filter is empty and says so')
  await page.getByRole('button', { name: 'Clear filters' }).click()
  await page.waitForFunction(() => document.querySelectorAll('.sessions-row').length === 4, null, { timeout: 5000 })

  // ---- export -------------------------------------------------------------------------------------
  await page.getByRole('button', { name: 'Export as CSV' }).click()
  await page.getByText('The history was written to').waitFor({ timeout: 10000 })
  const csv = fs.readFileSync(exportFile, 'utf8')
  console.log(csv.split('\r\n').slice(0, 4).join('\n'))
  check(csv.charCodeAt(0) === 0xfeff && csv.split('\r\n')[0].includes('Duration (seconds)'), 'the CSV has a byte-order mark and the header')
  check(csv.includes('"Probe, ""Racer"""'), 'a comma and quotes in a game name are escaped')
  check(csv.trim().split('\r\n').length === 5, 'one row per session plus the header')

  // ---- the crash: the app is killed while a game runs ------------------------------------------
  if (!skipCrash) {
    const c = startStandIn('gccsessionprobe1.exe')
    await page.getByText('Playing now').waitFor({ timeout: 20000 })
    console.log('waiting 65 s for one heartbeat ...')
    await sleep(65000)
    const hb = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).active[0]
    const seenSec = Math.round((Date.parse(hb.lastSeenAt) - Date.parse(hb.startedAt)) / 1000)
    check(seenSec >= 1, `the heartbeat moved the last-seen time forward (${seenSec} s after the start)`)
    const expectedText = seenSec >= 60 ? `${Math.floor(seenSec / 60)} min` : `${seenSec} s`
    console.log('killing the app (a crash) by PID', app.pid)
    killTree(app.pid)
    appPids.delete(app.pid)
    await app.browser.close().catch(() => undefined)
    stopStandIn(c)
    await sleep(2000)
    app = await launch()
    await gotoPage(app.page, 'Sessions')
    await app.page.waitForSelector('.sessions-row', { timeout: 20000 })
    rows = await rowsText(app.page)
    console.log('after restart:', rows[0])
    check(/Recovered at next start/.test(rows[0]), 'the next start closed it as "Recovered at next start"')
    check(rows[0].includes(` ${expectedText} `), `with the length the last heartbeat saw (${expectedText})`)
    await app.page.locator('.sessions-row-head').first().click()
    check(/last time the app saw it running/.test(await app.page.locator('.sessions-detail').innerText()), 'the detail says the end is the last time the app saw it')
    await shot(app.page, 'recovered', app.page.locator('main.content'))
  }

  // ---- clear (with a confirmation) --------------------------------------------------------------
  const p2 = app.page
  await gotoPage(p2, 'Sessions')
  await p2.getByRole('button', { name: 'Clear history' }).click()
  const dlg = p2.getByRole('dialog')
  await dlg.waitFor()
  check(/cannot be undone/.test(await dlg.innerText()), 'clearing asks first and says it cannot be undone')
  await shot(p2, 'clear-confirm')
  await dlg.getByRole('button', { name: 'Keep it' }).click()
  check((await p2.locator('.sessions-row').count()) > 0, '"Keep it" keeps the history')
  await p2.getByRole('button', { name: 'Clear history' }).click()
  await p2.getByRole('dialog').getByRole('button', { name: /^Delete \d+ sessions$/ }).click()
  await p2.getByText('No finished sessions yet.').waitFor({ timeout: 10000 })
  check(JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).sessions.length === 0, 'after "Delete", sessions.json holds no sessions')

  // ---- light theme ----------------------------------------------------------------------------------
  await p2.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  await gotoPage(p2, 'Dashboard')
  await shot(p2, 'quick-strip-light', p2.locator('.quick-strip'))

  check(app.pageErrors.length === 0, `no page errors (${app.pageErrors.join('; ')})`)
  console.log('ALL CHECKS PASSED')
} catch (err) {
  console.error(String(err?.stack ?? err))
  process.exitCode = 1
} finally {
  for (const p of standIns) killTree(p)
  if (app?.browser) await app.browser.close().catch(() => undefined)
  for (const p of appPids) killTree(p)
  for (const p of [...appPids, ...standIns]) if (isAlive(p)) console.log('still alive:', p)
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  } catch (err) {
    console.log(`could not remove the throwaway folder ${work}: ${err.message}`)
  }
}
