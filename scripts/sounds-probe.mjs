// Drives the Sounds page in a safe-mode dev run and takes docs/screenshots/sounds-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a
//    throwaway data folder, so no hotkey, gamma, boost or helper change reaches the system and the
//    real %APPDATA% data is untouched.
//  - The sound files are a FIXTURE folder written into the throwaway folder. The only sound that is
//    played is digital silence, and the cable output is switched off in the fixture, so nothing
//    audible reaches the virtual cable or Discord. The audible-looking file is only decoded (for
//    the waveform), never played.
//  - Soundpad is a FAKE named-pipe server started by this script (GCC_SOUNDPAD_PIPE is honoured
//    only in safe mode). The real Soundpad is never contacted or started.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\.
//  - Closes what it started by its exact PID (and that process's own children).
//
// Playback: the steps that PLAY a sound (even digital silence opens the default output device) run only
// with --play. Without it the probe checks everything that needs no audio output.
//
// Run: node scripts/sounds-probe.mjs [--out <dir>] [--port 9344] [--play]
/* global DataTransfer, DragEvent, document */
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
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
const play = process.argv.includes('--play')
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-sounds-probe-'))
const media = path.join(dataDir, 'fixture-sounds')
fs.mkdirSync(media)

function wav(file, seconds, amplitude, hz) {
  const rate = 22050
  const n = Math.round(seconds * rate)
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
  for (let i = 0; i < n; i++) {
    // a swelling tone so the waveform has a shape; amplitude 0 = digital silence
    const env = Math.sin((Math.PI * i) / n)
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * env * amplitude * 32767), 44 + i * 2)
  }
  fs.writeFileSync(file, buf)
}
wav(path.join(media, 'silence-click.wav'), 1.2, 0, 440)
wav(path.join(media, 'silence-long.wav'), 2.0, 0, 330)
wav(path.join(media, 'airhorn.wav'), 3.0, 0.8, 520) // decoded for the waveform only, never played
const sound = (id, name, file, over = {}) => ({
  id,
  name,
  categoryId: null,
  file: { path: path.join(media, file), copied: false },
  volume: 1,
  hotkey: null,
  loop: false,
  trimStartMs: null,
  trimEndMs: null,
  durationMs: null,
  color: 'violet',
  ...over
})
const soundsJson = {
  version: 1,
  categories: [{ id: 'c-memes', name: 'Memes', nextHotkey: null, randomHotkey: null }],
  sounds: [
    sound('s-click', 'Silent click', 'silence-click.wav', { color: 'cyan', hotkey: 'CommandOrControl+Shift+1' }),
    sound('s-long', 'Silent long (loops)', 'silence-long.wav', { color: 'green', loop: true, categoryId: 'c-memes' }),
    sound('s-horn', 'Air horn', 'airhorn.wav', { color: 'amber', categoryId: 'c-memes' }),
    sound('s-gone', 'Deleted clip', 'gone.mp3', { color: 'red' })
  ],
  settings: {
    masterVolume: 0.8,
    // The cable output is OFF for the probe: nothing may reach a virtual microphone.
    cable: { enabled: false, deviceId: null, deviceLabel: null, volume: 1 },
    headphones: { enabled: true, deviceId: null, deviceLabel: null, volume: 0.6 },
    overlap: 'stop-previous',
    hotkeysEnabled: true,
    hotkeysAlways: true,
    stopAllHotkey: 'CommandOrControl+Shift+X',
    duckVoice: false,
    copyIntoDataFolder: false
  }
}
fs.writeFileSync(path.join(dataDir, 'sounds.json'), JSON.stringify(soundsJson, null, 2))
fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))

// ---- a fake Soundpad on a named pipe ------------------------------------------------------
const pipe = `\\\\.\\pipe\\gcc-sounds-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
const spCommands = []
const soundlist =
  '<?xml version="1.0" encoding="UTF-8"?><Soundlist>' +
  '<Sound index="1" url="C:\\x\\a.mp3" artist="" title="Wilhelm scream" duration="00:02"/>' +
  '<Sound index="2" url="C:\\x\\b.mp3" artist="Studio" title="Rimshot" duration="00:01"/>' +
  '<Sound index="3" url="C:\\x\\c.mp3" artist="" title="Sad trombone" duration="00:05"/></Soundlist>'
const categories =
  '<?xml version="1.0"?><Categories><Category index="0" name="All sounds" hidden="false"><Sound index="1"/><Sound index="2"/><Sound index="3"/></Category>' +
  '<Category index="1" name="Memes" hidden="false"><Sound index="1"/><Sound index="3"/></Category></Categories>'
let spStatus = 'STOPPED'
const answer = (c) => {
  if (c === 'GetVersion()') return '4.0.35'
  if (c === 'GetRemoteControlVersion()') return '1.1.2'
  if (c === 'IsTrial()') return '0'
  if (c === 'GetPlayStatus()') return spStatus
  if (c === 'GetVolume()') return '70'
  if (c === 'IsMuted()') return '0'
  if (c === 'GetSoundlist()') return soundlist
  if (c.startsWith('GetCategories(')) return categories
  if (c.startsWith('DoPlay')) {
    spStatus = 'PLAYING'
    return 'R-200'
  }
  if (c === 'DoStopSound()') {
    spStatus = 'STOPPED'
    return 'R-200'
  }
  return 'R-200'
}
const fake = net.createServer((sock) => {
  sock.on('error', () => undefined)
  sock.on('data', (b) => {
    const c = b.toString('utf8')
    spCommands.push(c)
    sock.write(answer(c))
  })
})
await new Promise((res, rej) => {
  fake.once('error', rej)
  fake.listen(pipe, res)
})

// ---- start the app ------------------------------------------------------------------------
const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_SOUNDPAD_PIPE: pipe }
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
  log += `
[dev process ${exited}]
`
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function stop() {
  if (pid === undefined) return
  // Each PID is ended on its own after its live command line proves it is this run's; no tree kill, nothing by name.
  const r = stopDevApp({ pid, port, cli, dataDir, root })
  if (r.notKilled.length > 0) console.log('NOT ended:', r.notKilled.join(', '))
}
const check = (cond, what) => {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

let browser
try {
  let ws = null
  for (let i = 0; i < 120 && ws === null; i++) {
    if (exited) throw new Error(`the dev process ended before the app was ready (${exited}).
${log.slice(-3000)}`)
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
  const mainPage = () => context.pages().find((p) => !/overlay|sounds-engine/.test(p.url()))
  let page = mainPage()
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = mainPage()
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  const shot = async (name, locator) => {
    await sleep(400)
    const file = path.join(outDir, `sounds-${name}.png`)
    if (locator) await locator.screenshot({ path: file })
    else await page.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }
  const toastText = async () => (await page.locator('.toast').allInnerTexts()).join(' | ')

  // 1. the soundboard ------------------------------------------------------------------
  await page.locator('nav .nav-item', { hasText: 'Audio' }).first().click()
  await page.getByRole('button', { name: 'Soundboard', exact: true }).click()
  await page.waitForSelector('.snd-grid', { timeout: 30000 })
  check((await page.locator('.snd-pad').count()) === 4, 'four sounds on the board')
  const gone = page.locator('.snd-pad', { hasText: 'Deleted clip' })
  check(await gone.getByText('File missing').isVisible(), 'the missing file is shown as missing, not a crash')
  check(await gone.locator('.snd-pad-main').isDisabled(), 'a missing sound cannot be played')
  await shot('board')

  if (play) {
    // 2. play a (silent) sound through the hidden player window ----------------------------
    const click = page.locator('.snd-pad', { hasText: 'Silent click' })
    await click.getByRole('button', { name: 'Play Silent click' }).click()
    await page.locator('.snd-pad.is-playing', { hasText: 'Silent click' }).waitFor({ timeout: 20000 })
    console.log('ok: the pad shows playing while the sound plays on the default output')
    await page.locator('.snd-pad.is-playing', { hasText: 'Silent click' }).waitFor({ state: 'detached', timeout: 10000 })
    console.log('ok: the pad goes back to idle when the file ends')
    const warnings = await page.locator('text=Played with a problem').count()
    check(warnings === 0, `no playback warning (got ${warnings})`)
    const shotInfo = JSON.parse(fs.readFileSync(path.join(dataDir, 'sounds.json'), 'utf8'))
    check(shotInfo.sounds.find((s) => s.id === 's-click').durationMs > 1000, 'the length was measured and saved (sounds.json)')

    // loop + stop
    await page.locator('.snd-pad', { hasText: 'Silent long' }).getByRole('button', { name: 'Play Silent long (loops)' }).click()
    await page.locator('.snd-pad.is-playing', { hasText: 'Silent long' }).waitFor({ timeout: 20000 })
    await sleep(2600) // longer than the 2.0 s file: a loop must still be playing
    check(await page.locator('.snd-pad.is-playing', { hasText: 'Silent long' }).count() === 1, 'a looping sound is still playing after its length')
    await page.getByRole('button', { name: 'Stop all sounds' }).click()
    await page.locator('.snd-pad.is-playing').waitFor({ state: 'detached', timeout: 10000 })
    console.log('ok: Stop all stops the loop')
  } else {
    console.log('skipped: playing a sound (use --play; even silence opens the default output device)')
  }

  // 3. the editor: waveform, trim, hotkey conflict ------------------------------------------
  await page.locator('.snd-pad', { hasText: 'Air horn' }).getByRole('button', { name: 'Edit Air horn' }).click()
  await page.getByRole('dialog').waitFor()
  await page.locator('.wave rect').first().waitFor({ timeout: 20000 })
  check((await page.locator('.wave rect').count()) > 50, 'the waveform of the file is drawn (decoded by the player window)')
  await page.locator('#snd-start').fill('0.50')
  await page.locator('#snd-end').fill('2.25')
  await shot('editor', page.getByRole('dialog'))
  // a hotkey that the gamma hotkey already uses must be refused with a plain message
  await page.getByRole('button', { name: /Sound hotkey:/ }).click()
  await page.keyboard.press('Control+Shift+KeyG')
  await page.getByRole('button', { name: 'Save' }).click()
  await page.locator('.toast.error').waitFor({ timeout: 10000 })
  const t = await toastText()
  console.log('toast:', t)
  check(/already used by the gamma hotkey/.test(t), 'a hotkey that the gamma hotkey owns is refused')
  await page.locator('.toast .btn').first().click()
  // now clear the hotkey and save only the trim
  await page.getByRole('dialog').getByRole('button', { name: 'Clear' }).first().click()
  await page.getByRole('button', { name: 'Save' }).click()
  await page.getByRole('dialog').waitFor({ state: 'detached', timeout: 10000 })
  const after = JSON.parse(fs.readFileSync(path.join(dataDir, 'sounds.json'), 'utf8')).sounds.find((s) => s.id === 's-horn')
  check(after.trimStartMs === 500 && after.trimEndMs === 2250, `trim saved to sounds.json (${after.trimStartMs}-${after.trimEndMs})`)
  check(await page.locator('.snd-pad', { hasText: 'Air horn' }).getByText('trimmed').isVisible(), 'the pad says trimmed')

  // 4. category tab + search ------------------------------------------------------------
  await page.getByRole('button', { name: /^Memes \(2\)/ }).click()
  check((await page.locator('.snd-pad').count()) === 2, 'the category shows its two sounds')
  await shot('category')
  await page.getByRole('button', { name: /^All sounds/ }).click()
  await page.getByRole('searchbox', { name: 'Search sounds' }).fill('horn')
  check((await page.locator('.snd-pad').count()) === 1, 'search narrows to one sound')
  await page.getByRole('searchbox', { name: 'Search sounds' }).fill('')

  // 5. dropping something that is not a file on disk is reported, not swallowed ----------------
  await page.evaluate(() => {
    const dt = new DataTransfer()
    dt.items.add(new File(['x'], 'ghost.mp3', { type: 'audio/mpeg' }))
    const board = document.querySelector('.snd-board')
    board.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
  })
  await page.getByText('not a file on disk').waitFor({ timeout: 5000 })
  console.log('ok: a dropped item that is not a file on disk is reported')

  // 6. outputs and hotkeys ---------------------------------------------------------------
  await page.getByRole('button', { name: 'Routing and devices' }).click()
  await page.getByText('Sounds into the virtual microphone cable').waitFor()
  await page.waitForSelector('#out-headphones-dev')
  await sleep(800)
  const options = await page.locator('#out-headphones-dev option').allInnerTexts()
  console.log('output devices seen by the player window:', JSON.stringify(options))
  const hidden = await page.getByText('Device names are hidden').count()
  check(hidden === 0, 'the player window can read device names (media permission granted to it only)')
  await shot('outputs')
  await page.getByRole('button', { name: 'Hotkeys', exact: true }).click()
  await page.getByText('Hotkeys are off in safe mode.').waitFor({ timeout: 10000 })
  console.log('ok: safe mode says why no hotkey is registered')

  // 7. Soundpad bridge against the fake pipe ------------------------------------------------
  await page.getByRole('button', { name: 'Soundboard', exact: true }).click()
  await page.getByRole('button', { name: 'Soundpad bridge', exact: true }).click()
  await page.getByText('Connected to Soundpad.').waitFor({ timeout: 15000 })
  check((await page.locator('.sp-row').count()) === 3, 'the three Soundpad sounds are listed')
  await page.getByRole('button', { name: 'Play Rimshot in Soundpad' }).click()
  await sleep(600)
  check(spCommands.includes('DoPlaySound(2, true, true)'), `Soundpad received DoPlaySound(2, true, true) (saw ${JSON.stringify(spCommands.slice(-4))})`)
  await shot('soundpad')
  await page.getByRole('button', { name: 'Memes' }).first().click()
  await sleep(400)
  check(spCommands.includes('DoPlayRandomSoundFromCategory(1, true, true)'), 'play random from a category reaches Soundpad')
  // Safe mode never starts the real Soundpad.
  const open = page.getByRole('button', { name: 'Open Soundpad' })
  if (await open.count()) {
    await open.click()
    await page.locator('.toast.error').waitFor({ timeout: 5000 })
    check(/Safe mode/.test(await toastText()), 'Open Soundpad is refused in safe mode (the real app is never started)')
  }
  // Pipe goes away: the page explains it.
  fake.close()
  await sleep(300)
  await page.getByRole('button', { name: 'Refresh' }).click()
  await page.locator('.badge', { hasText: /Not running|Remote control not reachable|Problem|Not found/ }).first().waitFor({ timeout: 15000 })
  await shot('soundpad-missing')

  // 8. light theme --------------------------------------------------------------------
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await sleep(500)
  await page.locator('nav .nav-item', { hasText: 'Audio' }).first().click()
  await page.waitForSelector('.snd-grid')
  await shot('board-light')
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Dark', exact: true }).click()

  check(pageErrors.length === 0, `no uncaught page errors (${pageErrors.join(' | ')})`)
  console.log('PROBE PASSED')
} finally {
  if (browser) await browser.close().catch((e) => console.error('disconnect failed:', e.message))
  await stop()
  fake.close()
  await sleep(1000)
  fs.rmSync(dataDir, { recursive: true, force: true })
}
