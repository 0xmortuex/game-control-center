// Drives the Network page's "ISP report" tab in a safe-mode run of the BUILT app (out/) and takes
// docs/screenshots/isp-*.png.
//
//  - GCC_SAFE_MODE=1 and a throwaway data folder: nothing on the system changes and the real
//    %APPDATA% data is untouched.
//  - NO real traceroute runs: GCC_NETQ_FIXTURE carries canned tracert and pathping output (and a
//    delay on the fake pathping so Cancel can be tried). Every live probe goes to loopback fakes
//    started here. No external host is contacted.
//  - The evidence file is seeded with synthetic days so the chart has something to show; the live
//    monitor then adds real minutes on top of it.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app. Closes what it started by its exact PID.
//
// Build first (npx electron-vite build), then run: node scripts/isp-probe.mjs [--out <dir>] [--port 9356]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import http from 'node:http'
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
const port = Number(argValue('--port') ?? 9356)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-isp-probe-'))
const reportDir = path.join(dataDir, 'reports')
fs.mkdirSync(reportDir)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failures = 0
const check = (cond, text) => {
  console.log(`${cond ? 'ok' : 'FAIL'}: ${text}`)
  if (!cond) failures++
}

// ---- loopback fakes -----------------------------------------------------------------
const tcpServer = net.createServer((s) => s.destroy())
await new Promise((r) => tcpServer.listen(0, '127.0.0.1', r))
const tcpPort = tcpServer.address().port
const httpServer = http.createServer((_req, res) => {
  res.statusCode = 204
  res.end()
})
await new Promise((r) => httpServer.listen(0, '127.0.0.1', r))
const httpPort = httpServer.address().port

// ---- data -----------------------------------------------------------------------------
const demo = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
demo.settings.pingTargets = [{ id: 'loopback', label: 'Loopback', host: '127.0.0.1' }]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(demo, null, 2))
fs.writeFileSync(
  path.join(dataDir, 'netq.json'),
  JSON.stringify({
    version: 1,
    targets: [{ id: 'cloudflare', label: 'Cloudflare', host: '127.0.0.1', method: 'tcp', port: tcpPort }],
    gameServers: {},
    settings: { monitorWhileGame: false }
  })
)
// Seed: six days back, a few problem minutes each (synthetic; only for the chart).
const DAY = 24 * 60 * 60 * 1000
const todayStart = Math.floor(Date.now() / DAY) * DAY
const seedWindows = []
const seedCoverage = {}
for (let back = 6; back >= 1; back--) {
  const dayStart = todayStart - back * DAY
  const problems = [3, 0, 7, 12, 2, 5][6 - back]
  for (let n = 0; n < problems; n++) {
    seedWindows.push({
      at: dayStart + (20 * 60 + n) * 60_000,
      target: 'Cloudflare',
      host: '1.1.1.1',
      port: 443,
      method: 'tcp',
      game: null,
      n: 60,
      received: 52,
      lossPercent: 13.3,
      p95: 31.4,
      jitter: 6.2,
      avg: 24.1,
      verdict: 'losing'
    })
  }
  seedCoverage[new Date(dayStart).toISOString().slice(0, 10)] = { windows: 300, problems }
}
fs.writeFileSync(path.join(dataDir, 'isp-evidence.json'), JSON.stringify({ version: 1, retentionDays: 14, windows: seedWindows, coverage: seedCoverage }))
const seededProblems = seedWindows.length

const tracert = [
  'Tracing route to one.one.one.one [1.1.1.1]',
  'over a maximum of 20 hops:',
  '',
  '  1    <1 ms    <1 ms    <1 ms  192.168.1.1',
  '  2     8 ms     7 ms     9 ms  100.64.0.1',
  '  3     *        *        *     Request timed out.',
  '  4    12 ms    11 ms    13 ms  203.0.113.9',
  '  5    14 ms    13 ms    14 ms  1.1.1.1',
  '',
  'Trace complete.'
]
const row = (hop, rtt, lost, node, addr) => {
  const pct = lost
  return `${String(hop).padStart(3)}  ${rtt === null ? ' ---' : `${String(rtt).padStart(4)}ms`}   ${String(lost).padStart(3)}/ 100 =${String(pct).padStart(3)}%   ${String(node).padStart(3)}/ 100 =${String(node).padStart(3)}%  ${addr}`
}
const pathping = [
  'Tracing route to one.one.one.one [1.1.1.1]',
  'over a maximum of 15 hops:',
  '  0  PC [192.168.1.50]',
  '  1  192.168.1.1',
  '  2  100.64.0.1',
  '  3  203.0.113.9',
  '  4  1.1.1.1',
  '',
  'Computing statistics for 100 seconds...',
  '            Source to Here   This Node/Link',
  'Hop  RTT    Lost/Sent = Pct  Lost/Sent = Pct  Address',
  '  0                                           PC [192.168.1.50]',
  row(1, 1, 0, 0, '192.168.1.1'),
  row(2, 9, 0, 0, '100.64.0.1'),
  row(3, 13, 9, 9, '203.0.113.9'),
  row(4, 15, 9, 0, '1.1.1.1'),
  '',
  'Trace complete.'
]
const fixture = path.join(dataDir, 'netq-fixture.json')
fs.writeFileSync(
  fixture,
  JSON.stringify({
    presetServers: { cloudflare: ['127.0.0.1:9'], google: ['127.0.0.1:9'], quad9: ['127.0.0.1:9'] },
    systemDns: ['127.0.0.1:9'],
    gateway: '127.0.0.1',
    internet: { host: '127.0.0.1', port: tcpPort },
    httpsUrl: `http://127.0.0.1:${httpPort}/generate_204`,
    dnsNames: ['one.test'],
    route: { tracert, pathping, pathpingDelayMs: 5000 }
  })
)

// ---- start the app ----------------------------------------------------------------------
const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_NETQ_FIXTURE: fixture, GCC_DOCTOR_DIR: reportDir }
delete env.ELECTRON_RENDERER_URL
const electronExe = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const child = spawn(electronExe, [root, `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
const pid = child.pid
console.log('started app, PID', pid, 'data folder', dataDir)
let log = ''
child.stdout.on('data', (d) => (log += d))
child.stderr.on('data', (d) => (log += d))

function stop() {
  if (pid === undefined) return
  const r = stopLikeTaskkill(pid, { port, dataDir, root })
  console.log('stopped PID', pid, (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] ?? '')
}

let browser = null
try {
  for (let i = 0; i < 60 && browser === null; i++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    } catch {
      await sleep(500)
    }
  }
  if (browser === null) throw new Error('could not attach to the app over CDP\n' + log.slice(-2000))
  let win = null
  for (let i = 0; i < 60 && win === null; i++) {
    win = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('index.html')) ?? null
    if (!win) await sleep(500)
  }
  if (!win) throw new Error('main window not found')
  await win.setViewportSize({ width: 1280, height: 1000 })
  await win.waitForSelector('.nav-item', { timeout: 20000 })
  const pageErrors = []
  win.on('pageerror', (e) => pageErrors.push(String(e)))
  win.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(m.text())
  })
  const shot = async (name) => {
    await sleep(300)
    await win.screenshot({ path: path.join(outDir, `${name}.png`), fullPage: false })
    console.log('saved', name)
  }
  const readEvidence = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'isp-evidence.json'), 'utf8'))

  // The Quality tab starts the monitor; the ISP tab itself measures nothing.
  await win.locator('nav .nav-item', { hasText: 'Network' }).first().click()
  await sleep(600)
  await win.locator('.segmented button', { hasText: 'Quality monitor' }).first().click()
  await win.waitForSelector('.netq-verdict', { timeout: 10000 })
  // Stay on this tab (it is what measures) until the monitor has closed a full minute and written it.
  const todayKey = new Date().toISOString().slice(0, 10)
  let liveMinutes = 0
  for (let i = 0; i < 75 && liveMinutes === 0; i++) {
    await sleep(2000)
    const c = readEvidence().coverage[todayKey]
    liveMinutes = c ? c.windows : 0
  }
  check(liveMinutes >= 1, `the live monitor wrote a measured minute to isp-evidence.json (${liveMinutes})`)
  await win.locator('.segmented button', { hasText: 'ISP report' }).first().click()
  await win.waitForSelector('.isp-chart', { timeout: 10000 })
  const banner = await win.locator('.notice').first().innerText()
  check(new RegExp(`${seededProblems} problem minutes seen`).test(banner), `the summary counts the seeded problem minutes (${banner.replace(/\s+/g, ' ').slice(0, 90)})`)
  const bars = await win.locator('.isp-bar-col').count()
  check(bars === 7, `the chart has one bar per day with data (6 seeded days and today) (${bars})`)
  await shot('isp-overview')

  // Quick route check (fixture): fine, with the silent hop explained.
  await win.getByRole('button', { name: 'Run a quick route check' }).click()
  await win.waitForSelector('table[aria-label="tracert hops"]', { timeout: 20000 })
  const quick = await win.locator('section.card[aria-label="Quick route check"]').innerText()
  check(/Your line looks fine on this route/.test(quick), 'the quick check on a clean route says the line looks fine')
  check(/no answer/.test(quick) && /192\.168\.1\.1/.test(quick), 'the silent hop shows as "no answer" and hop 1 is the router address')
  check(/Your home network/.test(quick) && /provider/.test(quick) && /The wider internet/.test(quick), 'hops are placed as home network, provider and the far end by address range')

  // Cancel the long test.
  await win.getByRole('button', { name: 'Run the longer test' }).click()
  await sleep(1200)
  check(await win.getByRole('button', { name: 'Cancel' }).isVisible(), 'a Cancel button is visible while the long test runs')
  await win.getByRole('button', { name: 'Cancel' }).click()
  await win.waitForSelector('text=The route check was stopped', { timeout: 10000 })
  check(true, 'cancelling stops the long test with a plain message')
  await sleep(500)
  check(!(await win.getByRole('button', { name: 'Cancel' }).isVisible().catch(() => false)), 'Cancel disappears once it stopped')

  // Run the long test to the end: persistent loss from hop 3.
  await win.getByRole('button', { name: 'Run the longer test' }).click()
  await win.waitForSelector('table[aria-label="pathping hops"]', { timeout: 30000 })
  const long = await win.locator('section.card[aria-label="Long route test"]').innerText()
  check(/Problem starts at hop 3/.test(long), `the long test finds where persistent loss starts (${(/Problem starts at hop \d+[^.]*\./.exec(long) ?? [''])[0]})`)
  check(/limiting these probes|rate|drop/i.test(long) || /Routers in the middle/.test(long), 'the caveat about mid-route probes is shown')
  await win.locator('section.card[aria-label="Long route test"]').scrollIntoViewIfNeeded()
  await shot('isp-route')

  // Report.
  await win.locator('#isp-name').fill('Test Person')
  await win.locator('#isp-account').fill('AC-123456')
  await win.locator('#isp-notes').fill('It drops every evening around 8.')
  await win.getByRole('button', { name: 'Make a report for my ISP' }).click()
  await win.waitForSelector('text=Report saved', { timeout: 60000 })
  await win.locator('section.card[aria-label="Make a report for my ISP"]').evaluate((el) => el.scrollIntoView({ block: 'start' }))
  await shot('isp-report')
  const files = fs.readdirSync(reportDir).filter((f) => f.startsWith('internet-problem-report'))
  check(files.length === 1 && files[0].endsWith('.md'), `one Markdown report was written (${files.join(', ')})`)
  const text = fs.readFileSync(path.join(reportDir, files[0]), 'utf8')
  check(/Name: Test Person/.test(text) && /AC-123456/.test(text), 'the typed name and account number are in the report')
  check(/Problem starts at hop 3/.test(text) && /Route check/.test(text), 'the report contains the long test result')
  check(/Checks inside the home network/.test(text) && /Router \(default gateway\)/.test(text), 'the report contains the local-network checks')
  check(/How this was measured/.test(text) && /not a certified measurement/.test(text), 'the report has the methodology and disclaimer')
  const user = os.userInfo().username
  check(!text.toLowerCase().includes(user.toLowerCase()) || user.length < 3, 'the Windows user name is not in the report')
  check(!text.includes(os.hostname()), 'the computer name is not in the report')
  check(!/Roblox/.test(text), 'no game name is in the report (include-games is off)')
  check(!/[A-Za-z]:\\/.test(text), 'no file path is in the report')
  check(!text.includes('192.168.1.50'), "this PC's own LAN address is not in the report")

  // Retention and Clear.
  await win.locator('.isp-retention .segmented button', { hasText: '7 days' }).click()
  await sleep(500)
  check(readEvidence().retentionDays === 7, 'choosing 7 days is saved in isp-evidence.json')
  await win.getByRole('button', { name: 'Clear', exact: true }).click()
  await win.getByRole('button', { name: /^Delete \d+ problem/ }).click()
  await sleep(700)
  const cleared = readEvidence()
  check(cleared.windows.length === 0 && Object.keys(cleared.coverage).length === 0 && cleared.retentionDays === 7, 'Clear empties the log and keeps the retention choice')
  await shot('isp-cleared')

  check(pageErrors.length === 0, `no console errors in the page${pageErrors.length ? ': ' + pageErrors.slice(0, 3).join(' | ') : ''}`)
} catch (err) {
  failures++
  console.error('probe failed:', err)
  console.error(log.slice(-3000))
} finally {
  if (browser) await browser.close().catch(() => undefined)
  stop()
  tcpServer.close()
  httpServer.close()
  await sleep(1500)
  fs.rmSync(dataDir, { recursive: true, force: true })
  console.log(failures === 0 ? 'ALL OK' : `${failures} problem(s)`)
  process.exitCode = failures === 0 ? 0 : 1
}
