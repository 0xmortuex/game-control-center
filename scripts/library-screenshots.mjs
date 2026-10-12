// Takes the Library screenshots in docs/screenshots/library-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a
//    throwaway data folder: no gamma, boost, helper, DNS or hotkey change reaches the system,
//    and the real %APPDATA% data is not touched. Reading (installed-game detection, the
//    process list, ping) is real and read-only.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Closes what it started by its exact PID (and that process's own children).
//
// Run: node scripts/library-screenshots.mjs [--out <dir>] [--port 9333]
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
const port = Number(argValue('--port') ?? 9333)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-library-shots-'))
fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
const pid = child.pid
console.log('started dev app, PID', pid, 'data folder', dataDir)
let log = ''
child.stdout.on('data', (d) => (log += d))
child.stderr.on('data', (d) => (log += d))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function stop() {
  if (pid === undefined) return
  // /T = this PID and the processes it started; nothing is selected by name.
  const r = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8' })
  console.log('stopped PID', pid, (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] ?? '')
}

let browser
try {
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
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })

  const shot = async (name, locator) => {
    await sleep(500)
    const file = path.join(outDir, `library-${name}.png`)
    if (locator) await locator.screenshot({ path: file })
    else await page.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }
  const openLibrary = async () => {
    await page.locator('nav .nav-item', { hasText: 'Library' }).first().click()
    await page.waitForSelector('.lib-card', { timeout: 30000 })
    // Detection runs on page load; wait until the "Looking for installed games" status is gone.
    await page.getByText('Looking for installed games').waitFor({ state: 'detached', timeout: 60000 })
    await sleep(600)
  }
  const openGame = async (name) => {
    await page.locator('.lib-card', { hasText: name }).first().click()
    await page.waitForSelector('.lib-actions', { timeout: 15000 })
    await sleep(800)
  }
  const back = async () => {
    await page.getByRole('button', { name: 'Back to the library' }).click()
    await page.waitForSelector('.lib-card')
  }

  await openLibrary()
  await shot('list')

  await page.getByRole('searchbox').fill('racing')
  await sleep(300)
  await shot('search-racing')
  await page.getByRole('searchbox').fill('')

  await openGame('Roblox (Roblox Player)')
  await shot('roblox-detail')
  const bypass = page.locator('section[aria-label="Bypass"]')
  await bypass.scrollIntoViewIfNeeded()
  await shot('turkey-evidence', bypass)
  await back()

  await openGame('Counter-Strike 2')
  await shot('unverified-detail')
  await back()

  // Light theme
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await sleep(600)
  await openLibrary()
  await openGame('Roblox (Roblox Player)')
  await shot('light-detail')
  await back()
  await shot('light-list')
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Dark', exact: true }).click()
} finally {
  if (browser) await browser.close().catch((e) => console.error('disconnect failed:', e.message))
  await stop()
  await sleep(1000)
  fs.rmSync(dataDir, { recursive: true, force: true })
}
