// Drives the Network page's quality tooling in a safe-mode run of the BUILT app (out/) and takes
// docs/screenshots/netq-*.png.
//
//  - GCC_SAFE_MODE=1 and a throwaway data folder: no DNS, gamma, boost or helper change reaches the
//    system and the real %APPDATA% data is untouched.
//  - Every probe goes to LOOPBACK fakes started here: a TCP "game server", three fake DNS servers
//    with set delays (so the ranking is known), a fake gateway/internet/HTTP endpoint. The fixture
//    (GCC_NETQ_FIXTURE, honoured only in safe mode) points the DNS benchmark and the doctor at them.
//    The throwaway data.json also points the old live-ping targets at 127.0.0.1, so nothing leaves
//    this PC.
//  - Attaches over the DevTools protocol and clicks inside the page only. No OS-level input.
//  - Does NOT build the app. Closes what it started by its exact PID.
//
// Build first (electron-vite build), then run: node scripts/netq-probe.mjs [--out <dir>] [--port 9355]
/* global window */
import { spawn } from 'node:child_process'
import dgram from 'node:dgram'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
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
const port = Number(argValue('--port') ?? 9355)
fs.mkdirSync(outDir, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-netq-probe-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failures = 0
const check = (cond, text) => {
  console.log(`${cond ? 'ok' : 'FAIL'}: ${text}`)
  if (!cond) failures++
}

// ---- loopback fakes -----------------------------------------------------------------
const tcpConnections = []
const tcpServer = net.createServer((s) => {
  tcpConnections.push(Date.now())
  s.destroy()
})
await new Promise((r) => tcpServer.listen(0, '127.0.0.1', r))
const tcpPort = tcpServer.address().port

const httpServer = http.createServer((_req, res) => {
  res.statusCode = 204
  res.end()
})
await new Promise((r) => httpServer.listen(0, '127.0.0.1', r))
const httpPort = httpServer.address().port

/** A fake DNS server that answers every A query after `delayMs`. */
async function fakeDns(delayMs) {
  const sock = dgram.createSocket('udp4')
  sock.on('message', (msg, rinfo) => {
    let i = 12
    while (msg[i] !== 0) i += msg[i] + 1
    const question = msg.subarray(12, i + 5)
    const header = Buffer.from(msg.subarray(0, 12))
    header[2] = 0x81
    header[3] = 0x80
    header.writeUInt16BE(1, 6)
    const answer = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 10, 1, 2, 3])
    setTimeout(() => sock.send(Buffer.concat([header, question, answer]), rinfo.port, rinfo.address), delayMs)
  })
  await new Promise((r) => sock.bind(0, '127.0.0.1', r))
  return { sock, address: `127.0.0.1:${sock.address().port}` }
}
const dnsCloudflare = await fakeDns(5)
const dnsGoogle = await fakeDns(25)
const dnsQuad9 = await fakeDns(60)
const dnsIsp = await fakeDns(40)
const dnsSystem = await fakeDns(120)

// ---- data -----------------------------------------------------------------------------
const demo = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'demo-data.json'), 'utf8'))
demo.settings.pingTargets = [{ id: 'loopback', label: 'Loopback', host: '127.0.0.1' }]
fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(demo, null, 2))
fs.writeFileSync(
  path.join(dataDir, 'netq.json'),
  JSON.stringify({
    version: 1,
    targets: [
      { id: 'cloudflare', label: 'Cloudflare', host: '127.0.0.1', method: 'tcp', port: tcpPort },
      { id: 'loopback-ping', label: 'Loopback ping', host: '127.0.0.1', method: 'icmp', port: null }
    ],
    gameServers: {},
    settings: { monitorWhileGame: false }
  })
)
const fixture = path.join(dataDir, 'netq-fixture.json')
fs.writeFileSync(
  fixture,
  JSON.stringify({
    presetServers: { cloudflare: [dnsCloudflare.address], google: [dnsGoogle.address], quad9: [dnsQuad9.address] },
    ispServers: [dnsIsp.address],
    systemDns: [dnsSystem.address],
    gateway: '127.0.0.1',
    internet: { host: '127.0.0.1', port: tcpPort },
    httpsUrl: `http://127.0.0.1:${httpPort}/generate_204`,
    dnsNames: ['one.test', 'two.test', 'three.test']
  })
)

// ---- start the app ----------------------------------------------------------------------
const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_NETQ_FIXTURE: fixture }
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
  await win.setViewportSize({ width: 1280, height: 900 })
  await win.waitForSelector('.nav-item', { timeout: 20000 })
  const nav = async (label, wait = 700) => {
    await win.locator('nav .nav-item', { hasText: label }).first().click()
    await sleep(wait)
  }
  const tab = async (label, wait = 500) => {
    await win.locator('.segmented button', { hasText: label }).first().click()
    await sleep(wait)
  }
  const shot = async (name) => {
    await sleep(300)
    await win.screenshot({ path: path.join(outDir, `${name}.png`) })
    console.log('saved', name)
  }
  const pageErrors = []
  win.on('pageerror', (e) => pageErrors.push(String(e)))
  win.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(m.text())
  })

  // Nothing is measured before the page asks.
  await sleep(3000)
  check(tcpConnections.length === 0, `no TCP probe before the Network page opens (${tcpConnections.length} connections)`)

  // 1. Network page, quality tab.
  await nav('Network')
  await shot('netq-ping')
  await tab('Quality monitor')
  await win.waitForSelector('.netq-verdict', { timeout: 10000 })
  await sleep(13000)
  await shot('netq-quality')
  const cardText = await win.locator('section.card[aria-label="Cloudflare"]').innerText()
  check(/Good for games/.test(cardText), 'the loopback TCP target gets the "Good for games" verdict after enough samples')
  check(/95th percentile/.test(cardText) && /Min \/ avg \/ max/.test(cardText), 'the card shows min/avg/max, p95, jitter and loss')
  check(/0\.0%/.test(cardText), 'loss reads 0.0% on loopback')
  check(tcpConnections.length >= 10, `the TCP target was probed about once per second (${tcpConnections.length} connections)`)

  // 2. A game's server, typed by the user.
  await win.locator('#nq-game').selectOption({ label: 'Roblox' })
  await sleep(300)
  await win.getByRole('button', { name: 'Add a server' }).click()
  await win.getByLabel('Server 1 address').fill('127.0.0.1')
  await win.getByLabel('Server 1 port').fill(String(tcpPort))
  await win.getByRole('button', { name: 'Save', exact: true }).click()
  await win.waitForSelector(`section.card[aria-label="Roblox: 127.0.0.1:${tcpPort}"]`, { timeout: 10000 })
  await sleep(4000)
  await shot('netq-quality-game')
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'netq.json'), 'utf8'))
  check(saved.gameServers.roblox?.[0]?.host === '127.0.0.1', 'the game server is saved in netq.json, not in data.json')
  const data = JSON.parse(fs.readFileSync(path.join(dataDir, 'data.json'), 'utf8'))
  check(!JSON.stringify(data).includes('gameServers'), 'data.json was not touched by the feature')

  // Adding a target with a duplicate name keeps unique ids.
  await win.locator('#nq-label').fill('Cloudflare')
  await win.locator('#nq-host').fill('localhost')
  await win.locator('#nq-method').selectOption('icmp')
  await win.getByRole('button', { name: 'Add', exact: true }).click()
  await sleep(1200)
  const ids = JSON.parse(fs.readFileSync(path.join(dataDir, 'netq.json'), 'utf8')).targets.map((t) => t.id)
  check(new Set(ids).size === ids.length && ids.includes('cloudflare-2'), `a second target named "Cloudflare" gets its own id (${ids.join(', ')})`)

  // 3. Leaving the page stops the probing.
  await nav('Settings')
  await sleep(1500)
  const before = tcpConnections.length
  await sleep(5000)
  check(tcpConnections.length === before, `no TCP probe after leaving the Network page (${before} -> ${tcpConnections.length})`)
  await win.getByRole('switch', { name: 'Monitor while a game runs' }).scrollIntoViewIfNeeded()
  await shot('netq-settings')
  // "Monitor while a game runs": it measures only while one of the configured games is running. This
  // PC may or may not be running one right now, so both outcomes are checked against the real status.
  const runningNow = await win.evaluate(async () => (await window.gcc.invoke('status:get')).runningGames.map((g) => g.name))
  console.log('games running on this PC right now:', runningNow.join(', ') || 'none')
  await win.getByRole('switch', { name: 'Monitor while a game runs' }).click()
  await sleep(800)
  const s2 = JSON.parse(fs.readFileSync(path.join(dataDir, 'netq.json'), 'utf8'))
  check(s2.settings.monitorWhileGame === true, 'the Settings switch is saved in netq.json')
  const t0 = tcpConnections.length
  await sleep(6500)
  const grew = tcpConnections.length - t0
  if (runningNow.length === 0) {
    check(grew === 0, `with no game running, the setting measures nothing (${grew} probes in 6.5 s)`)
  } else {
    // two TCP targets (the list entry and this game's typed server), one sample each every 2 s
    check(grew >= 4 && grew <= 10, `with ${runningNow.join(', ')} running, the background monitor probes every 2 s (${grew} probes in 6.5 s)`)
  }
  await win.getByRole('switch', { name: 'Monitor while a game runs' }).click()
  await sleep(1500)
  const t1 = tcpConnections.length
  await sleep(4500)
  check(tcpConnections.length === t1, `turning the setting off stops the background monitor (${t1} -> ${tcpConnections.length})`)

  // 4. DNS benchmark.
  await nav('Network')
  await tab('DNS')
  await win.getByRole('button', { name: 'Run the benchmark' }).click()
  await win.waitForSelector('table[aria-label="DNS benchmark results"]', { timeout: 60000 })
  await sleep(500)
  const rows = await win.locator('table[aria-label="DNS benchmark results"] tbody tr').allInnerTexts()
  console.log(rows.map((r) => r.replace(/\s+/g, ' ')).join('\n'))
  const order = rows.map((r) => r.split(/\s+/).slice(1, 2).join(' '))
  check(rows.length === 5, `five rows: three presets, the ISP servers and the current DNS (${rows.length})`)
  check(/Cloudflare/.test(rows[0] ?? '') && /Google/.test(rows[1] ?? '') && /ISP/.test(rows[2] ?? '') && /Quad9/.test(rows[3] ?? ''), `ranked by the fake delays 5 < 25 < 40 < 60 ms (${order.join(' | ')})`)
  check(/Your current DNS/.test(rows[4] ?? ''), 'the current DNS (120 ms fake) ranks last')
  await shot('netq-dns')
  const useButtons = win.getByRole('button', { name: 'Use this preset' })
  const n = await useButtons.count()
  let allDisabled = n > 0
  for (let i = 0; i < n; i++) if (!(await useButtons.nth(i).isDisabled())) allDisabled = false
  check(allDisabled, `"Use this preset" is disabled in safe mode (${n} buttons), so nothing can change DNS here`)

  // 5. Doctor.
  await tab('Doctor')
  await win.getByRole('button', { name: 'Check my connection' }).click()
  await win.waitForSelector('table[aria-label="Checks"]', { timeout: 60000 })
  await sleep(500)
  await shot('netq-doctor')
  const advice = await win.locator('section.card[aria-label^="Advice"]').innerText()
  check(/Your DNS is slow: try Cloudflare/.test(advice), 'the doctor says: your DNS is slow, try Cloudflare (from the benchmark)')
  check(/Nothing was changed/.test(advice), 'the advice says nothing was changed')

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
  for (const d of [dnsCloudflare, dnsGoogle, dnsQuad9, dnsIsp, dnsSystem]) d.sock.close()
  await sleep(1500)
  fs.rmSync(dataDir, { recursive: true, force: true })
  console.log(failures === 0 ? 'ALL OK' : `${failures} problem(s)`)
  process.exitCode = failures === 0 ? 0 : 1
}
