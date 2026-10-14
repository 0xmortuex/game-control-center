// Drives the anti-cheat gate pages in a real window and takes docs/screenshots/acgate-*.png:
// the Anti-cheat section of a game (Games), the Library detail card and the Doctor's
// "Game readiness" rows (the risky-driver scan; read-only on this PC).
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a throwaway data folder.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Stops only what it started: the processes below its own dev-server PID, each one's live
//    executable path and command line re-read, only those whose command line holds the throwaway folder.
//
// Run: node scripts/acgate-probe.mjs [--out <dir>] [--port 9478]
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
const port = Number(argValue('--port') ?? 9478)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-acgate-probe-'))
const dataDir = path.join(work, 'data')
fs.mkdirSync(dataDir)

const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.settings.zapretDir = path.join(work, 'no-zapret-here')
data.games = [
  {
    id: 'acgate-one',
    name: 'Probe Raiders',
    exe: 'gccacgateprobe1.exe',
    bypassProfileId: null,
    boost: { enabled: true, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
    gammaPreset: 'light',
    overlay: false,
    presetId: 'arc-raiders'
  }
]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(data, null, 2))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

let cliPid = null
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
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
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
  const file = path.join(outDir, `acgate-${name}.png`)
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

  // ---- Games: the game's Anti-cheat section ------------------------------------------------------
  await gotoPage(page, 'Games')
  await page.locator('summary', { hasText: 'Anti-cheat' }).first().click()
  const panel = page.locator('[data-testid="ac-panel"]').first()
  await panel.waitFor({ timeout: 15000 })
  const text = await panel.innerText()
  check(/Anti-cheat: Easy Anti-Cheat, kernel-level/.test(text), 'the game shows its anti-cheat name and kernel level')
  check(/documented as risky/i.test(text) && /not documented/i.test(text), 'and the three-word claims')
  check(/Source:/.test(text) && /Last reviewed/.test(text), 'each claim shows its source and review date')
  // The game's own research note may say "not documented as safe"; what must never appear is a claim that it is.
  check(!/\b(is|are|be|as) (safe|guaranteed)\b(?<!not documented as safe)/i.test(text.replace(/not documented as safe/gi, '')) && !/guarantee/i.test(text), 'the panel never claims safe or guaranteed')
  const select = page.locator('#acg-acgate-one')
  check((await select.inputValue()) === 'warn', 'the default choice is "Warn me"')
  await select.selectOption('block')
  await sleep(800)
  let saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'data.json'), 'utf8'))
  check(saved.games[0].antiCheatGate === 'block', 'data.json keeps the choice')
  await page.getByRole('switch', { name: /Stop the bypass before this game/ }).click()
  await sleep(800)
  saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'data.json'), 'utf8'))
  check(saved.games[0].stopBypassBeforeGame === true, 'and the stop-the-bypass option')
  await shot(page, 'game', page.locator('.card', { hasText: 'Probe Raiders' }).first())

  // ---- Library: the detail card ------------------------------------------------------------------
  await gotoPage(page, 'Library')
  await page.waitForSelector('.lib-card', { timeout: 30000 })
  await page.locator('.lib-card', { hasText: 'ARC Raiders' }).first().click()
  const lib = page.locator('[data-testid="ac-panel"]').first()
  await lib.waitFor({ timeout: 15000 })
  check(/Easy Anti-Cheat/.test(await lib.innerText()), 'the Library detail shows the anti-cheat line')
  await shot(page, 'library', page.locator('.card', { hasText: 'Anti-cheat' }).first())

  // ---- Doctor: the risky-driver scan rows --------------------------------------------------------
  await gotoPage(page, 'Doctor')
  await page.waitForSelector('text=Anti-cheat: WinDivert', { timeout: 90000 })
  const doctor = await page.locator('main.content').innerText()
  for (const t of ['Anti-cheat: WinRing0', 'Anti-cheat: Cheat Engine', 'Anti-cheat: Windows test-signing mode', 'Anti-cheat per game']) check(doctor.includes(t), `Doctor has the row "${t}"`)
  await shot(page, 'doctor', page.locator('section, .card', { hasText: 'Game readiness' }).last())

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
