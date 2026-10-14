// Drives the friendly layer in a real window and takes docs/screenshots/friendly-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a throwaway
//    data folder, attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Run 1 is a NEW install (empty data folder): Simple mode, "More tools", the Ready check, the Set up
//    card, the quick find (Ctrl+K), glossary terms and the switch to Advanced.
//  - Run 2 is an EXISTING install (scripts/demo-data.json, which has no interface mode): it must stay
//    Advanced with every page in the sidebar and no Set up card.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Stops only what it started: the processes below its own PID, each re-read (path and command line)
//    before it is stopped, by PID, never by name.
//
// Run: node scripts/friendly-probe.mjs [--out <dir>] [--port 9381]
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
const port = Number(argValue('--port') ?? 9381)
fs.mkdirSync(outDir, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let child = null
let log = ''
let browser = null

function startApp(dataDir) {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
  child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  console.log('started dev app, PID', child.pid, 'data folder', dataDir)
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
}

/** Snapshot of the process table through CIM (path and command line included). */
function processTable() {
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  )
  const parsed = JSON.parse(r.stdout)
  return Array.isArray(parsed) ? parsed : [parsed]
}

async function stopApp() {
  if (browser) {
    await browser.close().catch(() => undefined)
    browser = null
  }
  if (!child || child.pid === undefined) return
  const rootPid = child.pid
  child = null
  const table = processTable()
  const byPid = new Map(table.map((p) => [p.ProcessId, p]))
  const rootProc = byPid.get(rootPid)
  if (!rootProc) return
  // The root must still be the node process this script started for this worktree and this port.
  const rootCmd = rootProc.CommandLine ?? ''
  if (!rootCmd.includes(root) || !rootCmd.includes(`--remote-debugging-port=${port}`)) {
    console.log('NOT stopping PID', rootPid, 'its command line is not ours:', rootCmd.slice(0, 200))
    return
  }
  // Descendants of that PID only (children first), each one checked to live under a node_modules folder.
  const order = []
  const walk = (pid) => {
    for (const p of table) if (p.ParentProcessId === pid && p.ProcessId !== pid) walk(p.ProcessId)
    order.push(pid)
  }
  walk(rootPid)
  for (const pid of order) {
    const p = byPid.get(pid)
    const exe = p?.ExecutablePath ?? ''
    const ours = pid === rootPid || exe.toLowerCase().includes('node_modules')
    if (!ours) {
      console.log('skipping PID', pid, exe)
      continue
    }
    try {
      process.kill(pid)
      console.log('stopped PID', pid, path.basename(exe))
    } catch (e) {
      console.log('PID', pid, 'was already gone', e.code ?? '')
    }
  }
}

async function connect() {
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
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  let page = context.pages().find((p) => !p.url().includes('overlay'))
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = context.pages().find((p) => !p.url().includes('overlay'))
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  return page
}

const shot = async (page, name) => {
  await sleep(400)
  const file = path.join(outDir, `friendly-${name}.png`)
  await page.screenshot({ path: file })
  console.log('saved', path.relative(root, file))
}

const navIds = (page) => page.locator('nav [data-nav]').evaluateAll((els) => els.map((e) => e.getAttribute('data-nav')))
const MORE = ['library', 'bypass', 'network', 'crosshair', 'gamma', 'tools', 'sessions']

const dirs = []
try {
  // ---- run 1: a new install --------------------------------------------------
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-friendly-new-'))
  dirs.push(dir1)
  startApp(dir1)
  let page = await connect()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  let ids = await navIds(page)
  check(MORE.every((m) => !ids.includes(m)), 'Simple: the seven tool pages are not in the sidebar list')
  for (const m of ['dashboard', 'games', 'boost', 'overlay', 'microphone', 'doctor', 'settings']) check(ids.includes(m), `Simple: ${m} is in the sidebar`)
  const more = page.getByRole('button', { name: 'More tools' })
  check((await more.getAttribute('aria-expanded')) === 'false', 'More tools starts collapsed')

  const ready = page.locator('.ready-card')
  await ready.waitFor({ timeout: 20000 })
  const state = await ready.getAttribute('data-state')
  check(['ready', 'almost', 'attention'].includes(state ?? ''), `the Ready check shows a state (${state})`)
  check((await ready.locator('.btn.primary').count()) <= 1, 'the Ready check has at most one main button')
  // Safe mode switches the helper and the hotkeys off on purpose, so there is nothing to fix there.
  check(state !== 'attention', 'in safe mode the Ready check does not ask for attention')
  console.log('Ready check:', state, (await ready.innerText()).replace(/\s+/g, ' ').trim())

  const steps = page.locator('.setup-step')
  await steps.first().waitFor({ timeout: 20000 })
  check((await steps.count()) === 3, 'the Set up card has three steps')
  await shot(page, 'dashboard-simple')

  // skip one step
  await steps.first().getByRole('button', { name: 'Skip' }).click()
  await page.locator('.setup-step[data-state="skipped"]').waitFor({ timeout: 10000 })
  check((await page.locator('.setup-step[data-state="skipped"]').count()) === 1, 'a skipped step is marked skipped')

  // More tools expands and the pages are reachable
  await more.click()
  ids = await navIds(page)
  check(MORE.every((m) => ids.includes(m)), 'More tools lists every tool page once opened')
  await page.locator('nav [data-nav="network"]').click()
  await page.waitForSelector('h1:has-text("Network")', { timeout: 10000 })
  check((await more.getAttribute('aria-expanded')) === 'true', 'More tools stays open while a page inside it is shown')
  await shot(page, 'more-tools')

  // quick find
  await page.keyboard.press('Control+K')
  const palette = page.getByRole('dialog', { name: 'Quick find' })
  await palette.waitFor({ timeout: 5000 })
  await palette.getByRole('combobox').fill('crosshair')
  check((await palette.getByRole('option').first().innerText()).includes('Crosshair'), 'Ctrl+K: "crosshair" finds the Crosshair page first')
  await shot(page, 'quick-find')
  await page.keyboard.press('Enter')
  await page.waitForSelector('h1:has-text("Crosshair")', { timeout: 10000 })
  check(true, 'Enter opens the page from the quick find')
  await page.keyboard.press('Control+K')
  await palette.waitFor({ timeout: 5000 })
  await palette.getByRole('combobox').fill('dns')
  check((await palette.getByRole('option').first().innerText()).includes('Network'), 'a keyword ("dns") finds the Network page')
  await page.keyboard.press('Escape')
  await palette.waitFor({ state: 'detached', timeout: 5000 })
  check(true, 'Esc closes the quick find')

  // glossary term
  await page.locator('nav [data-nav="overlay"]').click()
  await page.waitForSelector('h1:has-text("Overlay")', { timeout: 10000 })
  const term = page.locator('button.term', { hasText: 'PresentMon' }).first()
  await term.focus()
  await page.locator('[role="tooltip"]').waitFor({ timeout: 5000 })
  check((await page.locator('[role="tooltip"]').innerText()).toLowerCase().includes('frames'), 'a glossary term explains itself on focus')
  await shot(page, 'glossary')
  await page.keyboard.press('Escape')

  // Settings: switch to Advanced
  await page.locator('nav [data-nav="settings"]').click()
  await page.waitForSelector('h1:has-text("Settings")', { timeout: 10000 })
  await page.getByRole('group', { name: 'Interface mode' }).getByRole('button', { name: 'Advanced' }).click()
  await page.locator('nav [data-nav="library"]').waitFor({ timeout: 10000 })
  ids = await navIds(page)
  check(ids.length >= 15 && (await page.getByRole('button', { name: 'More tools' }).count()) === 0, 'Advanced: every page is in the list and More tools is gone')
  await shot(page, 'settings-mode')
  await page.getByRole('group', { name: 'Interface mode' }).getByRole('button', { name: 'Simple' }).click()
  await page.getByRole('button', { name: 'More tools' }).waitFor({ timeout: 10000 })

  // the setup state and the mode are remembered across a restart
  check(pageErrors.length === 0, `no page errors (${pageErrors.join(' | ')})`)
  await stopApp()
  startApp(dir1)
  page = await connect()
  await page.locator('nav [data-nav="dashboard"]').click()
  await page.locator('.setup-step').first().waitFor({ timeout: 20000 })
  check((await page.locator('.setup-step[data-state="skipped"]').count()) === 1, 'the skipped step is remembered after a restart')
  ids = await navIds(page)
  check(!ids.includes('library'), 'Simple mode is remembered after a restart')
  await stopApp()

  // ---- run 2: an existing install -------------------------------------------
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-friendly-old-'))
  dirs.push(dir2)
  fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dir2, 'data.json'))
  startApp(dir2)
  page = await connect()
  ids = await navIds(page)
  check(ids.length >= 15 && MORE.every((m) => ids.includes(m)), 'an existing install keeps every page in the sidebar (Advanced)')
  check((await page.getByRole('button', { name: 'More tools' }).count()) === 0, 'an existing install has no More tools group')
  await page.locator('.ready-card').waitFor({ timeout: 20000 })
  check((await page.locator('.setup-card').count()) === 0, 'an existing install does not get the Set up card')
  await shot(page, 'dashboard-advanced')
  await stopApp()
  console.log('ALL CHECKS PASSED')
} catch (err) {
  console.error(err)
  process.exitCode = 1
} finally {
  await stopApp().catch((e) => console.error('cleanup:', e))
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
}
