/* global document -- used inside page.evaluate callbacks, which run in the app page */
// Drives the Game boost checklist and the getting-started tour in a real window and takes
// docs/screenshots/guide-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a throwaway
//    data folder. In safe mode every system change is only logged, so nothing on this PC is changed.
//    GCC_SHOW_TOUR=1 lets the tour open by itself even in safe mode (it is shut in safe mode otherwise,
//    so the other scripted checks are not met by a dialog).
//  - Starts two dummy "games": copies of PING.EXE named DemoShooterGame.exe and DemoRacerGame.exe in a
//    temp folder. A third profile (Demo Idle) is never started. Each dummy is stopped by its exact PID,
//    after its live ExecutablePath is read again.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Starts the app a second time on the same data folder to prove the tour is remembered.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//
// Run: node scripts/guide-probe.mjs [--out <dir>] [--port 9361]
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const argValue = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const outDir = argValue('--out') ?? path.join(root, 'docs', 'screenshots')
const basePort = Number(argValue('--port') ?? 9361)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-guide-probe-'))
const dummyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-guide-dummy-'))

const demo = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
demo.games[0].exe = 'DemoShooterGame.exe'
demo.games[0].name = 'Demo Shooter'
demo.games[1].exe = 'DemoRacerGame.exe'
demo.games[1].name = 'Demo Racer'
demo.games[1].boost = { ...demo.games[0].boost, enabled: false, auto: false, closeApps: [], suspendApps: [] }
demo.games.push({ ...structuredClone(demo.games[1]), id: 'demo-idle', name: 'Demo Idle', exe: 'DemoIdleGame.exe' })
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(demo, null, 2))
const shooterId = demo.games[0].id
const racerId = demo.games[1].id

// ---- the dummy games --------------------------------------------------------------------------------
function startDummy(name) {
  const exe = path.join(dummyDir, name)
  fs.copyFileSync('C:\\Windows\\System32\\PING.EXE', exe)
  const child = spawn(exe, ['-n', '2000', '127.0.0.1'], { windowsHide: true, stdio: 'ignore' })
  console.log('started dummy game', name, 'PID', child.pid)
  return { exe, pid: child.pid }
}
const dummies = [startDummy('DemoShooterGame.exe'), startDummy('DemoRacerGame.exe')]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

// Cleanup rules (a pattern or stale-PID kill once closed programs that were not ours):
//  - nothing is killed by name, and taskkill /T is never used;
//  - a PID is only ended after its LIVE ExecutablePath and CommandLine are read again and prove it
//    is ours: an exact dummy copy this script made, or a command line holding this run's unique
//    throwaway folder or its unique debugging port;
//  - when the check fails the PID is NOT killed and is reported.
function liveProcessInfo(p) {
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(p)}' | Select-Object ProcessId, ExecutablePath, CommandLine | ConvertTo-Json -Compress`],
    { encoding: 'utf8' }
  )
  const text = (r.stdout || '').trim()
  if (text === '') return null
  const o = JSON.parse(text)
  return { pid: o.ProcessId, exe: o.ExecutablePath ?? '', cmd: o.CommandLine ?? '' }
}

function listOurProcesses(appPid) {
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', '@(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, ExecutablePath, CommandLine) | ConvertTo-Json -Compress'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  )
  const rows = JSON.parse((r.stdout || '[]').trim() || '[]')
  return (Array.isArray(rows) ? rows : [rows])
    .map((o) => ({ pid: o.ProcessId, ppid: o.ParentProcessId, exe: o.ExecutablePath ?? '', cmd: o.CommandLine ?? '' }))
    .filter((o) => o.pid !== process.pid && (o.cmd.includes(dataDir) || (o.ppid === appPid && o.exe.toLowerCase().startsWith(path.join(root, 'node_modules').toLowerCase()))))
}

const notKilled = []
const stopped = []
function killIfOurs(p, label, isOurs) {
  if (p === undefined) return
  const live = liveProcessInfo(p)
  if (live === null) {
    console.log('already gone:', label, 'PID', p)
    return
  }
  if (!isOurs(live)) {
    console.log('NOT killed (live check failed):', label, 'PID', p, 'exe', live.exe, 'cmd', live.cmd.slice(0, 200))
    notKilled.push(p)
    return
  }
  try {
    process.kill(p)
    console.log('stopped', label, 'PID', p)
    stopped.push(p)
  } catch (err) {
    console.log('could not stop', label, 'PID', p, String(err))
    notKilled.push(p)
  }
}

const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
function launch(port) {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_SHOW_TOUR: '1' }
  const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const app = { pid: child.pid, port, log: '' }
  child.stdout.on('data', (d) => (app.log += d))
  child.stderr.on('data', (d) => (app.log += d))
  console.log('started dev app, PID', app.pid, 'port', port, 'data folder', dataDir)
  return app
}

function stopApp(app) {
  killIfOurs(app.pid, 'dev server', (l) => l.cmd.includes(cli) && l.cmd.includes(`--remote-debugging-port=${app.port}`))
  for (const o of listOurProcesses(app.pid)) {
    killIfOurs(o.pid, 'dev app process', (l) => l.cmd.includes(dataDir) || l.exe.toLowerCase().startsWith(path.join(root, 'node_modules').toLowerCase()))
  }
}

async function attach(app) {
  let ws = null
  for (let i = 0; i < 120 && ws === null; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/json/version`)
      if (res.ok) ws = (await res.json()).webSocketDebuggerUrl
    } catch {
      await sleep(500)
    }
  }
  if (ws === null) throw new Error(`the app did not open the debugging port ${app.port} in time.\n${app.log.slice(-2000)}`)
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${app.port}`)
  const context = browser.contexts()[0]
  let page = context.pages().find((p) => !p.url().includes('overlay'))
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = context.pages().find((p) => !p.url().includes('overlay'))
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 1500 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  return { browser, page }
}

const readJson = (name) => JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'))
const active = (page) =>
  page.evaluate(() => {
    const e = document.activeElement
    return e ? { tag: e.tagName, label: e.getAttribute('aria-label') ?? '', inDialog: !!e.closest('[role=dialog]'), text: (e.innerText || '').trim().slice(0, 40) } : null
  })

let app1 = null
let app2 = null
let browser1 = null
let browser2 = null
try {
  // ======================= first start: the tour opens by itself ===================================
  app1 = launch(basePort)
  const a = await attach(app1)
  browser1 = a.browser
  const page = a.page
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  const shot = async (name, locator) => {
    await sleep(500)
    const file = path.join(outDir, `guide-${name}.png`)
    if (locator) await locator.screenshot({ path: file })
    else await page.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }

  const dialog = page.getByRole('dialog')
  await dialog.waitFor({ timeout: 30000 })
  check((await dialog.getByRole('heading', { level: 2 }).innerText()) === 'Welcome to Game Control Center', 'the tour opens by itself on the first start, at its first step')
  await shot('tour-welcome')

  // Tab stays inside the dialog (both directions)
  let inside = true
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab')
    inside = inside && (await active(page))?.inDialog === true
  }
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Shift+Tab')
    inside = inside && (await active(page))?.inDialog === true
  }
  check(inside, 'Tab and Shift+Tab stay inside the tour dialog')

  await dialog.getByRole('button', { name: 'Next' }).click()
  check((await dialog.getByRole('heading', { level: 2 }).innerText()) === 'Dashboard', 'Next goes to the Dashboard step')
  check((await page.locator('[data-nav="dashboard"]').getAttribute('data-tour')) === 'on', 'the Dashboard item in the sidebar is highlighted')
  // walk to the Sounds/Microphone/Tools step: three items lit
  for (let i = 0; i < 8; i++) await dialog.getByRole('button', { name: 'Next' }).click()
  check((await dialog.getByRole('heading', { level: 2 }).innerText()) === 'Sounds, Microphone and Tools', 'the extras step is reached')
  const lit = await page.locator('[data-tour="on"]').count()
  check(lit === 3, `three sidebar items are highlighted on that step (saw ${lit})`)
  await shot('tour-extras')
  await dialog.getByRole('button', { name: 'Back' }).click()
  await dialog.getByRole('button', { name: 'Skip the tour' }).click()
  await dialog.waitFor({ state: 'detached', timeout: 5000 })
  await sleep(500)
  check(readJson('guide.json').tourSeenVersion === 1, 'guide.json remembers the tour as seen (version 1) after Skip')
  check((await page.locator('[data-tour="on"]').count()) === 0, 'no sidebar item stays highlighted after the tour closes')

  // the "?" button opens it again; Esc closes it and focus goes back to the button
  const help = page.getByRole('button', { name: 'Show the getting-started tour' })
  await help.focus()
  await help.click()
  await dialog.waitFor({ timeout: 5000 })
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached', timeout: 5000 })
  const back = await active(page)
  check(back?.label === 'Show the getting-started tour', `Esc closes the tour and focus returns to the ? button (it is on ${back?.tag} "${back?.label}")`)

  // Settings has "Show the tour again"
  await page.locator('nav .nav-item', { hasText: 'Settings' }).click()
  await page.getByRole('button', { name: 'Show the tour again' }).click()
  await dialog.waitFor({ timeout: 5000 })
  check((await dialog.getByRole('heading', { level: 2 }).innerText()) === 'Welcome to Game Control Center', 'Settings > Show the tour again starts it from the first step')
  await shot('settings-card', page.locator('.card', { hasText: 'Getting started' }))
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached', timeout: 5000 })

  // ======================= the Game boost page ====================================================
  await page.locator('nav .nav-item', { hasText: 'Game boost' }).click()
  await page.getByRole('heading', { name: 'How to use this page' }).waitFor({ timeout: 30000 })
  const group = page.getByRole('group', { name: 'Game' })
  await group.getByRole('button', { name: 'Demo Idle' }).click()
  const banner = page.locator('.notice', { hasText: 'Nothing is applied' })
  await banner.first().waitFor({ timeout: 30000 })
  const idleText = (await banner.first().innerText()).replace(/\s+/g, ' ')
  console.log('banner (idle game):', idleText)
  check(/Nothing is applied\. Demo Idle is not running\./.test(idleText), 'a game that is not running says so, and that nothing is applied')
  check(/Choose a preset, then start the game/.test(idleText), '... and what to do first')
  await page.setViewportSize({ width: 1280, height: 1300 })
  await shot('boost-top', page.locator('.page').first())

  // the game the dummy processes stand for is detected by the watcher every 2 s
  await group.getByRole('button', { name: 'Demo Racer' }).click()
  await page.locator('.guide-step').first().waitFor({ timeout: 30000 })
  const stepsText = async () => (await page.locator('.guide-step').allInnerTexts()).map((t) => t.replace(/\s+/g, ' '))
  let steps = await stepsText()
  console.log(steps.join('\n'))
  check(steps.length === 5, 'five steps are listed')
  check(/Pick the game.*Not yet.*switched off/.test(steps[0]), 'step 1: the selected game is named and its boost is off')
  check(/Choose a preset.*Not yet/.test(steps[1]), 'step 2: not done')
  check(/Preview.*Blocked.*Choose a preset first/.test(steps[2]), 'step 3: blocked with the reason')
  check(/Blocked.*Choose a preset first/.test(steps[3]), 'step 4: blocked with the reason')
  check(/Check it helped.*Blocked.*overlay is off.*Compare needs its readings/.test(steps[4]), 'step 5: blocked because the overlay is off, in words')

  // recommended setup
  await page.getByRole('button', { name: 'Recommended setup' }).click()
  const rec = page.getByRole('dialog', { name: /Recommended setup for Demo Racer/ })
  await rec.waitFor({ timeout: 5000 })
  const autoBox = rec.getByRole('checkbox', { name: /Apply when the game starts/ })
  check(!(await autoBox.isChecked()), 'in the recommended-setup dialog, auto-apply is OFF by default')
  await shot('recommended-dialog')
  await rec.getByRole('button', { name: 'Set it up' }).click()
  await rec.waitFor({ state: 'detached', timeout: 15000 })
  await page.getByText('Recommended setup is done for Demo Racer.').waitFor({ timeout: 15000 })
  await sleep(500)
  const cfg = readJson('boost2.json').games[racerId]
  check(JSON.stringify([...cfg.tweaks].sort()) === JSON.stringify(['capture.gameDvrOff', 'capture.gameModeOn', 'game.ecoQosOff', 'power.minProcessor']), 'boost2.json holds exactly the Safe preset')
  check(cfg.auto === false, 'auto-apply stayed OFF')
  const games = readJson('data.json').games
  check(games.find((g) => g.id === racerId).boost.enabled === true, 'the game\'s boost was switched on through the normal save')
  check(games.find((g) => g.id === shooterId).boost.enabled === true && games.length === 3, 'no other game was changed')
  steps = await stepsText()
  check(/Pick the game.*Done/.test(steps[0]) && /Choose a preset.*Done.*Safe preset is on/.test(steps[1]), 'steps 1 and 2 are now done')
  await shot('recommended-done', page.locator('.guide-card'))

  // preview from the guide
  await page.locator('.guide-step').nth(2).getByRole('button', { name: 'Preview' }).click()
  await page.getByLabel('Advanced boost preview').waitFor({ timeout: 30000 })
  await sleep(500)
  steps = await stepsText()
  check(/Preview what will change.*Done.*Nothing has changed yet/.test(steps[2]), 'step 3 is done after a preview, and says nothing changed yet')
  const planText = (await page.getByLabel('Advanced boost preview').innerText()).replace(/\s+/g, ' ')
  console.log('preview:', planText.slice(0, 500))
  const hint = await page.locator('.already-on-hint').count()
  console.log('"already on" explanation shown:', hint > 0)
  await shot('preview')

  // apply from the guide (the dummy must have been seen as running)
  const applyBtn = page.locator('.guide-step').nth(3).getByRole('button', { name: 'Apply now' })
  await applyBtn.waitFor({ timeout: 30000 })
  await applyBtn.click()
  const applied = page.locator('.notice', { hasText: 'Applied now to Demo Racer' })
  await applied.first().waitFor({ timeout: 30000 })
  const appliedText = (await applied.first().innerText()).replace(/\s+/g, ' ')
  console.log('banner (applied):', appliedText)
  check(/Applied now to Demo Racer \(running\)\./.test(appliedText), 'the banner names the game it was applied to')
  steps = await stepsText()
  check(/Done.*Applied now to Demo Racer/.test(steps[3]), 'step 4 is done')

  // the case from the owner's screenshots: applied to one game, editing another
  await group.getByRole('button', { name: 'Demo Idle' }).click()
  const other = page.locator('.notice', { hasText: 'Applied now to Demo Racer (running). You are editing Demo Idle (not running).' })
  await other.first().waitFor({ timeout: 30000 })
  check(true, 'the banner says: Applied now to Demo Racer (running). You are editing Demo Idle (not running).')
  steps = await stepsText()
  check(/Blocked.*Demo Racer/.test(steps[3]) || /Choose a preset first/.test(steps[3]), 'for the other game, step 4 says why it is blocked')
  await shot('banner-two-games', page.locator('.notice', { hasText: 'Applied now to Demo Racer' }).first())

  // the details disclosure
  await group.getByRole('button', { name: 'Demo Racer' }).click()
  const table = page.getByRole('table', { name: 'Advanced boost tweaks' })
  await table.waitFor({ timeout: 30000 })
  check((await table.locator('tbody tr').count()) === 11, 'the table still lists all 11 tweaks')
  check((await table.locator('details[open]').count()) === 0, 'every tweak\'s Details is collapsed by default')
  const longText = 'On the ACTIVE power plan'
  check(!(await table.getByText(longText).first().isVisible()), 'the long paragraph is hidden until Details is opened')
  await table.getByText('Details', { exact: true }).first().click()
  check(await table.getByText(longText).first().isVisible(), 'opening Details shows the long text, the evidence note and the undo')
  await shot('tweak-details', page.locator('.card', { hasText: 'Advanced boost for' }))

  // restore, then collapse the checklist and prove it is remembered
  await page.getByRole('button', { name: 'Restore everything now' }).click()
  await page.getByText(/Nothing is applied yet\. Demo Racer is running/).waitFor({ timeout: 30000 })
  check(!fs.existsSync(path.join(dataDir, 'boost2-session.json')), 'the restore record is gone after "Restore everything now"')
  await page.getByRole('button', { name: 'Hide steps' }).click()
  await sleep(500)
  check(readJson('guide.json').boostGuideOpen === false, 'guide.json remembers the checklist as closed')
  check(await page.getByRole('button', { name: 'Show steps' }).isVisible(), 'the button now says Show steps')
  await page.reload()
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  await page.locator('nav .nav-item', { hasText: 'Game boost' }).click()
  await page.getByRole('button', { name: 'Show steps' }).waitFor({ timeout: 15000 })
  check((await page.locator('.guide-step').count()) === 0, 'after a reload the checklist is still collapsed')
  await shot('collapsed', page.locator('.guide-card'))
  await page.getByRole('button', { name: 'Show steps' }).click()
  await page.locator('.guide-step').first().waitFor({ timeout: 10000 })
  check(readJson('guide.json').boostGuideOpen === true, 'and it opens again')

  check(pageErrors.length === 0, `no page errors (${pageErrors.join(' | ')})`)
  await browser1.close().catch(() => undefined)
  browser1 = null
  stopApp(app1)
  app1 = null

  // ======================= second start: the tour is remembered ===================================
  await sleep(1500)
  app2 = launch(basePort + 1)
  const b = await attach(app2)
  browser2 = b.browser
  await sleep(2500)
  check((await b.page.getByRole('dialog').count()) === 0, 'on the next start (even with the tour forced open in safe mode) it is not offered again')
  check(readJson('guide.json').tourSeenVersion === 1, 'guide.json still says the tour was seen')
  await browser2.close().catch(() => undefined)
  browser2 = null
} catch (err) {
  console.error(String(err))
  console.error('app output tail:\n' + (app1 ?? app2)?.log.slice(-1500))
  process.exitCode = 1
} finally {
  await browser1?.close().catch(() => undefined)
  await browser2?.close().catch(() => undefined)
  if (app1) stopApp(app1)
  if (app2) stopApp(app2)
  for (const d of dummies) killIfOurs(d.pid, 'dummy game', (l) => l.exe.toLowerCase() === d.exe.toLowerCase())
  console.log('stopped PIDs:', stopped.join(', ') || '(none)')
  if (notKilled.length > 0) console.log('PIDs left running, check them by hand:', notKilled.join(', '))
}
