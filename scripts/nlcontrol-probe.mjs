// Drives plain-sentence control in Quick find (Ctrl+K) in a real window with an in-memory PC (GCC_NLCONTROL_FAKE=1, safe mode).
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1, a throwaway data
//    folder, GCC_DOCTOR_DIR (the Save dialog becomes a file in a throwaway folder) and GCC_RESTORE_FIXTURE=1
//    (a made-up history whose owners work on an in-memory table). Nothing on this PC is changed.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Closes what it started by its exact PID, after its live path and command line prove it is ours.
//
// Run: node scripts/nlcontrol-probe.mjs [--out <dir>] [--port 9571]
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
const port = Number(argValue('--port') ?? 9373)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-nlcontrol-probe-'))
const docDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-nlcontrol-files-'))
const demo = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
demo.settings.zapretDir = path.join(dataDir, 'no-zapret-here')
const game = (id, name, exe, extra) => ({ id, name, exe, bypassProfileId: null, boost: { enabled: true, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true }, gammaPreset: 'off', overlay: false, ...extra })
demo.games = [game('valorant', 'Valorant', 'VALORANT-Win64-Shipping.exe', { presetId: 'valorant', antiCheatGate: 'block' }), game('apex-legends', 'Apex Legends', 'r5apex.exe', {})]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(demo, null, 2))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_DOCTOR_DIR: docDir, GCC_NLCONTROL_FAKE: '1' }
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')

let child = null
let log = ''
let browser = null

function startApp() {
  child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  console.log('started dev app, PID', child.pid, 'data folder', dataDir)
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
}

function stopApp() {
  if (!child || child.pid === undefined) return
  const r = stopLikeTaskkill(child.pid, { port, dataDir, root, cli })
  console.log('stopped PID', child.pid, (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] ?? '')
  child = null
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
  await page.setViewportSize({ width: 1280, height: 1100 })
  await page.waitForSelector('.nav-item', { timeout: 150000 })
  return page
}

try {
  startApp()
  const page = await connect()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  const shot = async (name) => {
    await sleep(400)
    const file = path.join(outDir, `nlcontrol-${name}.png`)
    await page.locator('.palette').screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }
  const journalOnDisk = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'journal.json'), 'utf8'))
  const ask = async (text) => {
    await page.keyboard.press('Control+k')
    const input = page.locator('.palette input')
    await input.waitFor({ timeout: 10000 })
    await input.fill(text)
    await page.locator('.palette li', { hasText: 'Do this:' }).first().click()
  }
  const close = async () => { await page.keyboard.press('Escape') }

  // 1. a question for an unclear sentence, nothing changes
  await ask('get my PC ready')
  await page.getByText('Which game did you mean?').or(page.getByText('Which game should I get ready for?')).first().waitFor({ timeout: 10000 })
  await shot('ask')
  check(!fs.existsSync(path.join(dataDir, 'journal.json')) || journalOnDisk().entries.length === 0, 'a question changed nothing')
  await close()

  // 2. preview, then run only the ticked steps
  await ask('turn off startup apps that waste memory and gamma strong')
  await page.getByText('Nothing has been changed yet').waitFor({ timeout: 10000 })
  check((await page.locator('.nl-steps li').count()) === 3, 'the preview lists 3 steps')
  check(!fs.existsSync(path.join(dataDir, 'journal.json')) || journalOnDisk().entries.length === 0, 'the preview changed nothing')
  await shot('preview')
  await page.getByRole('button', { name: /^Run 3 steps$/ }).click()
  await page.getByText('3 done').waitFor({ timeout: 15000 })
  check(journalOnDisk().entries.length === 3, 'the three steps were written to the restore points journal')
  await shot('ran')
  await close()

  // 3. undo that: preview, then the round trip through History
  await ask('undo that')
  await page.getByText('This is what would be put back').waitFor({ timeout: 10000 })
  await shot('undo-preview')
  await page.getByRole('button', { name: 'Put it back' }).click()
  await page.getByText(/3 put back/).waitFor({ timeout: 15000 })
  check(journalOnDisk().entries.every((e) => e.status === 'restored'), 'every entry is restored through the History code')
  await close()

  // 4. the anti-cheat gate refuses a protected game
  await ask('get my PC ready for Valorant')
  await page.getByText('Blocked:').waitFor({ timeout: 10000 })
  check(await page.locator('.nl-steps input[type=checkbox]').first().isDisabled(), 'the blocked step cannot be ticked')
  await shot('blocked')
  const before = journalOnDisk().entries.length
  await close()
  check(journalOnDisk().entries.length === before, 'a blocked step changed nothing')

  // 5. light theme
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await sleep(500)
  await ask('set my display to 144 Hz for Apex')
  await page.getByText('Use 144 Hz for Apex Legends').waitFor({ timeout: 10000 })
  await shot('preview-light')
  await close()
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Dark', exact: true }).click()
  check(pageErrors.length === 0, `no uncaught page errors (${pageErrors.join("; ")})`)
} catch (e) {
  console.error('--- app log (tail) ---\n' + log.slice(-3000))
  throw e
} finally {
  if (browser) await browser.close().catch((e) => console.error('disconnect failed:', e.message))
  stopApp()
  await sleep(3000)
  for (const dir of [dataDir, docDir]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
    } catch (e) {
      console.error(`could not remove the throwaway folder ${dir}: ${e.message}`)
    }
  }
}
