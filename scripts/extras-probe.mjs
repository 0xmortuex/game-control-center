/* global document */
// Drives the "extras" features in a real window and takes docs/screenshots/extras-*.png:
// the Startup tab (Tools), the per-game refresh rate (Games), the frame-time graph (Overlay),
// the frame summary (Sessions + CSV), the game-readiness rows (Doctor) and the notification bell.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a throwaway
//    data folder. Safe mode: the Startup tab lists a MADE-UP set and keeps changes in memory (the real
//    registry is not read or written), and the display refresh rate is an in-memory fake (Windows is
//    never asked to change the display). GCC_FRAMES_FIXTURE=1 feeds made-up frames to the graph.
//  - The Doctor's game-readiness rows read this PC (read-only: registry values and Windows' video
//    controller record).
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Stops only what it started: it takes the processes below its own dev-server PID, re-reads each
//    one's live executable path and command line, and stops only those whose command line holds the
//    unique throwaway folder passed on the command line (no /T, no name patterns).
//
// Run: node scripts/extras-probe.mjs [--out <dir>] [--port 9477]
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
const port = Number(argValue('--port') ?? 9477)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-extras-probe-'))
const dataDir = path.join(work, 'data')
const exportFile = path.join(work, 'exported-sessions.csv')
fs.mkdirSync(dataDir)

// Demo data with one probe game (a name no real program has) and a Zapret folder that does not exist.
const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.settings.zapretDir = path.join(work, 'no-zapret-here')
data.games = [
  {
    id: 'extras-one',
    name: 'Probe Shooter',
    exe: 'gccextrasprobe1.exe',
    bypassProfileId: null,
    boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
    gammaPreset: 'off',
    overlay: false
  }
]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(data, null, 2))

const iso = (m) => new Date(Date.now() - m * 60_000).toISOString()
const session = (id, minsAgo, minutes, summary) => ({
  id,
  gameId: 'extras-one',
  gameName: 'Probe Shooter',
  exe: 'gccextrasprobe1.exe',
  startedAt: iso(minsAgo + minutes),
  endedAt: iso(minsAgo),
  durationMs: minutes * 60_000,
  applied: { bypass: null, boost: false, gamma: null, crosshair: false, overlay: true },
  restore: 'clean',
  endReason: 'game-exited',
  problems: [],
  notes: [],
  clockWarning: false,
  summary
})
fs.writeFileSync(
  path.join(dataDir, 'sessions.json'),
  JSON.stringify({
    version: 2,
    sessions: [
      session('s-old', 1500, 40, null),
      session('s-new', 90, 62, { frames: 223400, avgFps: 143.7, low1Fps: 96.2, low01Fps: 71.4, spikes: 11, maxFrametimeMs: 58.3, avgCpuLoad: 34, avgGpuLoad: 82 })
    ],
    active: []
  })
)
const notice = (id, minsAgo, kind, title, body, read) => ({ id, at: iso(minsAgo), kind, title, body, read })
fs.writeFileSync(
  path.join(dataDir, 'notifications.json'),
  JSON.stringify({
    version: 1,
    items: [
      notice('n1', 300, 'cleaner', 'Cleaning finished', '412 files removed (860 MB).', true),
      notice('n2', 90, 'boost', 'Boost applied for Probe Shooter', 'Everything it changed is put back when the game exits.', true),
      notice('n3', 30, 'restore', 'Not everything was put back after Probe Shooter', 'gamma: the driver refused the ramp', false),
      notice('n4', 5, 'helper', 'Admin helper reconnected', 'The helper is connected again.', false)
    ]
  })
)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

let cliPid = null
/** Stop what this script started (see the header). Returns the lines to print. */
function stopMine() {
  if (cliPid === null) return []
  const script = `
$marker = '${work.replace(/'/g, "''")}'
$root = ${cliPid}
$all = @(Get-CimInstance Win32_Process)
$mine = New-Object System.Collections.Generic.List[int]
$queue = New-Object System.Collections.Generic.Queue[int]
$queue.Enqueue($root)
while ($queue.Count -gt 0) {
  $id = $queue.Dequeue()
  $mine.Add($id)
  foreach ($c in $all | Where-Object { $_.ParentProcessId -eq $id }) { $queue.Enqueue([int]$c.ProcessId) }
}
$mine.Reverse()
foreach ($id in $mine) {
  $live = Get-CimInstance Win32_Process -Filter "ProcessId = $id"
  if ($null -eq $live) { "gone $id"; continue }
  if ($live.ExecutablePath -and $live.CommandLine -and $live.CommandLine.Contains($marker)) {
    Stop-Process -Id $id
    "stopped $id ($($live.ExecutablePath))"
  } else {
    "left $id alone: its command line does not hold the throwaway folder"
  }
}`
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
  return (r.stdout || r.stderr || '').trim().split(/\r?\n/)
}

let log = ''
async function launch() {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_SESSIONS_EXPORT_FILE: exportFile, GCC_FRAMES_FIXTURE: '1' }
  delete env.ELECTRON_RENDERER_URL
  const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
  const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`, `--gcc-probe-marker=${work}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  cliPid = child.pid ?? null
  console.log('started dev app, PID', cliPid, 'throwaway folder', work)
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  let up = false
  for (let i = 0; i < 120 && !up; i++) {
    try {
      up = (await fetch(`http://127.0.0.1:${port}/json/version`)).ok
    } catch {
      await sleep(500)
    }
  }
  if (!up) throw new Error(`the app did not open the debugging port ${port} in time`)
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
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
  return { browser, page, pageErrors }
}

const shot = async (page, name, locator) => {
  await sleep(400)
  const file = path.join(outDir, `extras-${name}.png`)
  if (locator) await locator.screenshot({ path: file })
  else await page.screenshot({ path: file })
  console.log('saved', path.relative(root, file))
}
const gotoPage = async (page, label) => {
  await page.locator('nav .nav-item', { hasText: label }).first().click()
  await sleep(400)
}

let browser = null
try {
  const app = await launch()
  browser = app.browser
  const { page } = app

  // ---- Startup tab ------------------------------------------------------------------------------
  await gotoPage(page, 'Tools')
  await page.getByRole('group', { name: 'Tool' }).getByRole('button', { name: 'Startup' }).click()
  await page.waitForSelector('.startup-table tbody tr', { timeout: 15000 })
  const names = await page.locator('.startup-table tbody th').allInnerTexts()
  check(names.some((n) => n.includes('Steam')) && names.some((n) => n.includes('SecurityHealth')), 'the list shows registry entries of the current user and all users')
  check((await page.locator('.startup-table .badge', { hasText: 'This app' }).count()) === 1, "the app's own entry is marked")
  const hklm = page.getByRole('switch', { name: 'SecurityHealth starts with Windows' })
  check(await hklm.isDisabled(), 'an all-users entry cannot be switched here (needs admin)')
  check((await page.locator('.startup-table').innerText()).includes('No hint'), 'a program that is not in the built-in list says "No hint"')
  await shot(page, 'startup', page.locator('main.content'))

  const steam = page.getByRole('switch', { name: 'Steam starts with Windows' })
  check((await steam.getAttribute('aria-checked')) === 'true', 'Steam starts enabled')
  await steam.click()
  await page.waitForFunction(() => document.querySelector('[aria-label="Steam starts with Windows"]')?.getAttribute('aria-checked') === 'false', null, { timeout: 8000 })
  check(true, 'turning Steam off flips the switch')
  const startupFile = JSON.parse(fs.readFileSync(path.join(dataDir, 'startup.json'), 'utf8'))
  check(startupFile.version === 1 && startupFile.changes.length === 1 && startupFile.changes[0].nextHex.startsWith('03000000'), 'startup.json recorded the change with the disabled bytes')
  check(startupFile.changes[0].previousHex === null, 'and that there was no value before')
  await page.locator('.startup-changes button', { hasText: 'Undo' }).first().click()
  await page.waitForFunction(() => document.querySelector('[aria-label="Steam starts with Windows"]')?.getAttribute('aria-checked') === 'true', null, { timeout: 8000 })
  check(true, 'Undo puts the switch back')
  check(JSON.parse(fs.readFileSync(path.join(dataDir, 'startup.json'), 'utf8')).changes[0].undone === true, 'and the record is marked undone')
  await steam.click()
  await sleep(600)
  await shot(page, 'startup-changed', page.locator('main.content'))

  // ---- Games: refresh rate ----------------------------------------------------------------------
  await gotoPage(page, 'Games')
  await page.locator('summary', { hasText: 'Display refresh rate' }).first().click()
  const select = page.locator('#gd-extras-one')
  await select.waitFor({ timeout: 10000 })
  const options = await select.locator('option').allInnerTexts()
  console.log('refresh options:', options.join(' | '))
  check(options.includes('144 Hz') && options[0].startsWith('Leave the display'), 'the choices are the modes the display lists, plus "leave it"')
  await select.selectOption('144')
  await sleep(800)
  const displayFile = JSON.parse(fs.readFileSync(path.join(dataDir, 'display.json'), 'utf8'))
  check(displayFile.version === 1 && displayFile.perGame['extras-one'] === 144 && displayFile.active === null, 'display.json keeps the choice and nothing is changed while the game is not running')
  await shot(page, 'display', page.locator('.card', { hasText: 'Probe Shooter' }).first())

  // ---- Overlay: the frame-time graph ------------------------------------------------------------
  await gotoPage(page, 'Overlay')
  await page.getByRole('button', { name: 'Show overlay' }).click()
  await page.waitForSelector('.ft-graph', { timeout: 20000 })
  await sleep(4500)
  const statsText = await page.locator('.ft-stats').innerText()
  console.log('frame stats:', statsText.replace(/\s+/g, ' '))
  check(/Average\s+\d+ FPS/.test(statsText), 'the graph shows an average FPS from the frames')
  check(/Spikes\s+\d+/.test(statsText), 'and a spike count')
  await shot(page, 'frametime', page.locator('.card', { hasText: 'Frame times' }).first())
  await page.getByRole('button', { name: 'Hide overlay' }).click()

  // ---- Sessions: the summary and the CSV --------------------------------------------------------
  await gotoPage(page, 'Sessions')
  const heads = page.locator('.sessions-row-head')
  await heads.first().waitFor({ timeout: 10000 })
  await heads.first().click()
  const detail = page.locator('.sessions-detail').first()
  const detailText = await detail.innerText()
  check(/Average FPS\s+144 FPS/.test(detailText) && /1% low\s+96 FPS/.test(detailText) && /Frame spikes\s+11/.test(detailText), 'the newest session shows its frame summary')
  await shot(page, 'session-summary', page.locator('.sessions-row').first())
  await heads.nth(1).click()
  check((await page.locator('.sessions-detail').first().innerText()).includes('No frame data for this session'), 'a session without frames says so instead of showing zeros')
  await page.getByRole('button', { name: 'Export as CSV' }).click()
  await page.waitForSelector('text=The history was written to', { timeout: 10000 })
  const csvText = fs.readFileSync(exportFile, 'utf8')
  const csv = (csvText.charCodeAt(0) === 0xfeff ? csvText.slice(1) : csvText).split('\r\n')
  check(csv[0].endsWith('Average FPS,1% low FPS,0.1% low FPS,Frame spikes,Longest frame (ms),Average CPU load (%),Average GPU load (%)'), 'the CSV has the summary columns')
  check(csv[1].endsWith(',,,,,,,') || csv[2].endsWith(',,,,,,,'), 'a session without frame data has empty cells')
  check(csv.some((l) => l.endsWith('144,96,71,11,58.3,34,82')), 'and the session with data has its numbers')

  // ---- Doctor: game readiness -------------------------------------------------------------------
  await gotoPage(page, 'Doctor')
  await page.waitForSelector('.doctor-row', { timeout: 60000 })
  await page.waitForSelector('text=Windows background apps', { timeout: 30000 })
  const doctorText = await page.locator('main.content').innerText()
  for (const t of ['Windows background apps', 'Graphics driver', 'Display refresh rate', 'Graphics preference per game']) check(doctorText.includes(t), `Doctor has the row "${t}"`)
  await shot(page, 'doctor-game-ready', page.locator('section, .card', { hasText: 'Game readiness' }).last())

  // ---- Notification centre ----------------------------------------------------------------------
  const bell = page.locator('.notice-bell')
  check((await bell.getAttribute('aria-label')) === 'Notifications, 2 unread', 'the bell counts the 2 unread notices')
  await bell.click()
  await page.waitForSelector('.notice-panel', { timeout: 5000 })
  check((await page.locator('.notice-item').count()) === 4, 'the panel lists the 4 notices, newest first')
  check((await page.locator('.notice-item').first().innerText()).includes('Admin helper reconnected'), 'the newest is on top')
  await shot(page, 'notifications', page.locator('.notice-panel'))
  await page.getByRole('button', { name: 'Mark all read' }).click()
  await sleep(600)
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'notifications.json'), 'utf8'))
  check(saved.version === 1 && saved.items.every((n) => n.read), 'marking all read is saved in notifications.json')
  check((await bell.getAttribute('aria-label')) === 'Notifications', 'and the bell has no count any more')
  await page.keyboard.press('Escape')
  check((await page.locator('.notice-panel').count()) === 0, 'Escape closes the panel')

  check(app.pageErrors.length === 0, `no uncaught page errors (${app.pageErrors.join('; ')})`)
  console.log('ALL CHECKS PASSED')
} catch (e) {
  console.error('--- app log (tail) ---\n' + log.slice(-3000))
  throw e
} finally {
  if (browser) await browser.close().catch((e) => console.error('disconnect failed:', e.message))
  for (const line of stopMine()) console.log(line)
  await sleep(3000)
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  } catch (e) {
    console.error(`could not remove the throwaway folder ${work}: ${e.message}`)
  }
}
