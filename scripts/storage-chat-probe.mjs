/* global document */
// Drives the storage chat (Tools > Space viewer) in a real window against a STUB Ollama and a small
// synthetic folder tree in a throwaway folder (a few tens of MB).
//
//  - The stub is a small HTTP server this script starts on a random localhost port. It answers
//    GET /api/tags and POST /api/chat and records every request, so the probe can prove what was
//    (and was not) sent. No real model and no network are used.
//  - Starts the app the way `pnpm dev` does with GCC_SAFE_MODE=1, a throwaway data folder,
//    GCC_TOOLS_FIXTURE (the space viewer and cleaner then work only inside the fixture),
//    GCC_COACH_OLLAMA_URL (the stub) and GCC_STORAGE_GAMES (two game folders inside the fixture).
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Ends only the processes it started, through scripts/lib/probe-stop.mjs.
//
// Run: node scripts/storage-chat-probe.mjs [--out <dir>] [--port 9577]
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
const port = Number(argValue('--port') ?? 9577)
fs.mkdirSync(outDir, { recursive: true })

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-storage-chat-probe-'))
const dataDir = path.join(work, 'data')
const fx = path.join(work, 'fixture')
fs.mkdirSync(dataDir)
fs.mkdirSync(fx)
fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))

const MB = 1024 * 1024
const put = (rel, bytes) => {
  const f = path.join(fx, ...rel.split('/'))
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, Buffer.alloc(bytes, 7))
}
const fmt = (n) => {
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024
    i++
  }
  return `${i === 0 ? v.toFixed(0) : v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`
}
const gamesFiles = { 'Space/Games/ShooterX/data.pak': 48 * MB, 'Space/Games/ShooterX/movies/intro.mp4': 18 * MB, 'Space/Games/ShooterX/bin/ShooterX.exe': 6 * MB, 'Space/Games/Racer/racer.pak': 30 * MB }
const files = {
  ...gamesFiles,
  'Space/Videos/holiday.mkv': 26 * MB,
  'Local/Temp/old.tmp': 4 * MB,
  'Local/D3DSCache/shaders.bin': 6 * MB,
  'Roaming/Foo/settings.dat': 2 * MB,
  'User/Downloads/setup.iso': 20 * MB,
  'User/Documents/report.pdf': 3 * MB,
  'Windows/WinSxS/comp.dll': 8 * MB,
  'Windows/Temp/system.tmp': 2 * MB,
  'Program Files/App/app.exe': 5 * MB,
  'hiberfil.sys': 12 * MB
}
for (const [rel, b] of Object.entries(files)) put(rel, b)
const gamesTotal = Object.values(gamesFiles).reduce((s, b) => s + b, 0)
const gamesFolder = path.join(fx, 'Space', 'Games')
const gamesEnv = [path.join(fx, 'Space', 'Games', 'ShooterX'), path.join(fx, 'Space', 'Games', 'Racer')].join(';')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

// ---- the stub Ollama ------------------------------------------------------------------------------
const stub = { chats: [], replies: [], mode: 'ok' }
const sockets = new Set()
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/api/tags') {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ models: [{ name: 'probe-model:1b' }] }))
    return
  }
  if (req.method === 'POST' && req.url === '/api/chat') {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      stub.chats.push(JSON.parse(body))
      if (stub.mode === 'hang') return
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ message: { role: 'assistant', content: stub.replies.shift() ?? '{"answer":"(the stub had no reply)"}' }, done: true }))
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

// ---- app --------------------------------------------------------------------------------------------------
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
let devPid = null
let browser = null

try {
  const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_TOOLS_FIXTURE: fx, GCC_COACH_OLLAMA_URL: `http://127.0.0.1:${stubPort}`, GCC_STORAGE_GAMES: gamesEnv }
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
  await page.setViewportSize({ width: 1280, height: 1100 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  const shot = async (name, locator) => {
    // The panel is taller than the window: make the window tall for the shot so the element is captured whole.
    if (locator) await page.setViewportSize({ width: 1280, height: 3200 })
    await sleep(600)
    const file = path.join(outDir, `storage-chat-${name}.png`)
    await (locator ?? page).screenshot({ path: file })
    if (locator) await page.setViewportSize({ width: 1280, height: 1100 })
    console.log('saved', path.relative(root, file))
  }

  await page.locator('nav .nav-item', { hasText: 'Tools' }).first().click()
  await page.waitForSelector('.tools-cat', { timeout: 30000 })
  await page.locator('.segmented button', { hasText: 'Space viewer' }).click()
  const panel = page.getByRole('region', { name: 'Ask about your storage' })
  await panel.waitFor({ timeout: 20000 })

  // ---- 1. nothing scanned: says so, offers a Scan button, never scans, chat is off ------------------------
  await panel.getByText('Nothing is scanned yet').waitFor({ timeout: 20000 })
  check(await panel.getByRole('button', { name: 'Scan now' }).isVisible(), 'with no scan the panel offers a Scan button')
  check(await panel.getByRole('button', { name: 'What is taking the most space?' }).isDisabled(), 'the one-click questions are disabled until a scan exists')
  const offText = await panel.getByTestId('storage-chat-off').innerText()
  check(/Chat is off until you choose a local model/.test(offText), `the chat says in one sentence why it is off (${offText})`)
  check(!fs.existsSync(path.join(dataDir, 'storage-history.json')), 'no storage-history.json exists before a scan')
  check(stub.chats.length === 0, 'nothing was sent to the model')
  await shot('no-scan', panel)

  // ---- 2. scan the fixture folder (the viewer's own Scan button) --------------------------------------------
  await page.getByLabel('Folder or drive to scan').fill(fx)
  await page.getByRole('button', { name: 'Scan', exact: true }).click()
  await panel.getByText(/What the scan found/).waitFor({ timeout: 60000 })
  const breakdown = await panel.getByRole('region', { name: 'Breakdown of the scan' }).innerText()
  check(/Games/.test(breakdown) && /Windows/.test(breakdown) && /Downloads/.test(breakdown), `the category breakdown is shown (${breakdown.replace(/\s+/g, ' ').slice(0, 200)})`)
  check(breakdown.includes(fmt(gamesTotal)), `Games shows ${fmt(gamesTotal)}`)
  for (let i = 0; i < 50 && !fs.existsSync(path.join(dataDir, 'storage-history.json')); i++) await sleep(100)
  const hist = JSON.parse(fs.readFileSync(path.join(dataDir, 'storage-history.json'), 'utf8'))
  check(hist.version === 1 && hist.scans.length === 1, 'storage-history.json has one record, version 1')
  const histText = JSON.stringify(hist)
  check(!/ShooterX|Racer|setup\.iso|holiday|gcc-storage/.test(histText), 'the history file holds no file or folder name')
  check(hist.scans[0].categories.games === gamesTotal, 'the history record holds the games total')

  // ---- 3. one-click questions: no AI, grounded ---------------------------------------------------------------
  await panel.getByRole('button', { name: 'How many GB are my games?' }).click()
  const answerA = panel.getByTestId('storage-answer').last()
  await answerA.waitFor({ timeout: 20000 })
  const ta = await answerA.innerText()
  check(ta.includes(fmt(gamesTotal)) && /2 game folders/.test(ta), `the games answer quotes ${fmt(gamesTotal)} (${ta})`)
  check((await panel.getByText('Worked out by the app, no AI').count()) === 1, 'a rule-based answer is labelled as not AI')
  const basedOn = await panel.getByTestId('storage-based-on').last().innerText()
  check(/gameSizes\(\)/.test(basedOn), 'the answer shows the query it is based on')
  check(stub.chats.length === 0, 'rule-based questions sent nothing to any model')
  await panel.getByRole('button', { name: 'Which game is biggest?' }).click()
  await page.getByTestId('storage-answer').last().waitFor()
  await sleep(300)
  check(/ShooterX at /.test(await panel.getByTestId('storage-answer').last().innerText()), 'the biggest game is ShooterX')
  await panel.getByRole('button', { name: 'What can I safely delete?' }).click()
  await sleep(500)
  const del = await panel.getByTestId('storage-answer').last().innerText()
  check(/DirectX shader cache/.test(del) && /never suggested/.test(del), `safe-delete lists only cleaner categories and refuses the rest (${del.replace(/\s+/g, ' ').slice(0, 220)})`)
  await panel.getByRole('button', { name: 'Open the Disk cleaner' }).last().click()
  await sleep(500)
  check(await page.locator('.tools-cat').first().isVisible(), 'the Disk cleaner button opens the existing Disk cleaner tab')
  await page.locator('.segmented button', { hasText: 'Space viewer' }).click()
  await panel.waitFor()
  check(fs.existsSync(path.join(fx, 'Space', 'Videos', 'holiday.mkv')), 'nothing was deleted by asking')

  // ---- 4. choose a model; the model path ---------------------------------------------------------------------
  await panel.getByLabel('Local model', { exact: true }).selectOption('probe-model:1b')
  await panel.getByRole('button', { name: 'Use this model' }).click()
  await panel.getByRole('button', { name: 'Turn the model off' }).waitFor({ timeout: 15000 })
  const input = panel.getByLabel('Ask a question about your storage')
  check(await input.isDisabled(), 'the chat input stays disabled until the person has seen what is sent')
  await panel.getByText(/^What is sent to the model \(/).waitFor()
  await panel.getByText('categoryTotals() returns').waitFor({ timeout: 10000 })
  const sentPreview = await panel.locator('.storage-chat-sees').first().innerText()
  check(/Never suggest deleting game saves/.test(sentPreview), 'the exact instructions are shown before first use')
  await panel.getByLabel('I have seen what is sent to the model.').check()
  check(!(await input.isDisabled()), 'the input is enabled once it has been seen')

  // Q1: correct number from a tool result
  stub.replies = [
    JSON.stringify({ calls: [{ tool: 'folderSize', path: gamesFolder }] }),
    JSON.stringify({ answer: `The Games folder is ${fmt(gamesTotal)}.` })
  ]
  await input.fill('How big is the Games folder?')
  await panel.getByRole('button', { name: 'Ask', exact: true }).click()
  await panel.getByText(`The Games folder is ${fmt(gamesTotal)}.`).waitFor({ timeout: 30000 })
  check(stub.chats.length === 2, 'the model was asked twice: a query round and an answer round')
  check((await panel.getByText('could not verify this number').count()) === 0, 'a number that matches the query result is not flagged')
  check((await panel.getByText('AI-written, may be wrong').count()) === 1, 'the AI answer carries the "AI-written, may be wrong" label')
  const sentAll = JSON.stringify(stub.chats)
  const homeUser = os.userInfo().username
  check(!sentAll.includes(`Users\\\\${homeUser}`) && !sentAll.includes(JSON.stringify(os.homedir()).slice(1, -1)), 'the stub never received the profile path or the Windows user name in a path')
  check(!/setup\.iso|report\.pdf|holiday\.mkv/.test(sentAll), 'no file names beyond folders and games were sent')
  await panel.getByRole('button', { name: /^Show Games/ }).first().click()
  await sleep(600)
  const crumbs = await page.locator('.tools-crumbs').innerText()
  check(/Games/.test(crumbs), `the folder button opens that folder in the Space viewer (${crumbs.replace(/\s+/g, ' ')})`)

  // Q2: a made-up number
  stub.replies = [JSON.stringify({ calls: [{ tool: 'categoryTotals' }] }), JSON.stringify({ answer: 'Your Downloads folder is 999 GB.' })]
  await input.fill('How much is in Downloads?')
  await panel.getByRole('button', { name: 'Ask', exact: true }).click()
  await panel.getByText('999 GB (could not verify this number)').waitFor({ timeout: 30000 })
  check(true, 'a number the results do not hold is marked "could not verify this number"')
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'dark'))
  await shot('dark', panel)
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'light'))
  await shot('light', panel)
  await page.evaluate(() => void (document.documentElement.dataset.theme = 'dark'))

  // Q3: advice to delete saves is removed
  stub.replies = [
    JSON.stringify({ calls: [{ tool: 'cleanerCandidates' }] }),
    JSON.stringify({ answer: 'You can clear the DirectX shader cache. You should also delete your save games and the Windows system32 folder.' })
  ]
  await input.fill('What can I safely delete to free space?')
  await panel.getByRole('button', { name: 'Ask', exact: true }).click()
  await panel.getByText(/never recommends deleting game saves/).first().waitFor({ timeout: 30000 })
  const a3 = await panel.getByTestId('storage-answer').last().innerText()
  check(/shader cache/.test(a3) && !/save games/i.test(a3) && !/system32/i.test(a3), `unsafe advice was removed from the answer (${a3})`)
  check(fs.existsSync(path.join(fx, 'Windows', 'WinSxS', 'comp.dll')) && fs.existsSync(path.join(fx, 'User', 'Documents', 'report.pdf')), 'nothing on disk changed')

  // Q4: a path escape is refused as a result, not run
  stub.replies = [
    JSON.stringify({ calls: [{ tool: 'folderSize', path: `${gamesFolder}\\..\\..` }] }),
    JSON.stringify({ answer: 'That folder could not be looked at.' })
  ]
  await input.fill('How big is the parent folder?')
  await panel.getByRole('button', { name: 'Ask', exact: true }).click()
  await panel.getByText('That folder could not be looked at.').waitFor({ timeout: 30000 })
  check(/not allowed/.test(await panel.getByTestId('storage-based-on').last().innerText()), 'a path with .. segments is refused and shown as such under Based on')

  // ---- 5. cancel ----------------------------------------------------------------------------------------------
  stub.mode = 'hang'
  await input.fill('This one will hang')
  await panel.getByRole('button', { name: 'Ask', exact: true }).click()
  await panel.getByRole('button', { name: 'Cancel', exact: true }).waitFor({ timeout: 10000 })
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
  await panel.getByText(/Stopped\. Nothing was changed/).waitFor({ timeout: 15000 })
  check(true, 'Cancel stops the question')
  stub.mode = 'ok'
  await panel.getByRole('button', { name: 'Clear chat' }).click()
  check((await panel.getByTestId('storage-answer').count()) === 0, 'Clear chat empties the conversation')

  // ---- 6. a second scan: "what changed" ----------------------------------------------------------------------
  put('Space/Games/Racer/patch.pak', 5 * MB)
  await page.getByRole('button', { name: 'Scan', exact: true }).click()
  await sleep(1500)
  await panel.getByText(/What the scan found/).waitFor({ timeout: 60000 })
  await panel.getByRole('button', { name: 'What changed since the last scan?' }).click()
  await page.getByTestId('storage-answer').last().waitFor()
  await sleep(400)
  const changed = await panel.getByTestId('storage-answer').last().innerText()
  check(/\+5\.0 MB/.test(changed), `"what changed" reports +5.0 MB (${changed.replace(/\s+/g, ' ').slice(0, 200)})`)
  const hist2 = JSON.parse(fs.readFileSync(path.join(dataDir, 'storage-history.json'), 'utf8'))
  check(hist2.scans.length === 2, 'the second scan was recorded')

  // ---- 7. Ollama gone: one sentence, rule-based questions still work -----------------------------------------
  await stopStub()
  await page.getByRole('button', { name: 'Scan', exact: true }).click()
  await sleep(1500)
  await panel.getByText(/What the scan found/).waitFor({ timeout: 60000 })
  const off2 = await panel.getByTestId('storage-chat-off').innerText()
  check(/Ollama is not running on this PC/.test(off2), `with Ollama gone the chat says so (${off2})`)
  check(await panel.getByLabel('Ask a question about your storage').isDisabled(), 'the chat input is disabled')
  await panel.getByRole('button', { name: 'What is taking the most space?' }).click()
  await page.getByTestId('storage-answer').last().waitFor()
  check(/biggest folders/.test(await panel.getByTestId('storage-answer').last().innerText()), 'a one-click question still answers from the scan')
  await shot('no-model', panel)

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
