// Takes the Zapret-in-the-app screenshots in docs/screenshots/bypass-*.png and checks the flow.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1 and a
//    throwaway data folder: no gamma, boost, helper, DNS or hotkey change reaches the system,
//    and the real %APPDATA% data is not touched.
//  - The Zapret source folder is a FIXTURE written into the throwaway folder (fake files; no
//    real winws.exe is read or started). C:\zapret-v72.10 is not touched.
//  - "Other starters" and the sign-in task status come from GCC_ZAPRET_FIXTURE (honoured only
//    in safe mode): the owner's task shape and roblox.bat guard, never this PC's real tasks.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app. Closes what it started by its exact PID (and its own children).
//
// Run: node scripts/bypass-screenshots.mjs [--out <dir>] [--port 9344]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { stopLikeTaskkill } from './lib/probe-stop.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const argValue = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const outDir = argValue('--out') ?? path.join(root, 'docs', 'screenshots')
const port = Number(argValue('--port') ?? 9344)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-bypass-shots-'))
fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))

// A fake Zapret folder: names and layout of the real one, made-up contents.
const sourceDir = path.join(dataDir, 'fixture', 'zapret-v72.10')
const bin = path.join(sourceDir, 'binaries', 'windows-x86_64')
fs.mkdirSync(bin, { recursive: true })
const fakeFiles = {
  'winws.exe': 'MZ fixture winws imports cygwin1.dll WinDivert.dll '.padEnd(2048, '.'),
  'WinDivert.dll': 'MZ fixture windivert loads WinDivert64.sys '.padEnd(1024, '.'),
  'WinDivert64.sys': 'fixture driver'.padEnd(1536, '.'),
  'cygwin1.dll': 'fixture cygwin runtime'.padEnd(4096, '.'),
  'list.txt': [
    'roblox.com',
    'rbxcdn.com',
    'discord.com',
    'gateway.discord.gg',
    'discordapp.com',
    'discordapp.net',
    'discord.gg',
    'discord.media',
    'cdn.discordapp.com',
    'media.discordapp.net',
    ''
  ].join('\n'),
  'ip2net.exe': 'tool',
  'mdig.exe': 'tool',
  'killall.exe': 'tool'
}
for (const [name, text] of Object.entries(fakeFiles)) fs.writeFileSync(path.join(bin, name), text)

// What this "PC" has: the owner's task shape (Zapret-Roblox.task-backup.xml) plus the duplicate guard bat.
const ownerTask = (uri, command, args) => `<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>DPI bypass for Roblox</Description><URI>${uri}</URI></RegistrationInfo>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
  <Triggers><LogonTrigger /></Triggers>
  <Actions Context="Author"><Exec><Command>${command}</Command>${args ? `<Arguments>${args}</Arguments>` : ''}<WorkingDirectory>C:\\zapret-v72.10</WorkingDirectory></Exec></Actions>
</Task>`
const robloxBat = [
  '@echo off',
  'rem Already running (started at sign-in or from the Start menu): do nothing,',
  'tasklist /FI "IMAGENAME eq winws.exe" 2>nul | find /I "winws.exe" >nul && exit /b 0',
  'cd /d "C:\\zapret-v72.10\\binaries\\windows-x86_64"',
  'start "" /min winws.exe --wf-tcp=443 --filter-tcp=443 --hostlist="%CD%\\list.txt"'
].join('\r\n')
const zapretFixture = {
  tasksXml: `<Tasks>${ownerTask('\\Zapret-Roblox', 'C:\\zapret-v72.10\\roblox.bat', '')}${ownerTask('\\Zapret Roblox Bypass', 'cmd.exe', '/c &quot;C:\\zapret-v72.10\\roblox.bat&quot;')}</Tasks>`,
  startupItems: [{ file: 'roblox-bypass.bat', dir: 'C:\\Users\\player\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup', content: robloxBat }],
  runKeys: [],
  winwsProcesses: [
    {
      pid: 7424,
      parentPid: 6012,
      parentName: 'cmd.exe',
      parentCommandLine: 'cmd.exe /c "C:\\zapret-v72.10\\roblox.bat"',
      commandLine: 'winws.exe --wf-tcp=443 --filter-tcp=443 --hostlist="C:\\zapret-v72.10\\binaries\\windows-x86_64\\list.txt"',
      path: 'C:\\zapret-v72.10\\binaries\\windows-x86_64\\winws.exe'
    }
  ],
  files: {},
  autostartXml: null,
  goodbyeDpiPids: []
}
const zapretFixtureFile = path.join(dataDir, 'fixture', 'zapret-fixture.json')
fs.writeFileSync(zapretFixtureFile, JSON.stringify(zapretFixture, null, 2))

const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_ZAPRET_FIXTURE: zapretFixtureFile }
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
const pid = child.pid
console.log('started dev app, PID', pid, 'data folder', dataDir)
let log = ''
child.stdout.on('data', (d) => (log += d))
child.stderr.on('data', (d) => (log += d))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function stop() {
  if (pid === undefined) return
  // /T = this PID and the processes it started; nothing is selected by name.
  const r = stopLikeTaskkill(pid, { port, dataDir, root })
  console.log('stopped PID', pid, (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] ?? '')
}

const expectText = async (page, text, what) => {
  try {
    await page.getByText(text).first().waitFor({ timeout: 10000 })
  } catch {
    throw new Error(`expected to see ${what}: "${text}"`)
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
  await page.setViewportSize({ width: 1280, height: 2300 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })

  const extra = page.locator('section[aria-label="Zapret in the app"]')
  const shot = async (name) => {
    await sleep(500)
    const file = path.join(outDir, `bypass-${name}.png`)
    await extra.screenshot({ path: file })
    console.log('saved', path.relative(root, file))
  }
  const section = async (label) => {
    await extra.getByRole('button', { name: label, exact: true }).click()
    await sleep(500)
  }

  await page.locator('nav .nav-item', { hasText: 'Bypass' }).first().click()
  await extra.waitFor({ timeout: 15000 })
  await extra.scrollIntoViewIfNeeded()

  // 1. Import: check the folder, see the hashes, confirm, copy.
  await extra.locator('#zf-source').fill(sourceDir)
  await extra.getByRole('button', { name: 'Check folder' }).click()
  await extra.getByRole('table', { name: 'Files to import' }).waitFor({ timeout: 15000 })
  const rows = await extra.getByRole('table', { name: 'Files to import' }).locator('tbody tr').count()
  console.log('import rows:', rows)
  if (rows !== 5) throw new Error(`expected 5 files in the import plan (winws.exe, WinDivert.dll, WinDivert64.sys, cygwin1.dll, list.txt), saw ${rows}`)
  const hashes = await extra.getByRole('table', { name: 'Files to import' }).locator('tbody td:nth-child(3)').allInnerTexts()
  if (!hashes.every((h) => /^[0-9a-f]{64}$/.test(h.trim()))) throw new Error('every row must show a full 64-digit SHA-256')
  await shot('import-plan')

  const confirm = extra.getByRole('button', { name: /Confirm and copy/ })
  if (!(await confirm.isDisabled())) throw new Error('the copy button must stay disabled until the owner ticks the confirmation')
  await extra.getByLabel('These are the files from my Zapret folder').check()
  await confirm.click()
  await expectText(page, 'Import finished', 'the import result')
  await extra.getByRole('button', { name: 'Verify files now' }).click()
  await expectText(page, 'All files match what was imported', 'the verify result')
  await shot('imported')
  const copied = fs.readdirSync(path.join(dataDir, 'zapret', 'binaries', 'windows-x86_64')).sort()
  console.log('app copy:', copied.join(', '))
  if (copied.join(',') !== 'WinDivert.dll,WinDivert64.sys,cygwin1.dll,list.txt,winws.exe') throw new Error(`unexpected app copy: ${copied.join(', ')}`)
  if (!fs.existsSync(path.join(dataDir, 'zapret', 'NOTICE.txt'))) throw new Error('NOTICE.txt was not written')

  // 2. Hostlists: view, add, undo.
  await section('Hostlists')
  await extra.getByRole('list', { name: 'Hostlist lines' }).waitFor({ timeout: 15000 })
  await expectText(page, 'roblox.com: in the list', 'the Roblox host check')
  await extra.locator('#hl-site').fill('https://www.Example.com/some/page')
  await extra.getByRole('button', { name: 'Add', exact: true }).click()
  await expectText(page, 'Added: www.example.com', 'the add feedback')
  await shot('hostlist')
  const listText = fs.readFileSync(path.join(dataDir, 'zapret', 'binaries', 'windows-x86_64', 'list.txt'), 'utf8')
  if (!listText.endsWith('www.example.com\n')) throw new Error('the host was not written to the app copy of list.txt')
  await extra.getByRole('button', { name: /Undo last edit/ }).click()
  await expectText(page, 'Undone: Added www.example.com', 'the undo feedback')
  if (fs.readFileSync(path.join(dataDir, 'zapret', 'binaries', 'windows-x86_64', 'list.txt'), 'utf8').includes('example.com')) {
    throw new Error('undo did not restore list.txt')
  }
  // The original source list was never touched.
  if (fs.readFileSync(path.join(bin, 'list.txt'), 'utf8') !== fakeFiles['list.txt']) throw new Error('the source folder was modified')

  // 3. Start at sign-in (safe mode: the toggle is blocked, the status is shown).
  await section('Start at sign-in')
  await expectText(page, 'Safe mode: the logon task is not changed.', 'the safe-mode block')
  await shot('autostart')

  // 4. Other starters, from the fixture.
  await section('Other starters')
  await extra.getByRole('button', { name: 'Scan now' }).click()
  await extra.getByRole('table', { name: 'Other bypass starters' }).waitFor({ timeout: 15000 })
  const names = await extra.getByRole('table', { name: 'Other bypass starters' }).locator('tbody td:nth-child(2) strong').allInnerTexts()
  console.log('other starters:', names.join(' | '))
  for (const wanted of ['Zapret-Roblox', 'Zapret Roblox Bypass', 'roblox-bypass.bat', 'winws.exe (PID 7424)']) {
    if (!names.includes(wanted)) throw new Error(`"${wanted}" is missing from the other starters`)
  }
  await expectText(page, 'schtasks /delete /tn "Zapret-Roblox" /f', 'the exact delete command')
  await shot('other-starters')
} finally {
  if (browser) await browser.close().catch((e) => console.error('disconnect failed:', e.message))
  await stop()
  await sleep(1000)
  fs.rmSync(dataDir, { recursive: true, force: true })
}
