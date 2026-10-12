/* global window, document */
// Live probe: do the editing shortcuts and the right-click menu work in the real app window?
//  - Runs the BUILT app (out/) in safe mode (GCC_SAFE_MODE=1) with a throwaway data folder.
//  - Saves the owner's clipboard (text, html, rtf, image) first and RESTORES it at the end.
//  - Focus is set with a real click through the DevTools protocol; keys are sent with
//    webContents.sendInputEvent. No OS-level input of any kind.
//  - Closes the app it started, by its PID.
// Run: pnpm build:app && node scripts/paste-probe.mjs [--shots <dir>]
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : null
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-paste-'))
const defaults = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(defaults, null, 2))
const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir }
delete env.ELECTRON_RENDERER_URL

// --exe <path> probes a packaged build instead of the dev build in out/.
const exeIdx = process.argv.indexOf('--exe')
const packagedExe = exeIdx >= 0 ? process.argv[exeIdx + 1] : undefined
const app = await electron.launch({
  executablePath: packagedExe ?? path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe'),
  args: packagedExe ? [] : [root],
  env,
  cwd: root
})
const pid = app.process().pid
console.log('started app, PID', pid)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`)
  if (!ok) failures++
}

// ---- save the owner's clipboard (every standard format: text, html, rtf, images) ----
// Electron 44's clipboard is promise based: read() gives ClipboardItems whose types are MIME types.
const saved = await app.evaluate(async ({ clipboard }) => {
  const out = []
  for (const item of await clipboard.read()) {
    const entry = {}
    for (const type of item.types) {
      if (type.startsWith('electron ')) continue
      const blob = await item.getType(type)
      entry[type] = Buffer.from(await blob.arrayBuffer()).toString('base64')
    }
    out.push(entry)
  }
  return out
})
console.log('saved clipboard formats:', saved.flatMap((e) => Object.keys(e)).join(', ') || '(empty)')
const restore = () =>
  app.evaluate(async ({ clipboard, ClipboardItem }, items) => {
    await clipboard.clear()
    const list = items.map((entry) => {
      const parts = {}
      for (const [type, b64] of Object.entries(entry)) parts[type] = new Blob([Buffer.from(b64, 'base64')], { type })
      return new ClipboardItem(parts)
    })
    if (list.length > 0) await clipboard.write(list)
  }, saved)

const setClipboard = (text) => app.evaluate(({ clipboard }, t) => (t === '' ? clipboard.clear() : clipboard.writeText(t)), text)
const readClipboardText = () => app.evaluate(({ clipboard }) => clipboard.readText())
const key = (keyCode, modifiers) =>
  app.evaluate(
    ({ BrowserWindow }, a) => {
      const wc = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.getTitle() !== 'Game Control Center overlay').webContents
      wc.sendInputEvent({ type: 'keyDown', keyCode: a.keyCode, modifiers: a.modifiers })
      if (a.keyCode.length === 1) wc.sendInputEvent({ type: 'char', keyCode: a.keyCode, modifiers: a.modifiers })
      wc.sendInputEvent({ type: 'keyUp', keyCode: a.keyCode, modifiers: a.modifiers })
    },
    { keyCode, modifiers }
  )

// A screenshot of the real screen region (not input): needed because the native menu is not part of the page.
async function shotWindow(name) {
  const rect = await app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.getTitle() !== 'Game Control Center overlay')
    const r = screen.dipToScreenRect(w, w.getBounds())
    return { x: r.x, y: r.y, width: r.width, height: r.height }
  })
  const file = path.join(shotsDir, `${name}.png`)
  const ps = `Add-Type -AssemblyName System.Drawing; $b = New-Object System.Drawing.Bitmap(${rect.width}, ${rect.height}); $g = [System.Drawing.Graphics]::FromImage($b); $g.CopyFromScreen(${rect.x}, ${rect.y}, 0, 0, $b.Size); $b.Save('${file.replace(/'/g, "''")}'); $g.Dispose(); $b.Dispose()`
  await new Promise((resolve, reject) =>
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], (err) => (err ? reject(err) : resolve()))
  )
  console.log('saved', file)
}

try {
  const win = await app.firstWindow()
  await win.waitForSelector('.nav-item', { timeout: 20000 })
  await win.locator('nav .nav-item', { hasText: 'Network' }).first().click()
  await sleep(700)
  const field = win.locator('#nt-host')
  const value = () => field.inputValue()
  const focusField = async () => {
    await field.click() // a real CDP mouse click
    await sleep(100)
  }
  const clear = async () => {
    await field.fill('')
    await focusField()
  }

  // Ctrl+V
  await setClipboard('paste-probe-123')
  await clear()
  await key('V', ['control'])
  await sleep(250)
  check('Ctrl+V pastes into a text field', (await value()) === 'paste-probe-123', JSON.stringify(await value()))

  // Shift+Insert
  await clear()
  await key('Insert', ['shift'])
  await sleep(250)
  check('Shift+Insert pastes', (await value()) === 'paste-probe-123', JSON.stringify(await value()))

  // Ctrl+A then Ctrl+C then Ctrl+X
  await field.fill('select-me')
  await focusField()
  await setClipboard('')
  await key('A', ['control'])
  await key('C', ['control'])
  await sleep(250)
  const copied = await readClipboardText()
  check('Ctrl+A then Ctrl+C copies the field text', copied === 'select-me', JSON.stringify(copied))
  await key('X', ['control'])
  await sleep(250)
  const cut = await readClipboardText()
  check('Ctrl+X cuts the selection', (await value()) === '' && cut === 'select-me', `field=${JSON.stringify(await value())} clipboard=${JSON.stringify(cut)}`)

  // Ctrl+Z / Ctrl+Y
  await key('Z', ['control'])
  await sleep(250)
  check('Ctrl+Z undoes the cut', (await value()) === 'select-me', JSON.stringify(await value()))
  await key('Y', ['control'])
  await sleep(250)
  check('Ctrl+Y redoes it', (await value()) === '', JSON.stringify(await value()))

  // The hotkey-capture field must not eat Ctrl+V, and pasting into it does nothing harmful.
  await win.locator('nav .nav-item', { hasText: 'Gamma' }).first().click()
  await sleep(500)
  const hk = win.getByRole('button', { name: /Gamma hotkey/ })
  const before = await hk.textContent()
  await hk.focus()
  await setClipboard('x')
  await key('V', ['control'])
  await sleep(200)
  check('hotkey field outside capture mode ignores Ctrl+V (no change)', (await hk.textContent()) === before, await hk.textContent())

  // Right-click menu. A native menu is not in the page, so the app (in safe mode) records its labels.
  const lastMenu = () => app.evaluate(() => globalThis.__gccLastContextMenu ?? null)
  const closeMenu = () => app.evaluate(() => globalThis.__gccMenu?.closePopup())
  await win.locator('nav .nav-item', { hasText: 'Network' }).first().click()
  await sleep(500)
  await field.fill('menu text')
  await field.click()
  await key('A', ['control'])
  await field.click({ button: 'right' })
  await sleep(500)
  const editMenu = await lastMenu()
  check('right-click in a text field shows Undo, Redo, Cut, Copy, Paste, Select all', JSON.stringify(editMenu) === JSON.stringify(['Undo', 'Redo', 'Cut', 'Copy', 'Paste', 'Select all']), JSON.stringify(editMenu))
  if (shotsDir) await shotWindow('context-menu-field')
  await closeMenu()
  await sleep(200)

  // Menu Paste uses the same path as Ctrl+V; check it by running the same IPC the menu item calls.
  await win.evaluate(() => window.gcc.invoke('edit:run', 'selectAll'))
  await setClipboard('from-menu')
  await win.evaluate(() => window.gcc.invoke('edit:run', 'paste'))
  await sleep(200)
  check('edit:run paste replaces the selection', (await value()) === 'from-menu', JSON.stringify(await value()))

  // Selected static text: Copy only.
  await win.locator('nav .nav-item', { hasText: 'Dashboard' }).first().click()
  await sleep(500)
  // Select the heading text with a script range, then right-click on the text itself.
  const at = await win.evaluate(() => {
    const h = document.querySelector('h1')
    const range = document.createRange()
    range.selectNodeContents(h)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    const r = range.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })
  await win.mouse.click(at.x, at.y, { button: 'right' })
  await sleep(500)
  const textMenu = await lastMenu()
  check('right-click on selected page text shows only Copy', JSON.stringify(textMenu) === JSON.stringify(['Copy']), JSON.stringify(textMenu))
  if (shotsDir) await shotWindow('context-menu-text')
  await closeMenu()
} finally {
  await restore()
  const after = await app
    .evaluate(async ({ clipboard }) => {
      const out = []
      for (const item of await clipboard.read()) {
        const entry = {}
        for (const type of item.types) {
          if (type.startsWith('electron ')) continue
          entry[type] = Buffer.from(await (await item.getType(type)).arrayBuffer()).toString('base64')
        }
        out.push(entry)
      }
      return out
    })
    .catch(() => null)
  const same = JSON.stringify(after) === JSON.stringify(saved)
  console.log(`clipboard restored: ${same}`)
  if (!same) console.log('before:', JSON.stringify(saved).slice(0, 300), 'after:', JSON.stringify(after).slice(0, 300))
  try {
    await app.close()
  } catch {
    // fall through to the PID check below
  }
  try {
    process.kill(pid, 0)
    process.kill(pid) // only the app this script started
    console.log('stopped app, PID', pid)
  } catch {
    // already gone
  }
  fs.rmSync(dataDir, { recursive: true, force: true })
}
process.exit(failures === 0 ? 0 : 1)
