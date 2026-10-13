// Drives the Advanced boost section in a real window and takes docs/screenshots/boost2-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a throwaway
//    data folder. In safe mode every system change is only logged, so nothing on this PC is changed;
//    the reads (power plan, registry values, CPU layout) are real.
//  - Starts ONE dummy "game": a copy of PING.EXE named DemoBoostGame.exe in a temp folder, which the
//    demo profile points at. It is stopped by its exact PID.
//  - Seeds boost-compare.json with SYNTHETIC runs (made up here, labelled "fixture" in the output) so
//    the Compare panel has something to show; the live "no readings" state is driven for real.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//
// Run: node scripts/boost2-probe.mjs [--out <dir>] [--port 9351]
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
const port = Number(argValue('--port') ?? 9351)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-boost2-probe-'))
const dummyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-boost2-dummy-'))

const demo = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
demo.games[0].exe = 'DemoBoostGame.exe'
demo.games[0].name = 'Demo Shooter'
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(demo, null, 2))
const gameId = demo.games[0].id

// ---- synthetic compare runs (FIXTURE) -------------------------------------------------------------
function noise(seed) {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296 - 0.5
  }
}
function fixtureRun(id, boostOn, fps, seed, hoursAgo) {
  const rnd = noise(seed)
  const secs = 240
  const blocks = { fpsAvg: [], fps1Low: [], fps01Low: [], cpuLoad: [], gpuLoad: [] }
  for (let b = 0; b < secs / 10; b++) {
    const f = fps + rnd() * 8
    blocks.fpsAvg.push(f)
    blocks.fps1Low.push(f * 0.68 + rnd() * 3)
    blocks.fps01Low.push(f * 0.5 + rnd() * 3)
    blocks.cpuLoad.push(41 + rnd() * 3)
    blocks.gpuLoad.push(93 + rnd() * 2)
  }
  return {
    id,
    gameId,
    gameName: 'Demo Shooter',
    startedAt: new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString(),
    seconds: secs,
    boostOn,
    applied: boostOn ? ['power.minProcessor', 'game.ecoQosOff'] : [],
    fpsSource: true,
    blocks,
    counts: { fpsAvg: secs, fps1Low: secs, fps01Low: secs, cpuLoad: secs, gpuLoad: secs }
  }
}
fs.writeFileSync(
  path.join(dataDir, 'boost-compare.json'),
  JSON.stringify({ version: 1, runs: [fixtureRun('c-fix-a1', false, 141, 1, 5), fixtureRun('c-fix-b1', true, 147, 2, 4), fixtureRun('c-fix-a2', false, 143, 3, 3), fixtureRun('c-fix-b2', true, 149, 4, 2)] }, null, 2)
)
console.log('fixture: boost-compare.json holds 4 SYNTHETIC runs (not measured on this PC)')

// ---- the dummy game --------------------------------------------------------------------------------
const dummyExe = path.join(dummyDir, 'DemoBoostGame.exe')
fs.copyFileSync('C:\\Windows\\System32\\PING.EXE', dummyExe)
const dummy = spawn(dummyExe, ['-n', '2000', '127.0.0.1'], { windowsHide: true, stdio: 'ignore' })
console.log('started dummy game, PID', dummy.pid)

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
const pid = child.pid
console.log('started dev app, PID', pid, 'data folder', dataDir)
let log = ''
child.stdout.on('data', (d) => (log += d))
child.stderr.on('data', (d) => (log += d))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

// Cleanup rules (a pattern or stale-PID kill once closed programs that were not ours):
//  - nothing is killed by name, and taskkill /T is never used;
//  - a PID is only ended after its LIVE ExecutablePath and CommandLine are read again and prove it
//    is ours: the exact dummy copy this script made, or a command line holding this run's unique
//    throwaway folder (the dev app's children all carry it) or its unique debugging port;
//  - when the check fails the PID is NOT killed and is reported.
function liveProcessInfo(p) {
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(p)}' | Select-Object ProcessId, ExecutablePath, CommandLine | ConvertTo-Json -Compress`],
    { encoding: 'utf8' }
  )
  const text = (r.stdout || '').trim()
  if (text === '') return null
  const o = JSON.parse(text)
  return { pid: o.ProcessId, exe: o.ExecutablePath ?? '', cmd: o.CommandLine ?? '' }
}

function listOurProcesses() {
  // Every process whose live command line holds the unique throwaway data folder of THIS run.
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', "@(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, ExecutablePath, CommandLine) | ConvertTo-Json -Compress"],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  )
  const rows = JSON.parse((r.stdout || '[]').trim() || '[]')
  return (Array.isArray(rows) ? rows : [rows])
    .map((o) => ({ pid: o.ProcessId, ppid: o.ParentProcessId, exe: o.ExecutablePath ?? '', cmd: o.CommandLine ?? '' }))
    // our unique data folder in the live command line, or a direct child of our dev server that runs from this checkout's node_modules (the Electron main process)
    .filter((o) => o.pid !== process.pid && (o.cmd.includes(dataDir) || (o.ppid === pid && o.exe.toLowerCase().startsWith(path.join(root, 'node_modules').toLowerCase()))))
}

const notKilled = []
function killIfOurs(p, label, isOurs) {
  if (p === undefined) return
  const live = liveProcessInfo(p)
  if (live === null) {
    console.log('already gone:', label, 'PID', p)
    return
  }
  if (!isOurs(live)) {
    console.log('NOT killed (live check failed):', label, 'PID', p, 'exe', live.exe, 'cmd', live.cmd.slice(0, 200))
    notKilled.push(p)
    return
  }
  try {
    process.kill(p)
    console.log('stopped', label, 'PID', p)
  } catch (err) {
    console.log('could not stop', label, 'PID', p, String(err))
    notKilled.push(p)
  }
}

function cleanup() {
  // the dummy: only the exact copy this script made
  killIfOurs(dummy.pid, 'dummy game', (l) => l.exe.toLowerCase() === dummyExe.toLowerCase())
  // the node process running electron-vite: our own cli path plus our unique debugging port
  killIfOurs(pid, 'dev server', (l) => l.cmd.includes(cli) && l.cmd.includes(`--remote-debugging-port=${port}`))
  // what the dev app started: only processes whose live command line holds our unique data folder
  for (const o of listOurProcesses()) {
    killIfOurs(o.pid, 'dev app process', (l) => l.cmd.includes(dataDir) || l.exe.toLowerCase().startsWith(path.join(root, 'node_modules').toLowerCase()))
  }
  if (notKilled.length > 0) console.log('PIDs left running, check them by hand:', notKilled.join(', '))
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
  await page.setViewportSize({ width: 1280, height: 2400 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  const shot = async (name, locator) => {
    await sleep(500)
    const file = path.join(outDir, `boost2-${name}.png`)
    if (locator) await locator.screenshot({ path: file })
    else await page.screenshot({ path: file, fullPage: true })
    console.log('saved', path.relative(root, file))
  }

  await page.locator('nav .nav-item', { hasText: 'Boost' }).first().click()
  const section = page.getByRole('table', { name: 'Advanced boost tweaks' })
  await section.waitFor({ timeout: 30000 })
  // the game is detected by the process watcher every 2 s
  await page.getByText('is not running, so there is nothing to apply').waitFor({ state: 'detached', timeout: 30000 })
  const rows = await section.locator('tbody tr').count()
  check(rows === 11, `the table lists all 11 tweaks (saw ${rows})`)
  const labels = await section.locator('.badge-text').allInnerTexts()
  check(['Proven for most systems', 'Situational', 'Unproven, mostly placebo'].every((l) => labels.includes(l)), 'all three evidence labels are shown')
  await shot('advanced', page.locator('.card', { hasText: 'Advanced boost for' }))

  // presets and preview
  await page.getByRole('button', { name: 'Competitive', exact: true }).click()
  await page.getByText('Preset: Competitive').waitFor({ timeout: 10000 })
  await page.getByRole('checkbox', { name: 'chrome.exe' }).check().catch(() => undefined)
  await page.getByRole('button', { name: 'Preview', exact: true }).last().click()
  await page.getByLabel('Advanced boost preview').waitFor({ timeout: 30000 })
  const previewText = await page.getByLabel('Advanced boost preview').innerText()
  console.log('preview:', previewText.replace(/\s+/g, ' ').slice(0, 600))
  check(/Will change|would change nothing/.test(previewText), 'the preview says what will change')
  await shot('preview', page.locator('.card', { hasText: 'Advanced boost for' }))

  // apply (safe mode: logged, not done) then restore
  await page.getByRole('button', { name: 'Apply now' }).last().click()
  await page.getByText(/Applied now for|Left on until/).waitFor({ timeout: 30000 })
  const sessionFile = path.join(dataDir, 'boost2-session.json')
  check(fs.existsSync(sessionFile), 'the restore record boost2-session.json was written')
  const rec = JSON.parse(fs.readFileSync(sessionFile, 'utf8'))
  console.log('restore record items:', rec.items.length, rec.items.map((i) => `${i.tweak}:${i.status}`).join(', '))
  await shot('applied', page.locator('.card', { hasText: 'Advanced boost for' }))
  await page.getByRole('button', { name: 'Restore everything now' }).click()
  await page.getByText('Nothing from the advanced boost is applied').or(page.getByText(/Last restore/)).first().waitFor({ timeout: 30000 })
  check(!fs.existsSync(sessionFile), 'the restore record is gone after "Restore everything now"')
  await shot('restored', page.locator('.card', { hasText: 'Advanced boost for' }))

  await shot('info', page.locator('.card', { hasText: 'Read-only information' }))

  // compare panel with the synthetic fixture runs
  const cmp = page.getByRole('table', { name: 'Recorded runs' })
  await cmp.waitFor({ timeout: 15000 })
  const runRows = await cmp.locator('tbody tr').count()
  check(runRows === 4, `the compare table lists the 4 fixture runs (saw ${runRows})`)
  const cmpText = await page.locator('.compare-line').first().innerText()
  console.log('compare line:', cmpText.replace(/\s+/g, ' '))
  check(/blocks/.test(await page.locator('.compare-line').first().innerText()), 'the comparison shows sample sizes')
  await shot('compare', page.locator('.card', { hasText: 'Compare: did it help?' }))

  // a real measurement start: no overlay, so honest "no readings" state
  await page.getByRole('button', { name: 'Start measuring' }).click()
  await page.getByText(/No readings are arriving/).waitFor({ timeout: 30000 })
  await shot('compare-recording', page.locator('.card', { hasText: 'Compare: did it help?' }))
  await page.getByRole('button', { name: 'Stop and keep' }).click()

  check(pageErrors.length === 0, `no page errors (${pageErrors.join(' | ')})`)
  console.log('safe-mode log lines:', log.split(/\r?\n/).filter((l) => l.includes('[safe mode]')).length)
} catch (err) {
  console.error(String(err))
  console.error('app output tail:\n' + log.slice(-1500))
  process.exitCode = 1
} finally {
  await browser?.close().catch(() => undefined)
  cleanup()
}
