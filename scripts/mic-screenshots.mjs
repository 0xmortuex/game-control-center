/* global document -- used inside page.waitForFunction, which runs in the page */
// Drives the Microphone page in safe mode and takes docs/screenshots/microphone-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a
//    throwaway data folder. No gamma, boost, helper, DNS or hotkey change reaches the system.
//  - The engine is the FAKE engine (tests/fixtures/fake-mic-engine.mjs): no audio device is opened,
//    and micboost.exe / its settings.json are never touched. The import reads a COPY of the
//    settings shape from tests/fixtures.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app. Closes what it started by its exact PID (and that process's children).
//
// Run: node scripts/mic-screenshots.mjs [--out <dir>] [--port 9344]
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
const port = Number(argValue('--port') ?? 9344)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-mic-shots-'))
fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))
const importCopy = path.join(dataDir, 'micboost-settings-copy.json')
const fixture = JSON.parse(fs.readFileSync(path.join(root, 'tests', 'fixtures', 'micboost-settings.json'), 'utf8'))
fs.writeFileSync(importCopy, JSON.stringify({ ...fixture, show_numbers: true }, null, 2))

const fakeEngine = path.join(root, 'tests', 'fixtures', 'fake-mic-engine.mjs')
const settings = {
  auto_level: true, target: -14, drive: 3, clarity: 7, denoise: 0.7, gain: 10, threshold: -24, ratio: 3, makeup: 6, gate: true,
  gate_threshold: -52, gate_range: 60, highpass: 80, release: 80, ceiling: -1, max_boost: 45, level_speed: 1200, call_safe: false,
  preset: 'Clear', input_name: null, output_name: null, monitor_name: null
}
fs.writeFileSync(
  path.join(dataDir, 'mic.json'),
  JSON.stringify({ version: 1, app: { startProcessing: false, startMinimised: false, enginePath: fakeEngine, importPath: null }, settings, extra: {} }, null, 2)
)

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
const pid = child.pid
console.log('started dev app, PID', pid, 'data folder', dataDir)
let log = ''
child.stdout.on('data', (d) => (log += d))
child.stderr.on('data', (d) => (log += d))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function stop() {
  if (pid === undefined) return
  // Each PID is ended on its own after its live command line proves it is this run's; no tree kill, nothing by name.
  const r = stopDevApp({ pid, port, cli, dataDir, root })
  if (r.notKilled.length > 0) console.log('NOT ended:', r.notKilled.join(', '))
}

let browser
let failed = false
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
  await page.setViewportSize({ width: 1280, height: 1500 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })

  const shot = async (name) => {
    await sleep(500)
    const file = path.join(outDir, `microphone-${name}.png`)
    await page.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }
  const expect = (cond, what) => {
    if (!cond) throw new Error(`check failed: ${what}`)
    console.log('ok:', what)
  }

  await page.locator('nav .nav-item', { hasText: 'Audio' }).first().click()
  await page.getByRole('heading', { name: 'Audio', level: 1 }).waitFor({ timeout: 15000 })
  await page.getByRole('button', { name: 'Microphone', exact: true }).click() // the Microphone tab
  // Opening the page starts the (idle) engine so the device lists are real.
  await page.waitForFunction(() => [...document.querySelectorAll('select option')].some((o) => (o.textContent ?? '').includes('Fake USB Mic')), null, { timeout: 30000 })
  const inputs = await page.locator('select').first().locator('option').allInnerTexts()
  console.log('input options:', inputs.join(' | '))
  expect(inputs.some((t) => t.includes('Fake USB Mic')), 'the fake engine device list reaches the page')
  await shot('idle')

  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await page.getByText('Microphone on', { exact: true }).waitFor({ timeout: 15000 })
  await sleep(2500)
  const meter = await page.getByRole('meter', { name: 'Mic', exact: true }).getAttribute('aria-valuetext')
  console.log('mic meter:', meter)
  expect(meter !== null && meter !== 'silent', 'the mic meter moves while running')
  await shot('running')

  await page.getByRole('button', { name: 'Loud', exact: true }).click()
  await sleep(700)
  expect((await page.locator('.card-head .badge').first().innerText()).includes('Loud'), 'preset Loud is shown')

  // A slider move makes the sound Custom (keyboard inside the page, over the DevTools protocol).
  await page.getByLabel(/^Clarity/).focus()
  await page.keyboard.press('ArrowLeft')
  await sleep(600)
  expect((await page.locator('.card-head .badge').first().innerText()).includes('Custom'), 'moving a slider switches to Custom')
  await shot('custom')

  const hear = page.getByRole('switch', { name: 'Hear yourself' })
  await hear.click()
  await sleep(500)
  expect((await hear.getAttribute('aria-checked')) === 'true', 'Hear yourself turns on while running')

  await page.getByLabel('micboost settings file').fill(importCopy)
  await page.getByRole('button', { name: 'Import from micboost' }).click()
  await page.getByText('Imported 22 settings').waitFor({ timeout: 10000 })
  await page.getByText('Kept unknown keys: show_numbers').waitFor({ timeout: 5000 })
  await shot('import')

  // Light theme
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await sleep(500)
  await page.locator('nav .nav-item', { hasText: 'Audio' }).first().click()
  await page.getByRole('heading', { name: 'Audio', level: 1 }).waitFor()
  await sleep(1500)
  await shot('light')
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Dark', exact: true }).click()
  await page.locator('nav .nav-item', { hasText: 'Audio' }).first().click()
  await sleep(500)
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await page.getByText('Microphone off', { exact: true }).waitFor({ timeout: 10000 })
  console.log('probe finished')
} catch (err) {
  failed = true
  console.error('PROBE FAILED:', err instanceof Error ? err.message : err)
} finally {
  await browser?.close().catch(() => undefined)
  stop()
  await sleep(1000)
  fs.rmSync(dataDir, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
