// Takes the Library screenshots in docs/screenshots/library-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a
//    throwaway data folder: no gamma, boost, helper, DNS or hotkey change reaches the system,
//    and the real %APPDATA% data is not touched.
//  - Installed-game detection reads a FIXTURE Steam tree written into the throwaway folder
//    (GCC_LIBRARY_FIXTURE, honoured only in safe mode), never this PC's Steam library.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Closes what it started by its exact PID (and that process's own children).
//
// Run: node scripts/library-screenshots.mjs [--out <dir>] [--port 9333]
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
const port = Number(argValue('--port') ?? 9333)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-library-shots-'))
fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))

// A small fixture Steam library: some games that have a preset, some that do not, and tools.
const fixtureDir = path.join(dataDir, 'fixture')
const steamapps = path.join(fixtureDir, 'Steam', 'steamapps')
const acf = (appid, name, installdir) => `"AppState"\n{\n\t"appid"\t\t"${appid}"\n\t"name"\t\t"${name}"\n\t"installdir"\t\t"${installdir}"\n}\n`
const fixtureApps = [
  [1808500, 'ARC Raiders', 'ARC Raiders', ['PioneerGame.exe', 'Pioneer\\Binaries\\Win64\\PioneerGame-Win64-Shipping.exe']],
  [553850, 'HELLDIVERS 2', 'Helldivers 2', ['bin\\helldivers2.exe']],
  [1245620, 'ELDEN RING', 'ELDEN RING', ['Game\\eldenring.exe']],
  [1938090, 'Call of Duty', 'Call of Duty', ['cod.exe']],
  [2900001, 'Neon Courier', 'Neon Courier', ['NeonCourier.exe', 'Binaries\\Win64\\NeonCourier-Win64-Shipping.exe', 'unins000.exe']],
  [2900002, 'Tiny Harbor Tales', 'TinyHarbor', ['TinyHarbor.exe', 'launcher.exe']],
  [2900003, 'Frostpunk Quest', 'FrostpunkQuest', ['fq.exe']],
  [228980, 'Steamworks Common Redistributables', 'Steamworks Shared', ['x.dll']],
  [431960, 'Wallpaper Engine', 'wallpaper_engine', ['wallpaper32.exe']],
  [1493710, 'Proton Experimental', 'Proton - Experimental', ['proton']]
]
fs.mkdirSync(steamapps, { recursive: true })
fs.writeFileSync(path.join(steamapps, 'libraryfolders.vdf'), '"libraryfolders"\n{\n}\n')
for (const [appid, name, dirName, files] of fixtureApps) {
  fs.writeFileSync(path.join(steamapps, `appmanifest_${appid}.acf`), acf(appid, name, dirName))
  for (const rel of files) {
    const full = path.join(steamapps, 'common', dirName, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, '')
  }
}

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_LIBRARY_FIXTURE: fixtureDir }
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
  const r = stopLikeTaskkill(pid, { port, dataDir, root })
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

  // 253 entries, listed with the fixture's installed games first.
  const status = (await page.locator('div.small.muted[role="status"]').first().innerText()).trim()
  console.log('status line:', status)
  if (!/^253 entries shown/.test(status)) throw new Error(`expected "253 entries shown", saw: ${status}`)
  const cards = await page.locator('.lib-grid .lib-card:not(.lib-card-static)').count()
  if (cards !== 253) throw new Error(`expected 253 entry cards, found ${cards}`)
  await shot('list-253')

  // The section for installed Steam apps without a preset.
  const noPreset = page.locator('section[aria-label="Installed, no preset yet"]')
  await noPreset.waitFor({ timeout: 15000 })
  const unmatchedNames = await noPreset.locator('.lib-card-title').allInnerTexts()
  console.log('installed, no preset yet:', unmatchedNames.join(' | '))
  for (const wanted of ['Neon Courier', 'Tiny Harbor Tales', 'Frostpunk Quest']) {
    if (!unmatchedNames.includes(wanted)) throw new Error(`"${wanted}" is missing from "Installed, no preset yet"`)
  }
  for (const tool of ['Steamworks Common Redistributables', 'Wallpaper Engine', 'Proton Experimental']) {
    if (unmatchedNames.includes(tool)) throw new Error(`"${tool}" should not be listed as a game`)
  }
  await noPreset.scrollIntoViewIfNeeded()
  await shot('no-preset', noPreset)
  await noPreset.getByRole('button', { name: 'Create a basic profile for Neon Courier' }).click()
  await page.getByRole('dialog').waitFor({ timeout: 10000 })
  await sleep(600)
  await shot('basic-profile')
  await page.getByRole('button', { name: 'Cancel' }).click()

  // Search checks the owner asked for.
  const searchTitles = async (q) => {
    await page.getByRole('searchbox').fill(q)
    await sleep(300)
    return (await page.locator('.lib-grid .lib-card-title').allInnerTexts()).filter((t) => !unmatchedNames.includes(t))
  }
  const arc = await searchTitles('arc raiders')
  const hell = await searchTitles('helldivers')
  const elden = await searchTitles('elden')
  const appId = await searchTitles('1808500')
  console.log('search "arc raiders":', arc.join(' | '))
  console.log('search "helldivers":', hell.join(' | '))
  console.log('search "elden":', elden.join(' | '))
  console.log('search "1808500":', appId.join(' | '))
  if (arc.length !== 1 || arc[0] !== 'ARC Raiders') throw new Error('search "arc raiders" did not return exactly ARC Raiders')
  if (!hell.includes('HELLDIVERS 2')) throw new Error('search "helldivers" did not return HELLDIVERS 2')
  if (!elden.includes('ELDEN RING') || elden.length < 2) throw new Error('search "elden" did not return the Elden Ring entries')
  if (appId.length !== 1 || appId[0] !== 'ARC Raiders') throw new Error('search by Steam app id 1808500 did not return exactly ARC Raiders')
  await page.getByRole('searchbox').fill('')

  await openGame('ARC Raiders')
  await shot('arc-raiders')
  await back()

  // A shared program name: cod.exe belongs to two Call of Duty entries.
  await openGame('Call of Duty (Steam)')
  await page.getByText("Shared or generic program name: matched only inside the game's own folder.").first().waitFor({ timeout: 10000 })
  await shot('weak-name')
  await back()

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
