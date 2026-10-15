/* global window, document */
// Drives the Voice commands card in a real window and takes docs/screenshots/voice-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1, GCC_VOICE_FAKE=1
//    (a pretend recogniser: the microphone is NEVER opened) and a throwaway data folder, attaches over
//    the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Checks: off by default, turn on, push window shows the "Listening" mark, a confident phrase runs and
//    is logged, a low-confidence phrase is refused with "Didn't catch that", a phrase while not listening
//    is ignored, wake mode, the settings file holds no heard text.
//  - Does NOT build the app. Ends only what it started, by PID, after re-reading each one (probe-stop.mjs).
//
// Run: node scripts/voice-probe.mjs [--out <dir>] [--port 9571]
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
const port = Number(argValue('--port') ?? 9571)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-voice-probe-throwaway-'))

// One tiny file of digital silence: a sound named "Sad Trombone" for "play sound sad trombone".
const media = path.join(dataDir, 'fixture-sounds')
fs.mkdirSync(media)
{
  const rate = 22050
  const n = rate
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + n * 2, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(n * 2, 40)
  fs.writeFileSync(path.join(media, 'trombone.wav'), buf)
}
fs.writeFileSync(
  path.join(dataDir, 'sounds.json'),
  JSON.stringify({
    version: 1,
    categories: [],
    sounds: [
      { id: 's-trombone', name: 'Sad Trombone', categoryId: null, file: { path: path.join(media, 'trombone.wav'), copied: false }, volume: 1, hotkey: null, loop: false, trimStartMs: null, trimEndMs: null, durationMs: null, color: 'violet', route: 'both', favourite: false }
    ],
    settings: {
      masterVolume: 0.8,
      cable: { enabled: false, deviceId: null, deviceLabel: null, volume: 1 },
      headphones: { enabled: true, deviceId: null, deviceLabel: null, volume: 0.6 },
      overlap: 'stop-previous',
      hotkeysEnabled: true,
      hotkeysAlways: true,
      stopAllHotkey: null,
      duckVoice: false,
      duckAmountDb: 12,
      duckAttackMs: 80,
      duckReleaseMs: 500,
      copyIntoDataFolder: false
    }
  })
)

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_VOICE_FAKE: '1', GCC_DATA_DIR: dataDir }
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
const pid = child.pid
console.log('started dev app, PID', pid, 'data folder', dataDir)
let log = ''
child.stdout.on('data', (d) => (log += d))
child.stderr.on('data', (d) => (log += d))
let exited = null
child.on('exit', (code, signal) => {
  exited = `exit code ${code} signal ${signal}`
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const check = (cond, what) => {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

let browser
let failed = false
try {
  let ws = null
  for (let i = 0; i < 120 && ws === null; i++) {
    if (exited) throw new Error(`the dev process ended before the app was ready (${exited}).\n${log.slice(-3000)}`)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) ws = (await res.json()).webSocketDebuggerUrl
    } catch {
      // not listening yet
    }
    if (ws === null) await sleep(500)
  }
  if (ws === null) throw new Error(`the app did not open the debugging port ${port} in time.\n${log.slice(-2000)}`)
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  const mainPage = () => context.pages().find((p) => !/overlay|sounds-engine|crosshair/.test(p.url()))
  let page = mainPage()
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = mainPage()
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 1500 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  const card = page.locator('.card', { hasText: 'Voice commands' }).first()
  const shot = async (name) => {
    await sleep(400)
    const file = path.join(outDir, `voice-${name}.png`)
    await card.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }
  const invoke = (channel, ...args) => page.evaluate(([c, a]) => window.gcc.invoke(c, ...a), [channel, args])
  const logText = async () => (await card.getByRole('list', { name: 'Heard' }).innerText().catch(() => '')).replace(/\s+/g, ' ')

  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await card.waitFor({ timeout: 15000 })

  // 1. off by default ------------------------------------------------------------------------------
  const sw = card.getByRole('switch', { name: 'Voice commands' })
  check((await sw.getAttribute('aria-checked')) === 'false', 'voice commands are off by default')
  check((await page.getByText('Listening for a voice command').count()) === 0, 'no listening mark while off')
  await shot('off')

  // 2. turn on, push mode ---------------------------------------------------------------------------
  await sw.click()
  await page.waitForFunction(() => document.querySelector('.card [role="switch"][aria-label="Voice commands"]')?.getAttribute('aria-checked') === 'true')
  await invoke('voice:setKey', 'CommandOrControl+Shift+F9')
  check((await card.getByText('Test mode').count()) === 1, 'the page says a pretend recogniser is in use')
  check((await card.getByText('play sound sad trombone').count()) === 1, 'the command list includes the sound name')
  check((await page.getByText('Listening for a voice command').count()) === 0, 'on, but the microphone is not open until you ask')

  // 3. a push window shows the mark; a confident phrase runs and is logged ----------------------------
  await card.getByRole('button', { name: 'Listen now' }).click()
  await page.getByText('Listening for a voice command').waitFor({ timeout: 10000 })
  check(true, 'the title bar shows the listening mark while the window is open')
  await shot('listening')
  await invoke('voice:simulate', 'play sound sad trombone', 0.95)
  await page.waitForFunction(() => !document.body.innerText.includes('Listening for a voice command'))
  check(/Done.*sad trombone/i.test(await logText()), 'a confident phrase ran and is in the heard log')
  check((await page.getByText('Listening for a voice command').count()) === 0, 'the mark is gone once the window closed')

  // 4. low confidence is refused ----------------------------------------------------------------------
  await card.getByRole('button', { name: 'Listen now' }).click()
  await page.getByText('Listening for a voice command').waitFor({ timeout: 10000 })
  await invoke('voice:simulate', 'mute mic', 0.3)
  await page.waitForFunction(() => document.body.innerText.includes("Didn't catch that"))
  check(true, "a low-confidence phrase shows \"Didn't catch that\"")

  // 5. a phrase while not listening is ignored -----------------------------------------------------------
  await invoke('voice:simulate', 'boost off', 0.99)
  await page.waitForFunction(() => /Ignored[^]*Not listening/.test(document.body.innerText))
  check(true, 'a phrase while the microphone is closed is ignored and says so')

  // 6. a failing action is shown, not hidden ----------------------------------------------------------------
  await card.getByRole('button', { name: 'Listen now' }).click()
  await invoke('voice:simulate', 'what is my ping', 0.9)
  await page.waitForFunction(() => /what is my ping/.test(document.body.innerText))
  console.log('ping line:', (await logText()).slice(0, 160))
  await shot('log')

  // 7. wake mode --------------------------------------------------------------------------------------------
  await card.getByRole('button', { name: 'Wake phrase', exact: true }).click()
  await page.getByText('Listening for a voice command').waitFor({ timeout: 10000 })
  check(true, 'wake mode keeps the listening mark up the whole time')
  await card.getByRole('listitem').filter({ hasText: /^hey control mute mic$/ }).waitFor({ timeout: 10000 })
  check(true, 'every command starts with the wake phrase in wake mode')
  await invoke('voice:simulate', 'mute mic', 0.99) // no wake phrase: not in the grammar
  await page.waitForFunction(() => /not one of the voice commands/.test(document.body.innerText))
  check(true, 'a command without the wake phrase is not accepted')
  await shot('wake')
  await sw.click()
  await page.waitForFunction(() => !document.body.innerText.includes('Listening for a voice command'))
  check(true, 'switching voice commands off closes the microphone')

  // 8. what is on disk ----------------------------------------------------------------------------------------
  const saved = fs.readFileSync(path.join(dataDir, 'voice.json'), 'utf8')
  check(!/trombone|mute|boost|ping/.test(saved), 'voice.json holds settings only, nothing that was heard')

  // 9. light theme ----------------------------------------------------------------------------------------
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await sleep(500)
  await sw.click()
  await sleep(500)
  await shot('light')
  await page.getByRole('button', { name: 'Dark', exact: true }).click()

  check(pageErrors.length === 0, `no uncaught page errors (${pageErrors.join(' | ')})`)
  console.log('PROBE PASSED')
} catch (err) {
  failed = true
  console.error('PROBE FAILED:', err instanceof Error ? err.message : err)
} finally {
  await browser?.close().catch(() => undefined)
  const r = stopDevApp({ pid, port, cli, dataDir, root })
  console.log('ended:', r.stopped.join(', ') || 'none', r.notKilled.length > 0 ? `NOT ended: ${r.notKilled.join(', ')}` : '')
  await sleep(1000)
  fs.rmSync(dataDir, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
