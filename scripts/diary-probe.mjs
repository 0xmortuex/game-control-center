/* global document */
// Drives the Play Diary on the Sessions page in a real window and takes docs/screenshots/diary-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a
//    throwaway data folder. sessions.json and diary.json are written by this script (no game is
//    started); the diary's start facts are seeded the way a session start would have written them.
//  - The Markdown save dialog is replaced in safe mode by GCC_DIARY_EXPORT_FILE.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Ends only the processes it started, through scripts/lib/probe-stop.mjs.
//
// Run: node scripts/diary-probe.mjs [--out <dir>] [--port 9585]
import { spawn } from 'node:child_process'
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
const port = Number(argValue('--port') ?? 9585)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-diary-probe-'))
const dataDir = path.join(work, 'data')
const exportFile = path.join(work, 'diary-export.md')
fs.mkdirSync(dataDir)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

// ---- data: one game, three sessions, one aged-out stub -------------------------------------------------
const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.games = [
  {
    id: 'probe-shooter',
    name: 'Probe Shooter',
    exe: 'gccdiaryprobe1.exe',
    bypassProfileId: null,
    boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
    gammaPreset: 'off',
    overlay: false
  }
]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(data, null, 2))

const day = (d) => new Date(Date.now() - d * 86_400_000)
function mkSession(id, daysAgo, minutes, fps, low, boost) {
  const start = day(daysAgo)
  const end = new Date(start.getTime() + minutes * 60000)
  return {
    id,
    gameId: 'probe-shooter',
    gameName: 'Probe Shooter',
    exe: 'gccdiaryprobe1.exe',
    startedAt: start.toISOString(),
    endedAt: end.toISOString(),
    durationMs: minutes * 60000,
    applied: { bypass: null, boost, gamma: null, crosshair: false, overlay: true },
    restore: 'clean',
    endReason: 'game-exited',
    problems: [],
    notes: [],
    clockWarning: false,
    summary: { frames: 100000, avgFps: fps, low1Fps: low, low01Fps: low - 20, spikes: 2, maxFrametimeMs: 30, avgCpuLoad: 40, avgGpuLoad: 90 }
  }
}
const sessions = [mkSession('s-d1', 12, 90, 118.4, 80.2, false), mkSession('s-d2', 6, 120, 141.9, 101.5, true), mkSession('s-d3', 2, 75, 133.0, 92.1, true)]
fs.writeFileSync(path.join(dataDir, 'sessions.json'), JSON.stringify({ version: 5, sessions, active: [], lag: { enabled: true, sensitivity: 'normal' } }, null, 2))

const facts = (driver, hz, plan, preset, tweaks) => ({ driver, refreshHz: hz, powerPlan: plan, boostPreset: preset, tweaks })
const entryFor = (s, f, extra = {}) => ({
  sessionId: s.id,
  gameId: s.gameId,
  gameName: s.gameName,
  startedAt: s.startedAt,
  endedAt: s.endedAt,
  durationMs: s.durationMs,
  avgFps: s.summary.avgFps,
  low1Fps: s.summary.low1Fps,
  facts: f,
  note: '',
  tag: null,
  mood: null,
  ...extra
})
const stubStart = day(40)
const diary = {
  version: 1,
  entries: [
    {
      sessionId: 's-aged-out',
      gameId: 'probe-shooter',
      gameName: 'Probe Shooter',
      startedAt: stubStart.toISOString(),
      endedAt: new Date(stubStart.getTime() + 3_600_000).toISOString(),
      durationMs: 3_600_000,
      avgFps: 101.2,
      low1Fps: 70.0,
      facts: facts('31.0.15.4601', 144, 'Balanced', null, []),
      note: 'First week with the new monitor',
      tag: 'monitor',
      mood: 3
    },
    entryFor(sessions[0], facts('31.0.15.4601', 144, 'Balanced', null, [])),
    entryFor(sessions[1], facts('32.0.15.6094', 144, 'High performance', 'Competitive', ['Minimum processor state'])),
    entryFor(sessions[2], facts('32.0.15.6094', 165, 'High performance', 'Competitive', ['Minimum processor state']))
  ]
}
fs.writeFileSync(path.join(dataDir, 'diary.json'), JSON.stringify(diary, null, 2))

// ---- app -----------------------------------------------------------------------------------------------
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let devPid = null
let browser = null

try {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_DIARY_EXPORT_FILE: exportFile }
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
  await page.setViewportSize({ width: 1280, height: 1100 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  const card = page.locator('section.card', { has: page.locator('h2', { hasText: 'Play diary' }) })
  const shot = async (name) => {
    await sleep(400)
    const file = path.join(outDir, `diary-${name}.png`)
    await card.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }

  await page.locator('nav .nav-item', { hasText: 'Sessions' }).first().click()
  await card.waitFor({ timeout: 30000 })
  await card.locator('.diary-item').first().waitFor({ timeout: 30000 })
  await card.scrollIntoViewIfNeeded()

  // ---- the timeline as seeded -----------------------------------------------------------------------------
  let items = await card.locator('.diary-item').allInnerTexts()
  check(items.length === 4, `the timeline lists three sessions and the aged-out stub (${items.length})`)
  check(items.some((t) => /First week with the new monitor/.test(t) && /Kept note/.test(t)), 'the stub is listed with its note')
  const all = items.join('\n')
  check(/Graphics driver changed from 31\.0\.15\.4601 to 32\.0\.15\.6094/.test(all), 'a driver change is shown on the later session')
  check(/Display refresh rate changed from 144 Hz to 165 Hz/.test(all), 'a refresh rate change is shown')
  check(/Game boost was turned on/.test(all), 'a boost switch change is shown')
  const bw = await card.locator('.diary-bw').innerText()
  check(/Best/.test(bw) && /Worst/.test(bw) && /142 FPS/.test(bw) && /101 FPS/.test(bw), `best and worst are named (${bw.replace(/\s+/g, ' ')})`)

  // ---- add a note through the page ------------------------------------------------------------------------
  const newest = card.locator('.diary-item').first()
  await newest.getByRole('button', { name: 'Add a note' }).click()
  await newest.getByLabel('Note').fill('Switched DLSS to quality; saves are in C:\\Users\\Someone\\Saves')
  await newest.getByLabel('Tag').fill('dlss')
  await newest.getByRole('button', { name: '4', exact: true }).click()
  await newest.getByRole('button', { name: 'Save' }).click()
  await card.getByText('Felt 4 of 5').waitFor({ timeout: 15000 })
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'diary.json'), 'utf8'))
  const mine = stored.entries.find((e) => e.sessionId === 's-d3')
  check(stored.version === 1 && mine.tag === 'dlss' && mine.mood === 4 && /Switched DLSS/.test(mine.note), 'the note, tag and feel are in diary.json')
  check(JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).sessions.every((s) => !('note' in s) && !('mood' in s)), 'sessions.json has no diary fields')
  await shot('timeline-dark')

  // ---- the weekly hours exist -----------------------------------------------------------------------------
  check((await card.locator('.diary-week').count()) === 8, 'eight weeks of hours are drawn')

  // ---- export -----------------------------------------------------------------------------------------------
  await card.getByRole('button', { name: 'Save as Markdown' }).click()
  await card.getByText('Diary saved').waitFor({ timeout: 15000 })
  const md = fs.readFileSync(exportFile, 'utf8')
  check(/# Play diary/.test(md) && /Switched DLSS to quality/.test(md), 'the Markdown file has the note')
  check(!/[A-Za-z]:\\|gccdiaryprobe1|Someone/.test(md), 'the Markdown has no path, program name or typed path')

  // ---- light theme ------------------------------------------------------------------------------------------
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  await card.scrollIntoViewIfNeeded()
  await shot('timeline-light')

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
