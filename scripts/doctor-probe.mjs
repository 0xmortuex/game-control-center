// Drives the Doctor page in a real window and takes docs/screenshots/doctor-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1, a throwaway
//    data folder and GCC_DOCTOR_DIR (safe mode only): the Save/Open dialogs are replaced by files in a
//    throwaway folder, so backups and reports are written and read there and no native dialog opens.
//  - The checks read this PC (read-only): audio endpoints, power plan, Game Mode, disk space, tasks.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Starts the app twice on the same throwaway data folder to prove that a staged restore is applied
//    at the next start with .bak copies.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Closes what it started by its exact PID (and that process's own children).
//
// Run: node scripts/doctor-probe.mjs [--out <dir>] [--port 9371]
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
const port = Number(argValue('--port') ?? 9371)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-doctor-probe-'))
const docDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-doctor-files-'))
fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_DOCTOR_DIR: docDir }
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
  // /T = this PID and the processes it started; nothing is selected by name.
  const r = stopLikeTaskkill(child.pid, { port, dataDir, root })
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
  await page.setViewportSize({ width: 1280, height: 1000 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  return page
}

const today = new Date().toISOString().slice(0, 10)
const backupFile = path.join(docDir, `game-control-center-${today}.gcc-backup.json`)
const restoreFile = path.join(docDir, 'restore.gcc-backup.json')
const diagFile = path.join(docDir, `game-control-center-diagnostics-${today}.txt`)
const toolsFile = path.join(dataDir, 'tools.json')
const entry = { at: 1760000000000, categories: ['user-temp-old'], removedCount: 3, removedBytes: 1000, trashedCount: 3, permanentCount: 0, skippedCount: 0 }
const changed = JSON.stringify({ version: 1, cleanLog: [entry] }, null, 2)
const original = JSON.stringify({ version: 1, cleanLog: [] }, null, 2)

fs.writeFileSync(path.join(dataDir, 'tools.json'), original)

try {
  startApp()
  let page = await connect()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  const shot = async (name, locator) => {
    await sleep(400)
    const file = path.join(outDir, `doctor-${name}.png`)
    if (locator) await locator.screenshot({ path: file })
    else await page.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }
  const toastText = async () => {
    await page.locator('.toast').first().waitFor({ timeout: 15000 })
    return (await page.locator('.toast').first().innerText()).trim()
  }
  const clearToasts = async () => {
    for (const b of await page.locator('.toast button[aria-label="Dismiss"]').all()) await b.click().catch(() => undefined)
  }

  // ---- 1. the checks ---------------------------------------------------------
  await page.locator('nav .nav-item', { hasText: 'Doctor' }).first().click()
  await page.waitForSelector('.doctor-row', { timeout: 60000 })
  const rows = await page.locator('.doctor-row').count()
  check(rows >= 15, `the Doctor lists ${rows} checks`)
  const badges = await page.locator('.doctor-row .badge').allInnerTexts()
  check(badges.every((b) => /^(PASS|WARN|FAIL)$/.test(b.trim())), 'every row shows PASS, WARN or FAIL as text')
  const helperRow = await page.locator('.doctor-row', { hasText: 'Admin helper' }).first().innerText()
  check(/WARN/.test(helperRow) && /Safe mode/i.test(helperRow), 'in safe mode the helper row is a WARN that says safe mode')
  check((await page.locator('.doctor-todo').count()) > 0, 'rows that are not PASS say what to do')
  const dataRows = await page.locator('.doctor-row', { hasText: 'data.json' }).first().innerText()
  check(/PASS/.test(dataRows) && /version 3/.test(dataRows), 'data.json is readable and its version is shown')
  await shot('checks', page.locator('main.content'))

  // ---- 2. backup -------------------------------------------------------------
  await page.getByRole('button', { name: 'Back up now' }).click()
  await page.getByText('Backup saved').waitFor({ timeout: 15000 })
  check(fs.existsSync(backupFile), `the backup file was written (${path.basename(backupFile)})`)
  const env1 = JSON.parse(fs.readFileSync(backupFile, 'utf8'))
  check(env1.format === 'gcc-backup' && /^[0-9a-f]{64}$/.test(env1.hash), 'the backup has its format and a SHA-256 hash')
  check(env1.files.some((f) => f.name === 'data.json'), 'the backup holds data.json')
  check(!env1.files.some((f) => /session|restore-staged/.test(f.name)), 'no session or staging file is in the backup')
  await shot('backup-saved', page.locator('section', { hasText: 'Back up and restore settings' }).first())

  // ---- 3. restore preview, cancel, then stage ----------------------------------
  fs.writeFileSync(toolsFile, changed)
  fs.copyFileSync(backupFile, restoreFile)

  await page.getByRole('button', { name: 'Restore from a backup' }).click()
  await page.getByRole('dialog').waitFor({ timeout: 15000 })
  const dialogText = await page.getByRole('dialog').innerText()
  check(/tools.json/.test(dialogText) && /Will be replaced/.test(dialogText), 'the preview says tools.json will be replaced')
  check(/Same as now/.test(dialogText), 'the preview says which files are the same')
  await shot('restore-preview', page.getByRole('dialog'))
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await sleep(300)
  check(fs.readFileSync(toolsFile, 'utf8') === changed, 'cancelling the preview changed nothing')
  check(!fs.existsSync(path.join(dataDir, 'restore-staged')), 'cancelling staged nothing')

  await page.getByRole('button', { name: 'Restore from a backup' }).click()
  await page.getByRole('dialog').waitFor({ timeout: 15000 })
  await page.getByRole('button', { name: 'Restore and restart' }).click()
  await page.getByText('Restore is ready').waitFor({ timeout: 15000 })
  check(fs.existsSync(path.join(dataDir, 'restore-staged', 'tools.json')), 'the restore is staged')
  check(fs.readFileSync(toolsFile, 'utf8') === changed, 'the live file is not touched until the next start')
  await page.getByText('A restore is waiting for the next start').waitFor({ timeout: 15000 })
  await shot('restore-staged', page.locator('main.content'))

  // cancel the staged restore from the page
  await page.getByRole('button', { name: 'Cancel it' }).click()
  await sleep(800)
  check(!fs.existsSync(path.join(dataDir, 'restore-staged')), 'the staged restore can be cancelled')

  // stage it again and let the next start apply it
  await page.getByRole('button', { name: 'Restore from a backup' }).click()
  await page.getByRole('dialog').waitFor({ timeout: 15000 })
  await page.getByRole('button', { name: 'Restore and restart' }).click()
  await page.getByText('Restore is ready').waitFor({ timeout: 15000 })

  // ---- 4. refusals --------------------------------------------------------------
  await sleep(500)
  await clearToasts()
  const newer = { ...env1, version: 99 }
  fs.writeFileSync(restoreFile, JSON.stringify(newer))
  await page.getByRole('button', { name: 'Restore from a backup' }).click()
  const newerToast = await toastText()
  check(/newer/i.test(newerToast), `a newer backup is refused: "${newerToast.slice(0, 120)}"`)
  await clearToasts()
  const edited = JSON.parse(JSON.stringify(env1))
  edited.files[0].content = edited.files[0].content.replace('"version"', '"versiom"')
  fs.writeFileSync(restoreFile, JSON.stringify(edited))
  await page.getByRole('button', { name: 'Restore from a backup' }).click()
  const editedToast = await toastText()
  check(/changed|edited|damaged/i.test(editedToast), `an edited backup is refused: "${editedToast.slice(0, 120)}"`)
  await clearToasts()

  // ---- 5. diagnostics ------------------------------------------------------------
  fs.appendFileSync(path.join(dataDir, 'helper.log'), `\n12:00:00 [probe] opened ${os.homedir()}\\Documents\\x.txt as ${os.userInfo().username}\n12:00:01 [probe] token=${'ab12cd34'.repeat(8)}\n`)
  await page.getByRole('button', { name: 'Save a diagnostics report' }).click()
  await page.getByText('Report saved').waitFor({ timeout: 30000 })
  check(fs.existsSync(diagFile), `the diagnostics report was written (${path.basename(diagFile)})`)
  const diag = fs.readFileSync(diagFile, 'utf8')
  check(/\[PASS\]/.test(diag) && /\[WARN\]/.test(diag), 'the report lists check results')
  check(diag.includes('App version:') && diag.includes('Electron:'), 'the report has versions')
  check(diag.includes('[probe] opened'), 'the report has the log tail')
  // The exact name as a word; the fixed header sentence says "your user profile" in lower case.
  const userName = os.userInfo().username
  const nameRe = new RegExp(`(?<![A-Za-z0-9])${userName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`)
  check(!nameRe.test(diag.split('\r\n').slice(4).join('\r\n')), 'the report has no user name')
  check(!diag.includes(os.homedir()), 'the report has no profile path')
  check(!diag.includes('ab12cd34ab12cd34'), 'the report has no token-like text')
  check(diag.includes('%USERPROFILE%'), 'paths under the profile are shown as %USERPROFILE%')
  await shot('diagnostics-saved', page.locator('section', { hasText: 'Diagnostics report' }).first())

  // ---- 6. light theme ---------------------------------------------------------------
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await sleep(500)
  await page.locator('nav .nav-item', { hasText: 'Doctor' }).first().click()
  await page.waitForSelector('.doctor-row', { timeout: 30000 })
  await shot('checks-light', page.locator('main.content'))
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Dark', exact: true }).click()
  check(pageErrors.length === 0, `no uncaught page errors (${pageErrors.join('; ')})`)

  // ---- 7. the next start applies the staged restore ------------------------------------
  await browser.close()
  browser = null
  stopApp()
  await sleep(3000)
  check(fs.existsSync(path.join(dataDir, 'restore-staged')), 'the staged restore is still waiting after the app closed')
  check(fs.readFileSync(toolsFile, 'utf8') === changed, 'tools.json is still the changed one before the start')
  log = ''
  startApp()
  page = await connect()
  await page.locator('nav .nav-item', { hasText: 'Doctor' }).first().click()
  await page.waitForSelector('.doctor-row', { timeout: 60000 })
  check(!fs.existsSync(path.join(dataDir, 'restore-staged')), 'the staged folder is gone after the start')
  check(JSON.parse(fs.readFileSync(toolsFile, 'utf8')).cleanLog.length === 0, 'tools.json is the backed-up one again')
  check(fs.existsSync(path.join(dataDir, 'tools.json.bak')) && fs.readFileSync(path.join(dataDir, 'tools.json.bak'), 'utf8') === changed, 'the replaced file was kept as tools.json.bak')
  const helperLog = fs.readFileSync(path.join(dataDir, 'helper.log'), 'utf8')
  check(/restore: replaced tools.json/.test(helperLog), 'the restore is written to the helper log')
  check((await page.locator('text=A restore is waiting').count()) === 0, 'the page no longer says a restore is waiting')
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
