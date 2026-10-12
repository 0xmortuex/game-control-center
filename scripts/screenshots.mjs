// Takes the README screenshots.
//  - Runs the BUILT app (out/) with GCC_SAFE_MODE=1: no gamma, boost, helper,
//    DNS or hotkey changes reach the system; reads (process list, ping, DNS) are real.
//  - Uses a throwaway data folder, so the real %APPDATA% data is not touched.
//  - Clicks happen inside the page through the DevTools protocol, never OS input.
//  - Closes the app it started, by its PID.
// Run: pnpm screenshots
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
// --exe <path> runs a packaged build instead of the dev build; --out <dir> saves elsewhere.
const argValue = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const packagedExe = argValue('--exe')
const outDir = argValue('--out') ?? path.join(root, 'docs', 'screenshots')
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-screens-'))

// Demo data: the default Roblox profile plus a boost list so the preview has content.
const defaults = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(defaults, null, 2))

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
delete env.ELECTRON_RENDERER_URL

const electronExe = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const app = await electron.launch({ executablePath: packagedExe ?? electronExe, args: packagedExe ? [] : [root], env, cwd: root })
const pid = app.process().pid
console.log('started app, PID', pid)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function isAlive(p) {
  try {
    process.kill(p, 0)
    return true
  } catch {
    return false
  }
}

try {
  const win = await app.firstWindow()
  await win.waitForSelector('.nav-item', { timeout: 20000 })
  await sleep(12000) // let the ping graphs fill a little

  const shot = async (name) => {
    await sleep(400)
    await win.screenshot({ path: path.join(outDir, `${name}.png`) })
    console.log('saved', name)
  }
  const nav = async (label, wait = 900) => {
    await win.locator('nav .nav-item', { hasText: label }).first().click()
    await sleep(wait)
  }

  await shot('dashboard')
  await nav('Games')
  await shot('games')
  await nav('Bypass')
  await shot('bypass')
  await nav('Game boost')
  await win.getByRole('button', { name: 'Preview now' }).click()
  await win.waitForSelector('.plan-section', { timeout: 15000 })
  await shot('boost-preview')
  await nav('Network', 6000)
  await shot('network')
  await nav('Overlay')
  await shot('overlay-settings')
  await nav('Gamma light')
  await shot('gamma')
  await nav('Settings')
  await shot('settings')

  // Light theme
  await win.getByRole('button', { name: 'Light', exact: true }).click()
  await sleep(600)
  await nav('Dashboard', 2500)
  await shot('dashboard-light')
  await nav('Settings')
  await win.getByRole('button', { name: 'Dark', exact: true }).click()

  // The real overlay window
  await nav('Overlay')
  await win.getByRole('button', { name: 'Show overlay' }).click()
  const overlay = await app.waitForEvent('window', { timeout: 10000 })
  await overlay.waitForSelector('.ov-card', { timeout: 10000 })
  await sleep(3500)
  await overlay.locator('.ov-card').screenshot({ path: path.join(outDir, 'overlay-window.png') })
  console.log('saved overlay-window')
} finally {
  await app.close().catch((e) => console.error('close failed:', e.message))
  await sleep(1500)
  if (pid !== undefined && isAlive(pid)) {
    console.log('app still running, stopping PID', pid)
    process.kill(pid)
  }
  fs.rmSync(dataDir, { recursive: true, force: true })
}
