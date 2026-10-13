// Drives the Tools page in a real window and takes docs/screenshots/tools-*.png.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1, a throwaway
//    data folder and GCC_TOOLS_FIXTURE: the cleaner and the space viewer then work ONLY inside a
//    fixture tree written in a throwaway temp folder (and delete there directly). This PC's real
//    Temp, caches and drives are never scanned. Memory (process names and sizes) and the launcher
//    detection (registry, fixed paths, Start menu) are read-only and do read this PC.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app and does not touch dist\ (the installed copy).
//  - Closes what it started: its own PID and that process's children, each verified live (its command
//    line must name this worktree or this run's debugging port) and stopped by PID, never by name.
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
  // Only this PID and the processes it started, each one re-read live and stopped by its own PID only when
  // its command line names this worktree folder or this run's unique debugging port. No tree kill, no names.
  const ps = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  )
  if (ps.status !== 0) {
    console.error('could not list processes; nothing was stopped. Close PID', pid, 'by hand.', ps.stderr)
    return
  }
  const parsed = JSON.parse(ps.stdout)
  const table = Array.isArray(parsed) ? parsed : [parsed]
  const tree = []
  const queue = [pid]
  while (queue.length > 0) {
    const cur = queue.shift()
    const me = table.find((p) => p.ProcessId === cur)
    if (me) tree.push(me)
    for (const p of table) if (p.ParentProcessId === cur && p.ProcessId !== cur) queue.push(p.ProcessId)
  }
  const rootKey = root.toLowerCase()
  const portKey = `--remote-debugging-port=${port}`
  for (const p of tree.reverse()) {
    const cmd = (p.CommandLine ?? '').toLowerCase()
    if (!cmd.includes(rootKey) && !cmd.includes(portKey)) {
      console.log('left PID', p.ProcessId, 'alone: its command line does not name this run (it ends with its parent)')
      continue
    }
    const r = spawnSync('taskkill.exe', ['/PID', String(p.ProcessId), '/F'], { encoding: 'utf8' })
    console.log('stopped PID', p.ProcessId, (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] ?? '')
  }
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
  check(/Delete for good/.test(dialogText) && /Move to the Recycle Bin/.test(dialogText), 'the confirmation offers delete for good and the Recycle Bin')
  check(await dialog.getByRole('radio', { name: /Delete for good/ }).isChecked(), 'delete for good is preselected for temp files and crash dumps')
  check(/will be deleted for good/.test(dialogText), 'the confirmation says plainly what will happen')
  await dialog.getByRole('button', { name: /^Delete 14 files for good$/ }).click()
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

  // ---- a big clean-up: progress, leaving and coming back, cancel ---------------
  // Tens of thousands of tiny files in the fixture's Temp folder, written fresh (so they land in "last 7 days").
  const BULK_FOLDERS = 50
  const BULK_PER = 1000
  const bulkDir = (d) => path.join(fx, 'Local', 'Temp', `bulk-${String(d).padStart(2, '0')}`)
  for (let d = 0; d < BULK_FOLDERS; d++) {
    fs.mkdirSync(bulkDir(d), { recursive: true })
    for (let i = 0; i < BULK_PER; i++) fs.writeFileSync(path.join(bulkDir(d), `f${i}.tmp`), 'x'.repeat(64))
  }
  const bulkLeft = () => {
    let n = 0
    for (let d = 0; d < BULK_FOLDERS; d++) n += fs.readdirSync(bulkDir(d)).length
    return n
  }
  const bulkTotal = BULK_FOLDERS * BULK_PER
  console.log('bulk fixture written:', bulkTotal, 'files')
  await page.getByRole('button', { name: 'Scan again' }).click()
  await sleep(300)
  await page.locator('.tools-cat').first().waitFor({ timeout: 120000 })
  await page.getByText('Scanning').waitFor({ state: 'detached', timeout: 120000 }).catch(() => undefined)
  const recentRow = page.locator('.tools-cat', { hasText: 'Temp files from the last 7 days' })
  await recentRow.locator('input[type=checkbox]').check()
  await page.locator('.tools-cat', { hasText: 'Temp files older than 7 days' }).locator('input[type=checkbox]').uncheck()
  await page.getByRole('button', { name: /Clean ticked/ }).click()
  const bigDialog = page.getByRole('dialog')
  await bigDialog.waitFor({ timeout: 10000 })
  const bigText = await bigDialog.innerText()
  const confirmedTotal = bulkTotal + 2 // plus today.tmp and yesterday.tmp
  check(bigText.includes(`${confirmedTotal.toLocaleString('en-US')} files`), `the confirmation states the exact count (${confirmedTotal} files)`)
  await shot('clean-progress-confirm', bigDialog)
  await bigDialog.getByRole('button', { name: /^Delete .* for good$/ }).click()
  await page.getByTestId('clean-progress').waitFor({ timeout: 10000 })
  check(await page.getByRole('button', { name: /Clean ticked/ }).isDisabled(), 'Clean ticked is disabled while the clean-up runs')
  check(await page.getByRole('button', { name: 'Scan again' }).isDisabled(), 'Scan again is disabled while the clean-up runs')
  check(/A clean-up is running/.test(await page.locator('main.content').innerText()), 'the page says why they are disabled')
  // let it get going, then leave the tab and come back: the running state must still be there
  for (let i = 0; i < 100 && !/[1-9][\d,]* of/.test(await page.getByTestId('clean-progress').innerText()); i++) await sleep(50)
  await page.locator('main.content').evaluate((el) => el.scrollTo(0, 0))
  await shot('clean-progress')
  await tab('Memory')
  await tab('Disk cleaner')
  await page.getByTestId('clean-progress').waitFor({ timeout: 5000 })
  check(true, 'coming back mid-run shows the running state, not the ready list')
  const during = await page.getByTestId('clean-progress').innerText()
  console.log('progress card:', during.replace(/\s+/g, ' '))
  check(during.includes(`of ${confirmedTotal.toLocaleString('en-US')} files`) && /Working in/.test(during), 'the card shows done / total and the folder being worked on')
  await page.getByRole('button', { name: 'Cancel', exact: true }).first().click()
  await page.getByText('Clean-up stopped').waitFor({ timeout: 60000 })
  await shot('clean-progress-stopped')
  const stoppedText = await page.getByRole('dialog').innerText()
  console.log('stopped dialog:', stoppedText.replace(/\s+/g, ' '))
  const m = /Removed ([\d,]+) files? .*Stopped early; ([\d,]+) files? left/s.exec(stoppedText)
  check(m !== null, 'the result says how many were removed and how many were left')
  const removedN = Number(m[1].replace(/,/g, ''))
  const leftN = Number(m[2].replace(/,/g, ''))
  check(removedN + leftN === confirmedTotal, `removed + left == the confirmed total (${removedN} + ${leftN})`)
  const onDisk = bulkLeft() + (exists('Local/Temp/today.tmp') ? 1 : 0) + (exists('Local/Temp/yesterday.tmp') ? 1 : 0)
  check(onDisk === leftN, `the files left on disk (${onDisk}) are exactly the files the result says were left`)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.locator('.tools-cat').first().waitFor({ timeout: 120000 })
  await sleep(500)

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
