/* global window, document -- used inside page.evaluate callbacks, which run in the app page */
// Probe and screenshots for the Crosshair section.
//
//  - Runs the BUILT app (out/, made by `electron-vite build`; pnpm crosshair:shots builds it first)
//    with GCC_SAFE_MODE=1 and a throwaway GCC_DATA_DIR: no gamma, boost, helper, DNS or hotkey
//    change reaches the system, and the real %APPDATA% data is not touched.
//  - Does NOT touch dist\ (the installed copy) and never runs electron-builder.
//  - Clicks and keys go through the DevTools protocol into the app's own pages. No OS-level input.
//  - The "game" is a stand-in: a copy of node.exe named like the game, started by this script and
//    stopped by its exact PID. Nothing is selected by name or pattern.
//  - Asserts, through Electron's own APIs and the window's extended style bits, that the crosshair
//    window is centred, always on top, click-through and not activatable; then saves screenshots.
//
// Run: node scripts/crosshair-probe.mjs [--out <dir>]   (after electron-vite build)
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'
import { endPidIfUnder } from './lib/probe-stop.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const argValue = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const outDir = argValue('--out') ?? path.join(root, 'docs', 'screenshots')
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-crosshair-probe-'))
const standInDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-crosshair-standins-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const failures = []
const check = (cond, label, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`)
  if (!cond) failures.push(label)
}

// ---- demo data (version 3) ------------------------------------------------------------------
const base = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
const roblox = base.games[0]
const profile = (id, name, exe, presetId, crosshair) => ({ ...roblox, id, name, exe, presetId, bypassProfileId: null, gammaPreset: 'off', overlay: false, crosshair })
const redDot = {
  style: 'dot', armLength: 6, thickness: 3, gap: 4, outline: { enabled: true, color: '#000000', thickness: 1 }, centerDot: { enabled: false, size: 2 },
  opacity: 1, color: '#ff3b3b', scale: 1, rotation: 0, shadow: false, grid: { size: 5, cells: '0010000100111110010000100' }
}
const data = {
  version: 3,
  settings: { ...base.settings, crosshair: { hotkey: 'CommandOrControl+Shift+X', defaultPresetId: 'stock-open-cross-green', displayId: null, offsetX: 0, offsetY: 0 } },
  bypassProfiles: base.bypassProfiles,
  games: [
    profile('counter-strike-2', 'Counter-Strike 2', 'cs2.exe', 'counter-strike-2', { presetId: 'user-red-dot', show: true }),
    profile('valorant', 'VALORANT', 'VALORANT-Win64-Shipping.exe', 'valorant', { presetId: 'stock-ring-white', show: false }),
    profile('weak-test', 'Call of Duty (shared name)', 'cod.exe', 'call-of-duty-steam', { presetId: 'stock-t-shape-green', show: true }),
    { ...profile('roblox', 'Roblox', 'RobloxPlayerBeta.exe', 'roblox', null), bypassProfileId: 'roblox' }
  ],
  library: { confirmedExes: {} },
  crosshairs: [
    { id: 'user-red-dot', name: 'My red dot', spec: redDot },
    { id: 'user-wide-ring', name: 'Wide ring', spec: { ...redDot, style: 'ring', armLength: 14, thickness: 2, color: '#00e5ff' } }
  ]
}
for (const g of data.games) if (g.crosshair === null) delete g.crosshair
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(data, null, 2))

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
delete env.ELECTRON_RENDERER_URL
const electronExe = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const app = await electron.launch({ executablePath: electronExe, args: [root], env, cwd: root })
const appPid = app.process().pid
console.log('started app, PID', appPid, 'data folder', dataDir)

const standIns = []
function startStandIn(exeName) {
  const file = path.join(standInDir, exeName)
  fs.copyFileSync(process.execPath, file)
  const child = spawn(file, ['-e', 'setTimeout(() => {}, 180000)'], { stdio: 'ignore', windowsHide: true })
  standIns.push(child.pid)
  console.log('started stand-in', exeName, 'PID', child.pid)
  return child.pid
}
function stopPid(pid) {
  // Only a stand-in this script copied into its own throwaway folder; the live path is re-read first.
  const r = endPidIfUnder(pid, standInDir)
  console.log(r.ended ? 'stopped PID' : 'NOT stopped PID', pid, r.reason)
}
function isAlive(p) {
  try {
    process.kill(p, 0)
    return true
  } catch {
    return false
  }
}

/** Facts about the crosshair window from the main process. */
const crosshairFacts = () =>
  app.evaluate(({ BrowserWindow, screen }, appRoot) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('crosshair.html'))
    if (!w) return null
    const b = w.getBounds()
    const d = screen.getDisplayMatching(b)
    const req = typeof require === 'function' ? require : process.mainModule.require
    const koffi = req(appRoot + '/node_modules/koffi')
    const user32 = koffi.load('user32.dll')
    const getLong = user32.func('intptr_t __stdcall GetWindowLongPtrW(uintptr_t hWnd, int nIndex)')
    const hwnd = w.getNativeWindowHandle().readBigUInt64LE(0)
    const ex = Number(BigInt.asUintN(32, BigInt(getLong(hwnd, -20))))
    return {
      bounds: b,
      display: { id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor, primary: d.id === screen.getPrimaryDisplay().id },
      visible: w.isVisible(),
      alwaysOnTop: w.isAlwaysOnTop(),
      focusable: w.isFocusable(),
      focused: w.isFocused(),
      exTopmost: (ex & 0x8) !== 0,
      exTransparent: (ex & 0x20) !== 0,
      exNoActivate: (ex & 0x08000000) !== 0,
      exLayered: (ex & 0x80000) !== 0
    }
  }, root.split(path.sep).join('/'))

/** Pixels of the crosshair window's own page: bounding box of the painted (non transparent) pixels. */
const paintedBox = () =>
  app.evaluate(async ({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('crosshair.html'))
    if (!w) return null
    const img = await w.webContents.capturePage()
    const { width, height } = img.getSize()
    const bmp = img.toBitmap() // BGRA
    let minX = width, minY = height, maxX = -1, maxY = -1, count = 0
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if ((bmp[(y * width + x) * 4 + 3] ?? 0) > 0) {
          count++
          if (x < minX) minX = x
          if (y < minY) minY = y
          if (x > maxX) maxX = x
          if (y > maxY) maxY = y
        }
      }
    }
    return { width, height, count, minX, minY, maxX, maxY, png: img.toPNG().toString('base64') }
  })

async function waitFor(fn, what, timeoutMs = 20000) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${what}`)
    await sleep(250)
  }
}

try {
  const win = await app.firstWindow()
  await win.setViewportSize({ width: 1280, height: 2000 })
  await win.waitForSelector('.nav-item', { timeout: 30000 })
  const status = () => win.evaluate(() => window.gcc.invoke('status:get'))
  const invoke = (channel, ...args) => win.evaluate(([c, a]) => window.gcc.invoke(c, ...a), [channel, args])
  const nav = async (label) => {
    await win.locator('nav .nav-item', { hasText: label }).first().click()
    await sleep(700)
  }
  const shot = async (name, locator) => {
    await sleep(500)
    const file = path.join(outDir, `crosshair-${name}.png`)
    if (locator) await locator.screenshot({ path: file })
    else await win.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }

  // ---- the page, the designer, the library -------------------------------------------------
  await nav('Crosshair')
  await win.waitForSelector('section[aria-label="Designer"]')
  const info = await invoke('app:info')
  check(info.safeMode === true, 'running in safe mode')
  await win.getByRole('button', { name: 'Show the default crosshair' }).waitFor()
  await shot('designer', win.locator('section[aria-label="Designer"]'))
  const stockCount = await win.locator('ul[aria-label="Stock crosshairs"] > li').count()
  check(stockCount >= 24, 'the library lists 24 or more stock crosshairs', String(stockCount))
  check((await win.locator('ul[aria-label="Your crosshairs"] > li').count()) === 2, 'the two saved crosshairs are listed')
  await shot('library', win.locator('section[aria-label="Crosshair library"]'))

  // ---- keyboard: style select, a pixel grid cell -------------------------------------------
  await win.locator('#xh-style').selectOption('grid')
  const cell = win.locator('.xh-cell').first()
  await cell.focus()
  const before = await cell.getAttribute('aria-pressed')
  await win.keyboard.press('Space')
  const after = await win.locator('.xh-cell').first().getAttribute('aria-pressed')
  check(before !== after, 'a pixel grid cell is switched with the Space key', `${before} -> ${after}`)
  await win.keyboard.press('ArrowRight')
  const focusedLabel = await win.evaluate(() => document.activeElement?.getAttribute('aria-label'))
  check(focusedLabel === 'Row 1, column 2', 'arrow keys move between pixel grid cells', String(focusedLabel))
  await shot('designer-grid', win.locator('section[aria-label="Designer"]'))
  await win.locator('#xh-style').selectOption('gap-cross')

  // ---- the real window: toggle from the page's button (same code as the hotkey and the tray) --
  const primaryId = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().id)
  await invoke('settings:update', { crosshair: { ...data.settings.crosshair, displayId: primaryId } })
  await invoke('crosshair:toggle')
  const f = await waitFor(async () => {
    const x = await crosshairFacts()
    return x?.visible ? x : null
  }, 'the crosshair window to appear')
  console.log('crosshair window', JSON.stringify(f))
  const cx = f.bounds.x + f.bounds.width / 2
  const cy = f.bounds.y + f.bounds.height / 2
  const dcx = f.display.bounds.x + f.display.bounds.width / 2
  const dcy = f.display.bounds.y + f.display.bounds.height / 2
  check(f.display.primary && Math.abs(cx - dcx) <= 0.5 && Math.abs(cy - dcy) <= 0.5, 'window centre equals the display centre', `window ${cx},${cy} display ${dcx},${dcy} scale ${f.display.scaleFactor}`)
  check(f.alwaysOnTop && f.exTopmost, 'always on top (flag and WS_EX_TOPMOST)')
  check(f.exTransparent, 'click-through (WS_EX_TRANSPARENT is set)')
  check(!f.focusable && f.exNoActivate, 'not focusable (WS_EX_NOACTIVATE is set)')
  check(!f.focused, 'does not take focus')
  check(f.exLayered, 'transparent (layered window)')
  const st = await status()
  check(st.crosshair.visible && st.crosshair.source === 'manual' && /Open cross, green/.test(st.crosshair.presetName ?? ''), 'status says the default crosshair is showing', JSON.stringify(st.crosshair))

  await sleep(800)
  const box = await paintedBox()
  if (box && box.count > 0) {
    const midX = (box.minX + box.maxX + 1) / 2
    const midY = (box.minY + box.maxY + 1) / 2
    check(Math.abs(midX - box.width / 2) <= 1 && Math.abs(midY - box.height / 2) <= 1, 'the painted pixels are centred in the window', `box ${box.minX}-${box.maxX} x ${box.minY}-${box.maxY} in ${box.width}x${box.height}`)
    // an open cross: the exact centre pixel is empty
    fs.writeFileSync(path.join(outDir, 'crosshair-window.png'), Buffer.from(box.png, 'base64'))
    console.log('saved docs/screenshots/crosshair-window.png')
  } else {
    check(false, 'the crosshair window paints pixels', JSON.stringify(box))
  }

  // offsets move it by whole pixels
  await invoke('settings:update', { crosshair: { ...data.settings.crosshair, displayId: primaryId, offsetX: 40, offsetY: -20 } })
  await sleep(500)
  const moved = await crosshairFacts()
  const sf = moved.display.scaleFactor
  check(Math.abs(moved.bounds.x - f.bounds.x - Math.round(40 / sf)) <= 1 && Math.abs(moved.bounds.y - f.bounds.y - Math.round(-20 / sf)) <= 1, 'the pixel offset moves the window', `${moved.bounds.x - f.bounds.x},${moved.bounds.y - f.bounds.y} at ${sf}`)
  await invoke('settings:update', { crosshair: { ...data.settings.crosshair, displayId: primaryId } })

  await invoke('crosshair:toggle')
  await sleep(500)
  const hidden = await crosshairFacts()
  check(hidden !== null && hidden.visible === false, 'the toggle hides it again')

  // a chosen display that is not there is an error, not a quiet other display
  let err = null
  await invoke('settings:update', { crosshair: { ...data.settings.crosshair, displayId: 987654 } })
  try {
    await invoke('crosshair:toggle')
  } catch (e) {
    err = String(e.message ?? e)
  }
  check(err !== null && /not connected/.test(err), 'a display that is not connected is refused in words', String(err).slice(0, 120))
  await invoke('settings:update', { crosshair: { ...data.settings.crosshair, displayId: primaryId } })

  // automatic display: the game window in front if it can be told, else the main display
  await invoke('settings:update', { crosshair: { ...data.settings.crosshair, displayId: null } })
  await invoke('crosshair:toggle')
  const auto = (await status()).crosshair
  check(auto.visible && (auto.displayHow === 'game-window' || auto.displayHow === 'primary'), 'automatic display picks the window in front or the main display', JSON.stringify({ how: auto.displayHow, label: auto.displayLabel }))
  await invoke('crosshair:toggle')
  await invoke('settings:update', { crosshair: { ...data.settings.crosshair, displayId: primaryId } })

  // ---- a game profile: stand-in process starts and exits -----------------------------------
  const csPid = startStandIn('cs2.exe')
  await waitFor(async () => (await status()).crosshair.visible, 'the crosshair to show when cs2.exe runs', 30000)
  const sg = await status()
  check(sg.crosshair.source === 'game' && sg.crosshair.gameName === 'Counter-Strike 2' && sg.crosshair.presetName === 'My red dot', 'the game profile crosshair showed when its program started', JSON.stringify(sg.crosshair))
  await shot('game-running')
  stopPid(csPid)
  await waitFor(async () => !(await status()).crosshair.visible, 'the crosshair to hide when cs2.exe exits', 30000)
  check(true, 'the crosshair hid when the game exited')
  check(!isAlive(csPid), 'the stand-in process is gone')

  // ---- weak program name: never applies by itself ------------------------------------------
  const weakPid = startStandIn('cod.exe')
  await sleep(7000)
  const sw = await status()
  check(!sw.crosshair.visible, 'a shared program name (cod.exe) never shows a crosshair by itself', JSON.stringify(sw.crosshair))
  check(sw.runningGames.every((g) => g.exe !== 'cod.exe'), 'and it is not reported as a running game')
  stopPid(weakPid)

  // ---- per-game assignment, native helper, light theme --------------------------------------
  await nav('Games')
  await shot('games-page')
  await nav('Crosshair')
  const rows = win.locator('details.xh-gamerow')
  await rows.first().locator('summary').click()
  await sleep(400)
  const gamesCard = win.locator('section[aria-label="Crosshair for each game"]')
  await gamesCard.scrollIntoViewIfNeeded()
  await shot('per-game', gamesCard)
  const noteText = await gamesCard.innerText()
  check(/Anti-cheat: Valve Anti-Cheat/.test(noteText), 'the per-game note names the anti-cheat')
  check(/Overlay concerns: not documented\./.test(noteText), 'the per-game note says overlay concerns are not documented')
  check(/separate window, nothing is injected/.test(noteText), 'the per-game note carries the rules sentence')

  const native = win.locator('section[aria-label="In the game itself"]')
  await native.scrollIntoViewIfNeeded()
  await shot('native-cs2', native)
  const cs2Text = await native.innerText()
  check(/cl_crosshairstyle 4/.test(cs2Text) && /cl_crosshaircolor_r 0/.test(cs2Text) && /Approximate/.test(cs2Text), 'the CS2 commands are shown and marked approximate')
  await win.getByRole('button', { name: 'VALORANT', exact: true }).click()
  await win.locator('#xh-val').fill('0;s;1;P;c;5;h;0;m;1;0l;3;0o;0;0a;1;0f;0;1b;0')
  await win.getByRole('button', { name: 'Import into the designer' }).last().click()
  await sleep(400)
  check(/Imported as an approximation/.test(await native.innerText()), 'a VALORANT code is imported and labelled approximate')
  await shot('native-valorant', native)
  await win.locator('#xh-val').fill('hello there')
  await win.getByRole('button', { name: 'Import into the designer' }).last().click()
  await sleep(300)
  check(/not accepted/.test(await native.innerText()), 'a bad VALORANT code is refused in words')

  // share code round trip through the page
  await invoke('crosshair:copy', 'GCC-XH1-test').catch(() => undefined)
  const code = await invoke('crosshair:encode', data.crosshairs[0].spec)
  const back = await invoke('crosshair:decode', code)
  check(JSON.stringify(back.spec) === JSON.stringify(data.crosshairs[0].spec), 'share code round trip', code)
  let bad = null
  try {
    await invoke('crosshair:decode', 'GCC-XH1-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
  } catch (e) {
    bad = String(e.message ?? e)
  }
  check(bad !== null && /does not check out|too short|wrong length/.test(bad), 'a damaged share code is refused with a sentence', String(bad).slice(0, 100))

  await win.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await win.getByRole('button', { name: 'Light', exact: true }).click()
  await sleep(500)
  await nav('Crosshair')
  await shot('designer-light', win.locator('section[aria-label="Designer"]'))
  await win.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await win.getByRole('button', { name: 'Dark', exact: true }).click()
} finally {
  for (const p of standIns) if (isAlive(p)) stopPid(p)
  await app.close().catch((e) => console.error('close failed:', e.message))
  await sleep(1500)
  if (appPid !== undefined && isAlive(appPid)) {
    console.log('app still running, stopping PID', appPid)
    process.kill(appPid)
  }
  fs.rmSync(dataDir, { recursive: true, force: true })
  fs.rmSync(standInDir, { recursive: true, force: true })
}
console.log(failures.length === 0 ? 'ALL CHECKS PASSED' : `FAILED: ${failures.join('; ')}`)
process.exit(failures.length === 0 ? 0 : 1)
