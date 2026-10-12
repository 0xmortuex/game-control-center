// Drives the Tools page in a real window and takes docs/screenshots/tools-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1, a throwaway
//    data folder and GCC_TOOLS_FIXTURE: the cleaner and the space viewer then work ONLY inside a
//    fixture tree written in a throwaway temp folder (and delete there directly). This PC's real
//    Temp, caches and drives are never scanned. Memory (process names and sizes) and the launcher
//    detection (registry, fixed paths, Start menu) are read-only and do read this PC.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Closes what it started by its exact PID (and that process's own children).
//
// Run: node scripts/tools-probe.mjs [--out <dir>] [--port 9341]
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
const port = Number(argValue('--port') ?? 9341)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-tools-probe-'))
fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))

// ---- the fixture tree -------------------------------------------------------
// Outside the data folder: the app never lists its own data folder, which is the point of that rule.
const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-tools-fixture-'))
const MB = 1024 * 1024
const DAY = 24 * 60 * 60 * 1000
const put = (rel, bytes, ageDays = 0) => {
  const f = path.join(fx, ...rel.split('/'))
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, Buffer.alloc(bytes, 7))
  const t = new Date(Date.now() - ageDays * DAY)
  fs.utimesSync(f, t, t)
}
for (let i = 0; i < 12; i++) put(`Local/Temp/installer-${i}.tmp`, 300 * 1024 + i * 1000, 20 + i)
put('Local/Temp/old-big.etl', 9 * MB, 45)
put('Local/Temp/today.tmp', 120 * 1024, 0)
put('Local/Temp/yesterday.tmp', 80 * 1024, 1)
put('Local/CrashDumps/game.dmp', 14 * MB, 5)
put('Local/D3DSCache/shaders.bin', 6 * MB, 2)
put('Local/NVIDIA/DXCache/cache.bin', 4 * MB, 2)
put('Local/Google/Chrome/User Data/Default/Cache/Cache_Data/f_000001', 11 * MB, 1)
put('Local/Google/Chrome/User Data/Default/Cookies', 40000, 1)
put('Local/Google/Chrome/User Data/Default/History', 90000, 1)
put('Local/Microsoft/Edge/User Data/Default/Code Cache/js/a', 3 * MB, 3)
put('Local/Mozilla/Firefox/Profiles/abc.default-release/cache2/entries/e1', 5 * MB, 3)
put('Local/Mozilla/Firefox/Profiles/abc.default-release/cookies.sqlite', 50000, 3)
put('Windows/Temp/system.tmp', 2 * MB, 9)
put('Windows/SoftwareDistribution/Download/update.cab', 22 * MB, 9)
put('Local/Microsoft/Windows/INetCache/IE/x.dat', 800 * 1024, 4)
put('Local/Microsoft/Windows/Explorer/thumbcache_256.db', 3 * MB, 4)
// space viewer tree
put('Space/Games/ShooterX/data.pak', 48 * MB)
put('Space/Games/ShooterX/movies/intro.mp4', 18 * MB)
put('Space/Games/ShooterX/textures/ground.dds', 9 * MB)
put('Space/Games/ShooterX/textures/sky.dds', 7 * MB)
put('Space/Games/ShooterX/bin/ShooterX.exe', 6 * MB)
put('Space/Games/Racer/racer.pak', 30 * MB)
put('Space/Games/Racer/audio/music.ogg', 12 * MB)
put('Space/Videos/holiday.mkv', 26 * MB)
put('Space/Videos/clip.mp4', 8 * MB)
put('Space/Backups/images.vhdx', 20 * MB)
put('Space/Backups/archive.zip', 10 * MB)
put('Space/Documents/report.pdf', 3 * MB)
for (let i = 0; i < 120; i++) put(`Space/Documents/notes/note-${i}.txt`, 4000 + i)
for (let i = 0; i < 40; i++) put(`Space/Projects/app/src/file-${i}.ts`, 9000)
put('Space/Projects/app/package-lock.json', 2 * MB)

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_TOOLS_FIXTURE: fx }
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
const pid = child.pid
console.log('started dev app, PID', pid, 'data folder', dataDir)
let log = ''
child.stdout.on('data', (d) => (log += d))
child.stderr.on('data', (d) => (log += d))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const exists = (rel) => fs.existsSync(path.join(fx, ...rel.split('/')))
function check(cond, what) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`)
  console.log('ok:', what)
}

async function stop() {
  if (pid === undefined) return
  // /T = this PID and the processes it started; nothing is selected by name.
  const r = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8' })
  console.log('stopped PID', pid, (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] ?? '')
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
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  const shot = async (name, locator) => {
    await sleep(500)
    const file = path.join(outDir, `tools-${name}.png`)
    if (locator) await locator.screenshot({ path: file })
    else await page.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }
  const tab = async (label) => {
    await page.locator('.segmented button', { hasText: label }).click()
    await sleep(300)
  }

  await page.locator('nav .nav-item', { hasText: 'Tools' }).first().click()
  await page.waitForSelector('.tools-cat', { timeout: 30000 })
  await page.getByText('Scanning').waitFor({ state: 'detached', timeout: 60000 }).catch(() => undefined)
  await sleep(500)

  // ---- disk cleaner ---------------------------------------------------------
  const titles = await page.locator('.tools-cat-title').allInnerTexts()
  console.log('categories:', titles.join(' | '))
  for (const t of ['Temp files older than 7 days', 'Windows Temp', 'Chrome cache', 'Edge cache', 'Firefox cache', 'DirectX shader cache', 'Windows Update download cache']) {
    check(titles.includes(t), `category "${t}" is listed`)
  }
  const checked = await page.locator('.tools-cat input[type=checkbox]:checked').count()
  console.log('ticked by default:', checked)
  check(checked === 1, 'only one category is ticked by default')
  const oldRow = page.locator('.tools-cat', { hasText: 'Temp files older than 7 days' })
  check(await oldRow.locator('input[type=checkbox]').isChecked(), 'the ticked one is "Temp files older than 7 days"')
  const winTemp = page.locator('.tools-cat', { hasText: 'Windows Temp' })
  check(await winTemp.locator('input[type=checkbox]').isDisabled(), 'Windows Temp cannot be ticked (needs admin)')
  await shot('cleaner')

  await oldRow.getByRole('button', { name: /Show the files/ }).click()
  await oldRow.locator('.tools-table tbody tr').first().waitFor({ timeout: 10000 })
  const fileRows = await oldRow.locator('.tools-table tbody tr').count()
  check(fileRows === 13, `the expanded list shows the 13 old temp files (saw ${fileRows})`)
  await shot('cleaner-files', page.locator('main.content'))
  await oldRow.getByRole('button', { name: /Hide the files/ }).click()

  // Tick the crash dumps too, then clean: the dialog must state the exact count and size.
  await page.locator('.tools-cat', { hasText: 'Crash dumps' }).locator('input[type=checkbox]').check()
  await page.getByRole('button', { name: /Clean ticked/ }).click()
  const dialog = page.getByRole('dialog')
  await dialog.waitFor({ timeout: 10000 })
  const dialogText = await dialog.innerText()
  console.log('confirm dialog:', dialogText.replace(/\s+/g, ' '))
  check(/14 files/.test(dialogText), 'the confirmation states the exact count (13 temp + 1 dump = 14 files)')
  const expectedBytes = 12 * 300 * 1024 + (0 + 1 + 2 + 3 + 4 + 5 + 6 + 7 + 8 + 9 + 10 + 11) * 1000 + 9 * MB + 14 * MB
  const mbText = (expectedBytes / MB).toFixed(1)
  check(dialogText.includes(`${mbText} MB`), `the confirmation states the size (${mbText} MB)`)
  await shot('cleaner-confirm')
  await dialog.getByRole('button', { name: /^Clean 14 files$/ }).click()
  await page.getByText('Clean-up finished').waitFor({ timeout: 30000 })
  await shot('cleaner-result')
  check(!exists('Local/Temp/installer-0.tmp') && !exists('Local/Temp/old-big.etl') && !exists('Local/CrashDumps/game.dmp'), 'the ticked files are gone from the fixture')
  check(exists('Local/Temp/today.tmp') && exists('Local/Temp/yesterday.tmp'), 'recent temp files are untouched')
  check(exists('Local/Google/Chrome/User Data/Default/Cookies') && exists('Local/Google/Chrome/User Data/Default/History'), 'Chrome cookies and history are untouched')
  check(exists('Local/Google/Chrome/User Data/Default/Cache/Cache_Data/f_000001'), 'unticked Chrome cache is untouched')
  check(exists('Windows/Temp/system.tmp'), 'admin-only locations are untouched')
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByText('What was removed').waitFor()
  const logRows = await page.locator('.tools-table', { hasText: 'Removed' }).locator('tbody tr').count()
  check(logRows >= 1, 'the removal log has an entry')
  await shot('cleaner-log', page.locator('main.content'))

  // ---- space viewer -----------------------------------------------------------
  await tab('Space viewer')
  await page.locator('.tools-drive').first().waitFor({ timeout: 10000 })
  await shot('space-choose')
  await page.getByRole('button', { name: 'Scan', exact: true }).click()
  await page.locator('.tools-tile').first().waitFor({ timeout: 60000 })
  await sleep(500)
  const tiles = await page.locator('.tools-tile').count()
  console.log('treemap tiles at the top:', tiles)
  check(tiles >= 4, 'the treemap shows the top-level folders')
  const rowsTop = await page.locator('.tools-table', { hasText: '% of folder' }).locator('tbody tr').allInnerTexts()
  console.log('top level rows:', rowsTop.map((r) => r.replace(/\s+/g, ' ')).join(' | '))
  check(rowsTop[0].includes('Games'), 'Games is the biggest folder at the top')
  const legend = await page.locator('.tools-legend li').allInnerTexts()
  check(legend.some((l) => l.includes('Archives')) && legend.some((l) => l.includes('Video')), 'the legend lists file types')
  await shot('space-treemap', page.locator('main.content'))

  // Drill down: Games > ShooterX, then use the breadcrumb and Back.
  await page.locator('.tools-table').getByRole('button', { name: 'Games', exact: true }).click()
  await page.locator('.tools-crumb', { hasText: 'Games' }).waitFor()
  await page.locator('.tools-table').getByRole('button', { name: 'ShooterX', exact: true }).click()
  await page.locator('.tools-crumb', { hasText: 'ShooterX' }).waitFor()
  const inner = await page.locator('.tools-table', { hasText: '% of folder' }).locator('tbody tr').allInnerTexts()
  console.log('ShooterX rows:', inner.map((r) => r.replace(/\s+/g, ' ')).join(' | '))
  check(inner[0].includes('data.pak'), 'data.pak is the biggest item in ShooterX')
  await shot('space-drilldown', page.locator('main.content'))
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await page.locator('.tools-crumb', { hasText: 'Games' }).waitFor()
  check((await page.locator('.tools-crumb', { hasText: 'ShooterX' }).count()) === 0, 'Back returns to the Games folder')

  // Sort by name.
  await page.locator('th button', { hasText: 'Name' }).click()
  const sortedNames = await page.locator('.tools-table', { hasText: '% of folder' }).locator('tbody tr td:first-child').allInnerTexts()
  check(sortedNames.map((s) => s.trim()).join(',') === [...sortedNames].map((s) => s.trim()).sort((a, b) => a.localeCompare(b)).join(','), 'sorting by name works')

  // Move a file to the Recycle Bin (fixture: deleted directly in safe mode).
  await page.locator('.tools-breadcrumb, .tools-crumbs').getByRole('button', { name: 'Games', exact: false }).first().click().catch(() => undefined)
  await page.locator('.tools-table').getByRole('button', { name: 'Racer', exact: true }).click()
  await page.locator('.tools-crumb', { hasText: 'Racer' }).waitFor()
  await page.locator('.tools-table').getByRole('button', { name: 'racer.pak', exact: true }).click()
  await page.getByRole('button', { name: /Move to Recycle Bin\.\.\./ }).click()
  const dlg = page.getByRole('dialog')
  await dlg.waitFor()
  const dlgText = await dlg.innerText()
  check(/racer\.pak/.test(dlgText) && /30\.0 MB/.test(dlgText), 'the Recycle Bin confirmation names the file and its size')
  await shot('space-confirm')
  await dlg.getByRole('button', { name: 'Move to Recycle Bin' }).click()
  for (let i = 0; i < 60 && (await page.getByText('racer.pak', { exact: true }).count()) > 0; i++) await sleep(250)
  check((await page.getByText('racer.pak', { exact: true }).count()) === 0, 'racer.pak is gone from the table and the largest-files list')
  check(!exists('Space/Games/Racer/racer.pak'), 'the file was removed after the confirmed action')
  check(exists('Space/Games/ShooterX/data.pak'), 'other files are untouched')
  await shot('space-after-move', page.locator('main.content'))

  // ---- memory ---------------------------------------------------------------
  await tab('Memory')
  await page.locator('.tools-meter').first().waitFor({ timeout: 20000 })
  await page.locator('.tools-check input').first().waitFor()
  const honest = 'Windows already manages memory. Trimming frees RAM now, but those apps may be slower for a moment while they reload; it does not raise FPS.'
  check((await page.locator('main.content').innerText()).includes(honest), 'the honest trimming text is shown')
  const protectedDisabled = await page.locator('.tools-check input:disabled').count()
  const enabled = await page.locator('.tools-check input:not(:disabled)').count()
  console.log(`process rows: ${protectedDisabled} protected (disabled), ${enabled} selectable`)
  check(protectedDisabled > 0, 'protected processes cannot be ticked')
  await shot('memory', page.locator('main.content'))

  // ---- launcher cards ---------------------------------------------------------
  await page.locator('.tools-launcher').first().waitFor({ timeout: 30000 })
  const cards = await page.locator('.tools-launcher').allInnerTexts()
  console.log('launcher cards:', cards.map((c) => c.replace(/\s+/g, ' ')).join(' || '))
  check(cards.length === 3, 'three launcher cards')
  await shot('launchers', page.locator('.tools-launcher').first().locator('xpath=ancestor::section[1]'))

  // Light theme once.
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await sleep(500)
  await page.locator('nav .nav-item', { hasText: 'Tools' }).first().click()
  await tab('Space viewer')
  await page.getByRole('button', { name: 'Scan', exact: true }).click()
  await page.locator('.tools-tile').first().waitFor({ timeout: 60000 })
  await shot('space-light', page.locator('main.content'))
  await page.locator('nav .nav-item', { hasText: 'Settings' }).first().click()
  await page.getByRole('button', { name: 'Dark', exact: true }).click()

  check(pageErrors.length === 0, `no uncaught page errors (${pageErrors.join('; ')})`)
} catch (e) {
  console.error('--- app log (tail) ---\n' + log.slice(-3000))
  throw e
} finally {
  if (browser) await browser.close().catch((e) => console.error('disconnect failed:', e.message))
  await stop()
  await sleep(3000)
  for (const dir of [dataDir, fx]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
    } catch (e) {
      console.error(`could not remove the throwaway folder ${dir}: ${e.message}`)
    }
  }
}
