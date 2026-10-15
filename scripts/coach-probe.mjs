/* global document */
// Drives the local AI coach ("Explain this") in a real window against a STUB Ollama.
//
//  - The stub is a small HTTP server this script starts on a random localhost port. It answers
//    GET /api/tags and POST /api/chat the way Ollama does and records every question it receives,
//    so the probe can prove what was (and was not) sent. No real model and no network are used.
//  - Starts the app the way `pnpm dev` does with GCC_SAFE_MODE=1, a throwaway data folder and
//    GCC_COACH_OLLAMA_URL pointing at the stub (honoured in safe mode only).
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Ends only the processes it started, through scripts/lib/probe-stop.mjs.
//
// Run: node scripts/coach-probe.mjs [--out <dir>] [--port 9571]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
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
const port = Number(argValue('--port') ?? 9571)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-coach-probe-'))
const dataDir = path.join(work, 'data')
fs.mkdirSync(dataDir)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

// ---- the stub Ollama ------------------------------------------------------------------------------
const stub = { chats: [], mode: 'ok' }
const sockets = new Set()
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/api/tags') {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ models: [{ name: 'probe-model:1b' }, { name: 'probe-other:3b' }] }))
    return
  }
  if (req.method === 'POST' && req.url === '/api/chat') {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      stub.chats.push(JSON.parse(body))
      if (stub.mode === 'hang') return
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify({
          message: {
            role: 'assistant',
            content: 'EXPLANATION: The game waited on the graphics card while the disk was also busy for a moment.\nTRY:\n1. Lower shadow quality in the game. [open: boost]\n2. Let the Windows update finish before you play. [open: tools]\n3. Check the Doctor for anything else. [open: doctor]'
          },
          done: true
        })
      )
    })
    return
  }
  res.statusCode = 404
  res.end()
})
server.on('connection', (s) => {
  sockets.add(s)
  s.on('close', () => sockets.delete(s))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const stubPort = server.address().port
let stubOpen = true
const stopStub = () =>
  new Promise((r) => {
    if (!stubOpen) return r()
    stubOpen = false
    for (const s of sockets) s.destroy()
    server.close(() => r())
  })

// ---- data: one game, one session with a lag incident and a throttle summary --------------------------
const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
data.games = [
  {
    id: 'probe-shooter',
    name: 'Probe Shooter',
    exe: 'gcccoachprobe1.exe',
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
const series = (n, v) => Array.from({ length: n }, () => v)
const incident = {
  id: 'inc-1',
  at: '2026-10-12T18:10:00.000Z',
  kind: 'frametime',
  value: 190,
  normal: 7,
  seconds: 2,
  verdict: 'probable',
  headline: 'A long frame while the disk was busy',
  details: ['Disk was 97% busy; log written to C:\\Users\\ProbeUser\\AppData\\probe.log by 10.20.30.40'],
  causes: [{ kind: 'disk', score: 0.7, text: 'The disk was saturated for 2 s', confidence: 0.7, evidence: ["Disk 'TiWorker.exe' 90% for 6 s"] }],
  suspects: [{ name: 'TiWorker.exe', what: 'disk', share: 90 }],
  suggestion: 'Let Windows Update finish before playing.',
  timeline: { startOffset: -10, frametimeMs: series(16, 8), fps: series(16, 120), pingMs: series(16, 20), cpu: series(16, 40), gpu: series(16, 90), disk: series(16, 80) }
}
const session = {
  id: 's-probe-1',
  gameId: 'probe-shooter',
  gameName: 'Probe Shooter',
  exe: 'gcccoachprobe1.exe',
  startedAt: '2026-10-12T18:00:00.000Z',
  endedAt: '2026-10-12T18:30:00.000Z',
  durationMs: 1_800_000,
  applied: { bypass: null, boost: true, gamma: null, crosshair: false, overlay: true },
  restore: 'clean',
  endReason: 'game-exited',
  problems: [],
  notes: [],
  clockWarning: false,
  incidents: [incident],
  summary: { frames: 255000, avgFps: 141.8, low1Fps: 96.3, low01Fps: 71.0, spikes: 3, maxFrametimeMs: 41.2, avgCpuLoad: 38, avgGpuLoad: 94, bottleneck: verdict }
}
fs.writeFileSync(path.join(dataDir, 'sessions.json'), JSON.stringify({ version: 4, sessions: [session], active: [], lag: { enabled: true, sensitivity: 'normal' } }, null, 2))

// ---- app --------------------------------------------------------------------------------------------------
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let devPid = null
let browser = null

try {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_COACH_OLLAMA_URL: `http://127.0.0.1:${stubPort}` }
  delete env.ELECTRON_RENDERER_URL
  const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  devPid = child.pid
  console.log('started dev app, PID', devPid, 'port', port, 'stub Ollama port', stubPort, 'data folder', dataDir)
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
    const file = path.join(outDir, `coach-${name}.png`)
    await (locator ?? page).screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }

  await page.locator('nav .nav-item', { hasText: 'Sessions' }).first().click()
  await page.waitForSelector('.sessions-row', { timeout: 30000 })
  await page.locator('.sessions-row-head').first().click()

  // ---- 1. open the coach on the bottleneck verdict: off by default, shows what it would send ----
  await page.getByRole('button', { name: 'Explain this' }).first().click()
  const dlg = page.getByRole('dialog')
  await dlg.getByText('What the coach sees').first().waitFor({ timeout: 20000 })
  const seesEl = dlg.getByTestId('coach-sees')
  await seesEl.waitFor({ timeout: 20000 })
  const sees = await seesEl.innerText()
  check(/GPU/.test(sees) && /Finding type: A bottleneck verdict/.test(sees), `"What the coach sees" shows the finding (${sees.replace(/\s+/g, ' ').slice(0, 160)})`)
  check(stub.chats.length === 0, 'nothing was sent just by opening the dialog')
  check(await dlg.getByRole('button', { name: 'Ask the coach' }).isDisabled(), 'Ask is disabled while no model is chosen (off by default)')
  check(!fs.existsSync(path.join(dataDir, 'coach.json')), 'no coach.json exists before a model is chosen')
  await shot('off', dlg)

  // ---- 2. choose a model, ask, read the answer ------------------------------------------------------
  await dlg.getByLabel('Local model').selectOption('probe-model:1b')
  await dlg.getByRole('button', { name: 'Use this model' }).click()
  await dlg.getByText(/will ask probe-model:1b/).waitFor({ timeout: 15000 })
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'coach.json'), 'utf8'))
  check(saved.version === 1 && saved.model === 'probe-model:1b' && Object.keys(saved).length === 2, 'coach.json holds only the version and the chosen model')
  await dlg.getByRole('button', { name: 'Ask the coach' }).click()
  await dlg.getByText(/AI-written by a model on this PC/).waitFor({ timeout: 20000 })
  check(stub.chats.length === 1 && stub.chats[0].stream === false, 'one non-streaming question reached the stub')
  check(await dlg.getByText('may be wrong').first().isVisible(), 'the answer carries the "may be wrong" label')
  await dlg.getByText('What this answer is based on').click()
  await shot('answer', dlg)
  check((await seesEl.innerText()) === sees, 'what the coach sees stays visible and unchanged after the answer')
  check(stub.chats[0].messages.find((m) => m.role === 'user').content === sees, 'the text sent equals the text shown')

  // ---- 3. a suggestion opens the existing page, it does not apply -----------------------------------
  const settingsBefore = fs.readFileSync(path.join(dataDir, 'data.json'), 'utf8')
  await dlg.getByRole('button', { name: 'Open Game boost' }).click()
  await sleep(1000)
  check((await page.getByRole('dialog').count()) === 0, 'the dialog closed and the page opened')
  check(fs.readFileSync(path.join(dataDir, 'data.json'), 'utf8') === settingsBefore, 'opening the suggested page changed no setting')

  // ---- 4. the lag incident: masked facts ---------------------------------------------------------------
  await page.locator('nav .nav-item', { hasText: 'Sessions' }).first().click()
  await page.waitForSelector('.sessions-row', { timeout: 30000 })
  await page.locator('.sessions-row-head').first().click()
  await page.locator('.lag-head').first().click()
  const before = stub.chats.length
  await page.getByRole('button', { name: 'Explain this', exact: true }).last().click()
  const dlg2 = page.getByRole('dialog')
  const sees2 = await dlg2.getByTestId('coach-sees').innerText()
  check(!/ProbeUser|C:\\Users|10\.20\.30\.40/.test(sees2), 'the lag incident text shown has no user name, path or address')
  await dlg2.getByRole('button', { name: 'Ask the coach' }).click()
  await dlg2.getByText(/AI-written by a model on this PC/).waitFor({ timeout: 20000 })
  const sent = JSON.stringify(stub.chats[stub.chats.length - 1].messages)
  check(stub.chats.length === before + 1 && !/ProbeUser|C:\\\\Users|10\.20\.30\.40/.test(sent), 'the stub never received the user name, path or address')
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  await shot('answer-light', dlg2)
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'dark'))

  // ---- 5. cancel -----------------------------------------------------------------------------------------
  stub.mode = 'hang'
  await dlg2.getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'Explain this cause' }).first().click()
  const dlg3 = page.getByRole('dialog')
  await dlg3.getByRole('button', { name: 'Ask the coach' }).click()
  await dlg3.getByRole('button', { name: 'Cancel the question' }).waitFor({ timeout: 10000 })
  check(await dlg3.getByRole('button', { name: 'Ask the coach' }).isDisabled(), 'Ask is busy while a question runs (one at a time)')
  await dlg3.getByRole('button', { name: 'Cancel the question' }).click()
  await dlg3.getByText(/Stopped\. Nothing was changed/).waitFor({ timeout: 10000 })
  check(true, 'Cancel stops the question')
  await dlg3.getByRole('button', { name: 'Close' }).click()
  stub.mode = 'ok'

  // ---- 6. Ollama gone: one sentence and the rule-based explanation remain -------------------------------
  await stopStub()
  await page.getByRole('button', { name: 'Explain this', exact: true }).last().click()
  const dlg4 = page.getByRole('dialog')
  await dlg4.getByText(/Ollama is not running on this PC/).first().waitFor({ timeout: 20000 })
  check(await dlg4.getByText('What the app already found').isVisible(), 'the rule-based explanation is still shown')
  check(await dlg4.getByRole('button', { name: 'Ask the coach' }).isDisabled(), 'Ask is disabled when Ollama is absent')
  await shot('no-ollama', dlg4)
  await dlg4.getByRole('button', { name: 'Close' }).click()

  check(pageErrors.length === 0, `no page errors (${pageErrors.join('; ')})`)
  console.log('ALL CHECKS PASSED')
} catch (err) {
  console.error(String(err?.stack ?? err))
  process.exitCode = 1
} finally {
  if (browser) await browser.close().catch(() => undefined)
  if (devPid !== null) stopDevApp({ pid: devPid, port, cli, dataDir, root })
  await stopStub()
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  } catch (err) {
    console.log(`could not remove the throwaway folder ${work}: ${err.message}`)
  }
}
