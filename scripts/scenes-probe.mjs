/* global document */
// Drives Scenes (Dashboard panel + the Scene choice on a game's card) in a real window and takes
// docs/screenshots/scenes-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a
//    throwaway data folder: the display, the screen colours and the journal are in memory / in that
//    folder, so nothing on this PC is touched. No game is started.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Ends only the processes it started, through scripts/lib/probe-stop.mjs.
//
// Run: node scripts/scenes-probe.mjs [--out <dir>] [--port 9561]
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
const port = Number(argValue('--port') ?? 9561)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-scenes-probe-long-unique-'))
const dataDir = path.join(work, 'data')
fs.mkdirSync(dataDir)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'))

const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.games = [
  {
    id: 'probe-shooter',
    name: 'Probe Shooter',
    exe: 'gccscenesprobe1.exe',
    bypassProfileId: null,
    boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
    gammaPreset: 'off',
    overlay: false
  }
]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(data, null, 2))

const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let devPid = null
let browser = null

try {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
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
  try {
    await page.waitForSelector('.nav-item', { timeout: 90000 })
  } catch (err) {
    const body = await page.evaluate(() => document.body.innerText.slice(0, 500)).catch(() => '(unreadable)')
    throw new Error(`no navigation in the window (${page.url()}): ${body}
${log.slice(-1500)}`, { cause: err })
  }
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  const shot = async (name, locator) => {
    await sleep(400)
    const file = path.join(outDir, `scenes-${name}.png`)
    await (locator ?? page).screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }

  await page.locator('nav .nav-item', { hasText: 'Dashboard' }).first().click()
  const panel = page.getByTestId('scenes-panel')
  await panel.waitFor({ timeout: 30000 })
  const card = page.locator('section.card', { has: page.locator('h2', { hasText: 'Scenes' }) })

  // ---- make a scene ------------------------------------------------------------------------------
  await page.getByRole('button', { name: 'New scene' }).click()
  const dlg = page.getByRole('dialog')
  await dlg.getByLabel('Name').fill('Competitive')
  await dlg.getByLabel('Refresh rate', { exact: true }).waitFor()
  await dlg.locator('.scene-edit-row', { hasText: 'Refresh rate' }).getByRole('checkbox').check()
  await dlg.locator('.scene-edit-row', { hasText: 'Screen colours' }).getByRole('checkbox').check()
  await dlg.locator('.scene-edit-row', { hasText: 'Power plan' }).getByRole('checkbox').check()
  await shot('editor', dlg)
  await dlg.getByRole('button', { name: 'Save scene' }).click()
  await card.getByText('Competitive').first().waitFor({ timeout: 15000 })
  const saved = readJson('scenes.json')
  check(saved.version === 1 && saved.scenes.length === 1 && saved.scenes[0].name === 'Competitive', 'scenes.json has the scene at version 1')
  check(!JSON.stringify(readJson('data.json')).includes('Competitive'), 'data.json does not hold the scene')

  // ---- preview and apply -------------------------------------------------------------------------
  await card.getByRole('button', { name: 'Review and apply' }).click()
  const pv = page.getByRole('dialog')
  await pv.getByRole('table').waitFor({ timeout: 15000 })
  const pvText = await pv.innerText()
  check(/Refresh rate/.test(pvText) && /Screen colours/.test(pvText) && /Now/.test(pvText), 'the checklist shows each setting, now and the scene value')
  await shot('preview', pv)
  await pv.getByRole('button', { name: 'Apply scene' }).click()
  await card.getByText(/is on/).first().waitFor({ timeout: 20000 })
  const on = readJson('scenes.json')
  check(on.active !== null && on.active.steps.length >= 1, `the scene is on with ${on.active?.steps.length} recorded step(s)`)
  const journal = readJson('journal.json')
  check(journal.entries.some((e) => e.source === 'scene' && e.status === 'applied'), 'the changes are in the restore points (journal.json)')
  await shot('on', card)

  // ---- leave ---------------------------------------------------------------------------------------
  await card.getByRole('button', { name: 'Leave scene' }).first().click()
  await card.getByText(/did not finish|done/).first().waitFor({ timeout: 20000 })
  const off = readJson('scenes.json')
  check(off.active === null, 'Leave scene clears the active record')
  const j2 = readJson('journal.json')
  check(j2.entries.filter((e) => e.source === 'scene').every((e) => e.status === 'restored'), 'every scene entry is marked restored')
  await shot('left', card)

  // ---- game card ------------------------------------------------------------------------------------
  await page.locator('nav .nav-item', { hasText: 'Games' }).first().click()
  await page.getByText('Probe Shooter').first().waitFor({ timeout: 15000 })
  const gameRow = page.locator('details.xh-gamerow', { hasText: 'Scene' }).first()
  await gameRow.locator('summary').click()
  await gameRow.getByLabel('Scene for this game').selectOption({ label: 'Competitive' })
  await sleep(500)
  check(readJson('scenes.json').bindings['probe-shooter']?.sceneId === saved.scenes[0].id && readJson('scenes.json').bindings['probe-shooter'].auto === false, 'the scene is bound to the game and is NOT automatic')
  await gameRow.getByRole('checkbox').check()
  await sleep(500)
  check(readJson('scenes.json').bindings['probe-shooter'].auto === true, 'ticking "apply automatically" is what makes it automatic')
  await shot('game-card', gameRow)

  // ---- light theme --------------------------------------------------------------------------------
  await page.locator('nav .nav-item', { hasText: 'Dashboard' }).first().click()
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  await card.waitFor()
  await shot('panel-light', card)
  await card.getByRole('button', { name: 'Review and apply' }).click()
  await page.getByRole('dialog').getByRole('table').waitFor()
  await shot('preview-light', page.getByRole('dialog'))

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
