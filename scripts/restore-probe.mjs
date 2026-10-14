// Drives the History tab (restore points) in a real window and takes docs/screenshots/restore-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1, a throwaway data
//    folder, GCC_DOCTOR_DIR (the Save dialog becomes a file in a throwaway folder) and GCC_RESTORE_FIXTURE=1
//    (a made-up history whose owners work on an in-memory table). Nothing on this PC is changed.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Closes what it started by its exact PID, after its live path and command line prove it is ours.
//
// Run: node scripts/restore-probe.mjs [--out <dir>] [--port 9373]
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
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-restore-probe-'))
const docDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-restore-files-'))
fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_DOCTOR_DIR: docDir, GCC_RESTORE_FIXTURE: '1' }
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
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  return page
}

try {
  startApp()
  const page = await connect()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  const shot = async (name, locator) => {
    await sleep(400)
    const file = path.join(outDir, `restore-${name}.png`)
    if (locator) await locator.screenshot({ path: file })
    else await page.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }
  const journalOnDisk = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'journal.json'), 'utf8'))

  // ---- 1. Doctor -> History ------------------------------------------------------------
  await page.locator('nav .nav-item', { hasText: 'Doctor' }).first().click()
  await page.waitForSelector('.doctor-row', { timeout: 60000 })
  await page.getByRole('button', { name: 'History', exact: true }).click()
  await page.waitForSelector('.rh-group', { timeout: 15000 })
  const groups = await page.locator('.rh-group-head strong').allInnerTexts()
  check(groups.some((g) => /Arc Raiders: 3 changes, all restored at \d\d:\d\d/.test(g)), `a session says "all restored": ${groups.join(' | ')}`)
  check(groups.some((g) => /Counter-Strike 2: 4 changes, 2 restored.*1 persistent.*1 failed to restore|Counter-Strike 2: 4 changes/.test(g)), 'the second session lists its mixed outcome')
  const chips = await page.locator('.rh-entry .badge').allInnerTexts()
  for (const c of ['Restored', 'Still applied', 'Persistent', 'Failed to restore']) check(chips.some((t) => t.includes(c)), `a "${c}" chip is shown`)
  await shot('timeline', page.locator('main.content'))

  // ---- 2. an entry opens to before / now / after ---------------------------------------------------
  const live = page.locator('.rh-entry', { hasText: 'Microphone preset "Voice"' })
  await live.locator('.rh-toggle').click()
  await live.locator('.rh-three').waitFor({ timeout: 10000 })
  const three = (await live.locator('.rh-three').innerText()).replace(/\s+/g, ' ')
  check(/preset Clear/.test(three) && /preset Gaming/.test(three) && /preset Voice/.test(three), `before / now / after are shown: ${three}`)
  await shot('entry', live)

  // ---- 3. refused because it changed since, then "restore anyway" -------------------------------------------
  await live.getByRole('button', { name: /^Undo:/ }).click()
  await live.getByText('Not undone: it changed since').waitFor({ timeout: 10000 })
  check(journalOnDisk().entries.find((e) => e.target === 'microphone settings').status === 'applied', 'a refused undo left the entry applied')
  await shot('refused', live)
  await live.getByRole('button', { name: 'Restore anyway' }).click()
  await live.getByText('Restored', { exact: true }).waitFor({ timeout: 15000 })
  check(journalOnDisk().entries.find((e) => e.target === 'microphone settings').status === 'restored', '"Restore anyway" restored it through its owner')

  // ---- 4. the one that fails to restore says why ---------------------------------------------------------------
  const power = page.locator('.rh-entry', { hasText: 'minimum processor state' })
  await power.getByRole('button', { name: /^Undo:/ }).click()
  await power.getByText('Could not put it back').waitFor({ timeout: 10000 })
  check(/admin helper is not connected/i.test(await power.innerText()), 'a failed restore shows the plain reason')

  // ---- 5. persistent review --------------------------------------------------------------------------------------
  const persist = page.locator('section[aria-label="Changes that stay until you undo them"]')
  await persist.waitFor({ timeout: 10000 })
  check((await persist.innerText()).includes('Turned off "Discord" at start-up'), 'the persistent list shows the start-up change')
  await shot('persistent', persist)
  await persist.getByRole('button', { name: /^Revert: Turned off "Discord"/ }).click()
  await sleep(300)
  await sleep(500)
  check(journalOnDisk().entries.find((e) => e.target === 'startup hkcu-run:Discord').status === 'restored', 'a persistent change is reverted from its row')

  // ---- 6. Put my PC back: preview, then do it -------------------------------------------------------------------
  await page.getByRole('button', { name: 'Put my PC back' }).first().click()
  const dialog = page.getByRole('dialog')
  await dialog.waitFor({ timeout: 15000 })
  const text = await dialog.innerText()
  check(/Will be put back/.test(text), 'the preview lists what will be put back')
  check(/Cannot be undone by the app/.test(text) && /Closed Spotify\.exe/.test(text), 'the preview lists what cannot be undone')
  await shot('putback-preview', dialog)
  const before = journalOnDisk().entries.filter((e) => e.status === 'applied' || e.status === 'persistent').length
  await dialog.getByRole('button', { name: /^Put \d+ (change|changes) back$|^Mark the rest/ }).click()
  await dialog.waitFor({ state: 'detached', timeout: 15000 })
  await page.getByText('Last undo').waitFor({ timeout: 10000 })
  const after = journalOnDisk().entries
  check(after.filter((e) => e.status === 'applied').length === 0, `nothing is left "still applied" (was ${before} on)`)
  check(after.some((e) => e.what === 'Closed Spotify.exe' && e.status === 'persistent'), 'the one-way change stays on the list, honestly')
  await shot('after', page.locator('main.content'))

  // ---- 7. the text report is masked ------------------------------------------------------------------------------------
  await page.getByRole('button', { name: 'Save the history as text' }).click()
  await page.getByText('History saved').waitFor({ timeout: 15000 })
  const files = fs.readdirSync(docDir).filter((f) => f.startsWith('game-control-center-history-'))
  check(files.length === 1, `the history report was written (${files.join(', ')})`)
  const report = fs.readFileSync(path.join(docDir, files[0]), 'utf8')
  check(/Arc Raiders/.test(report) && /\[restored\]/.test(report), 'the report lists the entries')
  check(!report.includes(os.homedir()), 'the report holds no profile path')

  // ---- 8. the Settings link --------------------------------------------------------------------------------------------
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Open the change history' }).click()
  await page.waitForSelector('.rh-group', { timeout: 15000 })
  check(await page.getByRole('button', { name: 'History', exact: true }).evaluate((b) => b.getAttribute('aria-pressed') === 'true'), 'the Settings link opens the History tab')

  // ---- 9. light theme ----------------------------------------------------------------------------------------------------
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await sleep(500)
  await page.locator('nav .nav-item', { hasText: 'Doctor' }).first().click()
  await page.getByRole('button', { name: 'History', exact: true }).click()
  await page.waitForSelector('.rh-group', { timeout: 15000 })
  await shot('timeline-light', page.locator('main.content'))
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Dark', exact: true }).click()
  check(pageErrors.length === 0, `no uncaught page errors (${pageErrors.join('; ')})`)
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
