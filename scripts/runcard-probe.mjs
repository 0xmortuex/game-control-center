/* global document */
// Drives Run Card (Share this run) and Friend exchange in a real window and takes
// docs/screenshots/runcard-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a
//    throwaway data folder. The sessions are written into that folder by this script (no game is
//    started), and the "friend's" card is made by this script with its own hash code, so the
//    probe also checks the card format from outside the app's code.
//  - File dialogs are replaced in safe mode by GCC_RUNCARD_SAVE_FILE / GCC_RUNCARD_OPEN_FILE.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Ends only the processes it started, through scripts/lib/probe-stop.mjs.
//
// Run: node scripts/runcard-probe.mjs [--out <dir>] [--port 9548]
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { stopDevApp } from './lib/probe-stop.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const argValue = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const outDir = argValue('--out') ?? path.join(root, 'docs', 'screenshots')
const port = Number(argValue('--port') ?? 9548)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-runcard-probe-'))
const dataDir = path.join(work, 'data')
const saveFile = path.join(work, 'my-run.gcc-runcard.json')
const friendFile = path.join(work, 'friend.gcc-runcard.json')
const clipboardFile = path.join(work, 'clipboard.txt')
fs.mkdirSync(dataDir)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

// ---- data: one game, two sessions ----------------------------------------------------------------
const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.games = [
  {
    id: 'probe-shooter',
    name: 'Probe Shooter',
    exe: 'gccruncardprobe1.exe',
    bypassProfileId: null,
    boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
    gammaPreset: 'off',
    overlay: false
  }
]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(data, null, 2))

const verdict = {
  v: 1,
  kind: 'gpu-bound',
  confidence: 0.82,
  level: 'high',
  activeSec: 1500,
  totalSec: 1800,
  evidence: { fpsAvg: 142, gpuAvg: 96, gpuHighSec: 1400, cpuAvg: 40, maxCoreAvg: 55, maxCoreP95: 70, ramFreeMinPct: 40, commitMaxPct: 50, diskAvg: 3, diskP95: 8, gpuTempMax: 71, cpuTempMax: 60, clockRatioMin: 0.97, frametimeCv: 0.12, spikeSec: 2, spikeDiskSec: 0, pingAvg: null, pingP95: null, capFps: null },
  secondary: null,
  inferred: false,
  missing: []
}
function hist(peakBins) {
  const counts = new Array(24).fill(0)
  for (const [i, c] of peakBins) counts[i] = c
  const total = counts.reduce((a, b) => a + b, 0)
  return counts.map((c) => Math.round((c * 1000) / total))
}
const mySessions = [
  {
    id: 's-probe-1',
    gameId: 'probe-shooter',
    gameName: 'Probe Shooter',
    exe: 'gccruncardprobe1.exe',
    startedAt: '2026-10-12T18:00:00.000Z',
    endedAt: '2026-10-12T18:30:00.000Z',
    durationMs: 1_800_000,
    applied: { bypass: null, boost: true, gamma: null, crosshair: false, overlay: true },
    restore: 'clean',
    endReason: 'game-exited',
    problems: [],
    notes: [],
    clockWarning: false,
    summary: { frames: 255000, avgFps: 141.8, low1Fps: 96.3, low01Fps: 71.0, spikes: 3, maxFrametimeMs: 41.2, avgCpuLoad: 38, avgGpuLoad: 94, bottleneck: verdict, histogram: hist([[3, 5], [4, 20], [5, 40], [6, 20], [7, 10], [9, 3], [12, 2]]) }
  }
]
fs.writeFileSync(path.join(dataDir, 'sessions.json'), JSON.stringify({ version: 4, sessions: mySessions, active: [], lag: { enabled: true, sensitivity: 'normal' } }, null, 2))

// ---- the friend's card, sealed here with the documented hash ---------------------------------------
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  return JSON.stringify(v)
}
function seal(card, appVersion = '0.9.0', createdAt = '2026-10-10T20:00:00.000Z') {
  const hash = createHash('sha256').update(canonical(['gcc-runcard', 1, appVersion, createdAt, card]), 'utf8').digest('hex')
  return { format: 'gcc-runcard', version: 1, appVersion, createdAt, card, hash }
}
const friendCard = {
  game: 'Probe Shooter',
  date: '2026-10-10',
  durationSec: 2400,
  frames: 400000,
  avgFps: 188.4,
  low1Fps: 121.7,
  low01Fps: 90.2,
  histogram: hist([[2, 10], [3, 30], [4, 35], [5, 15], [6, 6], [8, 3], [13, 1]]),
  bottleneck: { kind: 'frame-cap', confidence: 0.7, level: 'medium' },
  throttleShare: null,
  lag: { frametime: 1, 'fps-drop': 0, ping: 2 },
  settings: { resolution: '2560x1440', preset: 'Medium', boostPreset: 'Competitive', tweaks: ['Minimum processor state', 'USB selective suspend'] },
  hardware: { gpu: 'NVIDIA GeForce RTX 4080', cpu: 'AMD Ryzen 7 7800X3D 8-Core Processor', ramGb: 32, osBuild: 'Windows 10.0.26100' },
  note: 'Ranked match, window mode off'
}
fs.writeFileSync(friendFile, JSON.stringify(seal(friendCard), null, 2))

// ---- app ----------------------------------------------------------------------------------------------
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let devPid = null
let browser = null

try {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_RUNCARD_SAVE_FILE: saveFile, GCC_RUNCARD_OPEN_FILE: friendFile, GCC_RUNCARD_CLIPBOARD_FILE: clipboardFile }
  delete env.ELECTRON_RENDERER_URL
  const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  devPid = child.pid
  console.log('started dev app, PID', devPid, 'port', port, 'data folder', dataDir)
  let log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  let ready = false
  for (let i = 0; i < 120 && !ready; i++) {
    try {
      ready = (await fetch(`http://127.0.0.1:${port}/json/version`)).ok
    } catch {
      await sleep(500)
    }
  }
  if (!ready) throw new Error(`the app did not open the debugging port ${port} in time.\n${log.slice(-2000)}`)
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  const isMain = (p) => !/overlay|crosshair|sounds/.test(p.url())
  let page = context.pages().find(isMain)
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = context.pages().find(isMain)
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 1000 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  const shot = async (name, locator) => {
    await sleep(400)
    const file = path.join(outDir, `runcard-${name}.png`)
    await (locator ?? page).screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }

  await page.locator('nav .nav-item', { hasText: 'Sessions' }).first().click()
  await page.waitForSelector('.sessions-row', { timeout: 30000 })

  // ---- make a card -------------------------------------------------------------------------------------
  await page.locator('.sessions-row-head').first().click()
  await page.getByRole('button', { name: 'Share this run' }).click()
  const dlg = page.getByRole('dialog')
  await dlg.waitFor()
  await dlg.getByText('Average FPS').first().waitFor({ timeout: 20000 })
  await dlg.getByLabel('Resolution (type it)').fill('1920x1080')
  await dlg.getByLabel('In-game preset (type it)').fill('Low, DLSS quality')
  await dlg.getByLabel('Note (shown to whoever opens the card)').fill('Saved from D:\\Games\\Probe at 10.0.0.5, mail me@example.com')
  await dlg.getByText('1920x1080').first().waitFor({ timeout: 30000 })
  const text = await dlg.innerText()
  check(/141\.8/.test(text) && /1920x1080/.test(text), `the preview shows the FPS and the typed resolution (dialog text: ${text.replace(/\s+/g, ' ').slice(0, 900)})`)
  check(/Hardware that will be shared:/.test(text), 'the preview names the hardware that will be shared')
  await shot('share', dlg)

  // Hardware GPU off; the preview line must drop it.
  const before = await dlg.getByText(/Hardware that will be shared:/).innerText()
  await dlg.getByLabel('Graphics card model').uncheck()
  await sleep(200)
  const after = await dlg.getByText(/Hardware that will be shared:/).innerText()
  check(before !== after, `switching the graphics card off changes the preview (${before} -> ${after})`)

  await dlg.getByRole('button', { name: 'Save as file' }).click()
  await dlg.getByText('Saved', { exact: true }).waitFor({ timeout: 15000 })
  const saved = JSON.parse(fs.readFileSync(saveFile, 'utf8'))
  check(saved.format === 'gcc-runcard' && saved.version === 1 && /^[0-9a-f]{64}$/.test(saved.hash), 'the saved file is a gcc-runcard v1 with a hash')
  check(saved.card.hardware.gpu === null && typeof saved.card.hardware.cpu === 'string', 'the graphics card was left out, the processor kept')
  check(saved.card.settings.resolution === '1920x1080' && saved.card.game === 'Probe Shooter', 'typed settings and game name are in the file')
  const fileText = fs.readFileSync(saveFile, 'utf8')
  check(!/[A-Za-z]:\\|10\.0\.0\.5|example\.com|gccruncardprobe1|\.exe/.test(fileText), 'no path, address, e-mail or program name is in the file')
  check(/<removed>/.test(saved.card.note), 'the note had its path, address and e-mail masked')
  // The same card, independently re-hashed.
  const again = createHash('sha256').update(canonical([saved.format, saved.version, saved.appVersion, saved.createdAt, saved.card]), 'utf8').digest('hex')
  check(again === saved.hash, "the file's hash matches an independent computation")

  await dlg.getByRole('button', { name: 'Copy as code' }).click()
  await dlg.getByText('Code copied').waitFor({ timeout: 15000 })
  check(true, 'Copy as code reports the code is on the clipboard')
  await shot('share-saved', dlg)
  const code = fs.readFileSync(clipboardFile, 'utf8')
  check(typeof code === 'string' && code.startsWith('GCC-RC1-') && code.length < 8192, `a code was made (${code.length} characters)`)
  await dlg.getByRole('button', { name: 'Close' }).click()

  // ---- friend exchange: open a file ------------------------------------------------------------------
  await page.getByRole('button', { name: 'Open a card file' }).click()
  const cmp = page.getByRole('dialog')
  await cmp.getByText('Their card').waitFor({ timeout: 15000 })
  await cmp.getByText(/Different hardware: not a fair comparison/).waitFor({ timeout: 15000 })
  const cmpText = await cmp.innerText()
  check(/One run each is noisy/.test(cmpText), 'the comparison says one run each is noisy')
  check(/not a fair comparison, shown for reference/.test(cmpText), 'FPS differences are labelled "not a fair comparison"')
  check(/Resolution: you have nothing entered, the other card has 2560x1440/.test(cmpText), 'it lists the setting differences')
  check(/USB selective suspend/.test(cmpText), 'it lists the tweak that only the other card has')
  await shot('compare', cmp)
  await cmp.locator('.runcard-hist').scrollIntoViewIfNeeded()
  await shot('histogram', cmp.locator('.runcard-hist'))
  await cmp.getByRole('button', { name: 'Close' }).click()
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'runcards.json'), 'utf8'))
  check(stored.version === 1 && stored.cards.length === 1, 'the card is stored in runcards.json')
  const settingsBefore = fs.readFileSync(path.join(dataDir, 'data.json'), 'utf8')
  check(JSON.parse(settingsBefore).games.length === 1, 'the app settings file is unchanged by the import')

  // ---- friend exchange: paste codes, refuse a damaged one ---------------------------------------------
  const paste = page.getByLabel('Paste a code or the text of a card file')
  const flipped = code.slice(0, 40) + (code[40] === 'A' ? 'B' : 'A') + code.slice(41)
  await paste.fill(flipped)
  await page.getByRole('button', { name: 'Read this card' }).click()
  await page.getByText('This card was not accepted').waitFor({ timeout: 15000 })
  check(/does not check out/.test(await page.locator('.notice, [role="alert"], [role="status"]').allInnerTexts().then((t) => t.join(' '))), 'a changed character is refused with a plain sentence')
  await shot('refused', page.locator('section.card', { has: page.locator('h2', { hasText: 'Friend exchange' }) }))

  const injected = JSON.stringify({ ...JSON.parse(fs.readFileSync(friendFile, 'utf8')), card: { ...friendCard, exe: 'valorant.exe' } })
  await paste.fill(injected)
  await page.getByRole('button', { name: 'Read this card' }).click()
  await page.getByText(/does not allow \("card.exe"\)/).waitFor({ timeout: 15000 })
  check(true, 'a card with an extra field (exe) is refused by the allow-list')

  await paste.fill(code)
  await page.getByRole('button', { name: 'Read this card' }).click()
  const own = page.getByRole('dialog')
  await own.getByText('Their card').waitFor({ timeout: 15000 })
  await own.getByText(/reasonably comparable|not a fair comparison/i).first().waitFor({ timeout: 30000 })
  check(true, 'a pasted code opens its comparison')
  await own.getByRole('button', { name: 'Close' }).click()
  const list = await page.locator('.runcard-item').allInnerTexts()
  check(list.length === 2, `two imported cards are listed (${list.length})`)
  await shot('imported', page.locator('section.card', { has: page.locator('h2', { hasText: 'Friend exchange' }) }))

  // ---- delete -------------------------------------------------------------------------------------------
  await page.locator('.runcard-item').first().getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click()
  await sleep(500)
  check((await page.locator('.runcard-item').count()) === 1, 'a card can be deleted')

  // ---- light theme ----------------------------------------------------------------------------------------
  await page.locator('.sessions-row-head').first().click().catch(() => undefined)
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  await page.locator('.runcard-item').first().getByRole('button', { name: 'Compare' }).click()
  await page.getByRole('dialog').getByText('Their card').waitFor()
  await shot('compare-light', page.getByRole('dialog'))

  check(pageErrors.length === 0, `no page errors (${pageErrors.join('; ')})`)
  console.log('ALL CHECKS PASSED')
} catch (err) {
  console.error(String(err?.stack ?? err))
  process.exitCode = 1
} finally {
  if (browser) await browser.close().catch(() => undefined)
  if (devPid !== null) stopDevApp({ pid: devPid, port, cli, dataDir, root })
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  } catch (err) {
    console.log(`could not remove the throwaway folder ${work}: ${err.message}`)
  }
}
