/* global document, window, MutationObserver -- used inside page.evaluate callbacks, which run in the app page */
// End-to-end walk of the whole app: every page and every tab, in Simple and in Advanced mode.
//
//  - Starts ONE safe-mode dev app at a time (electron-vite dev, GCC_SAFE_MODE=1) against a throwaway
//    data folder, the fake mic engine and the existing fixtures (tools, zapret, library, netq, doctor,
//    frames). Nothing real is changed: no registry, display, audio, helper or hotkey.
//  - Drives the page over the DevTools protocol only (page clicks and CDP key events: no OS-level input).
//  - Does NOT build the app. Ends what it started one PID at a time (scripts/lib/probe-stop.mjs re-reads
//    each PID's live path and command line first); no tree kill, nothing by name.
//
// Per view (page, and each tab of the page) it checks:
//   heading   the page renders an <h1>
//   console   no console error and no unhandled rejection or exception while the view was shown
//   toast     no red error toast appeared
//   nav       the sidebar item of the page is highlighted (aria-current)
//   find      Ctrl+K, the page name, Enter opens that page (also the pages hidden in Simple mode)
//   keys      Tab moves focus inside the app and Escape leaves nothing open
//   sizes     no sideways scroll at 980x640, 1280x720 and 1920x1080
// Plus, per run: every dialog that opens without a side effect closes on Escape and returns focus,
// and a leak check: after visiting every page twice, the number of live intervals and of window/document
// listeners does not grow from the first to the second round.
//
// Run: node scripts/e2e.mjs [--port 9395] [--only simple|advanced] [--keep-going]
// Exit code 0 only when every check passed.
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
const port = Number(argValue('--port') ?? 9395)
const only = argValue('--only')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
// The segmented groups that SWITCH A VIEW of the page (the others change a setting, and are not clicked).
const TAB_GROUPS = ['Audio sections', 'Tool', 'Network view', 'Zapret sections']
const TAB_SELECTOR = TAB_GROUPS.map((g) => `main [role="group"][aria-label="${g}"] button`).join(', ')
const SIZES = [
  { w: 980, h: 640 },
  { w: 1280, h: 720 },
  { w: 1920, h: 1080 }
]

// ---- throwaway environment ----------------------------------------------------------------------
const made = []
function mkdtemp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  made.push(d)
  return d
}

function makeEnvironment(kind) {
  const dataDir = mkdtemp(`gcc-e2e-${kind}-`)
  const fx = path.join(dataDir, 'fixture')
  fs.mkdirSync(fx, { recursive: true })
  if (kind === 'advanced') fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))
  // The fake mic engine: no audio device is opened and micboost.exe is never started.
  const fakeEngine = path.join(root, 'tests', 'fixtures', 'fake-mic-engine.mjs')
  fs.writeFileSync(
    path.join(dataDir, 'mic.json'),
    JSON.stringify({ version: 1, app: { startProcessing: false, startMinimised: false, enginePath: fakeEngine, importPath: null }, settings: { auto_level: true, target: -14, drive: 3, clarity: 7, denoise: 0.7, gain: 10, threshold: -24, ratio: 3, makeup: 6, gate: true, gate_threshold: -52, gate_range: 60, highpass: 80, release: 80, ceiling: -1, max_boost: 45, level_speed: 1200, call_safe: false, preset: 'Clear', input_name: null, output_name: null, monitor_name: null }, extra: {} })
  )
  // The tools fixture lives OUTSIDE the data folder: the app never lists its own data folder.
  const toolsFx = mkdtemp(`gcc-e2e-tools-${kind}-`)
  for (let i = 0; i < 4; i++) {
    const f = path.join(toolsFx, 'Local', 'Temp', `installer-${i}.tmp`)
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, Buffer.alloc(200 * 1024, 7))
  }
  const steamapps = path.join(fx, 'lib', 'Steam', 'steamapps')
  fs.mkdirSync(steamapps, { recursive: true })
  fs.writeFileSync(path.join(steamapps, 'libraryfolders.vdf'), '"libraryfolders"\n{\n}\n')
  fs.writeFileSync(path.join(fx, 'zapret-fixture.json'), JSON.stringify({ tasksXml: '<Tasks></Tasks>', startupItems: [], runKeys: [], winwsProcesses: [], files: {}, autostartXml: null, goodbyeDpiPids: [] }))
  // Everything the network tools would reach is pointed at a closed loopback port.
  const dead = { host: '127.0.0.1', port: 9 }
  fs.writeFileSync(
    path.join(fx, 'netq-fixture.json'),
    JSON.stringify({
      presetServers: { cloudflare: ['127.0.0.1'], google: ['127.0.0.1'], quad9: ['127.0.0.1'] },
      systemDns: ['127.0.0.1'],
      ispServers: ['127.0.0.1'],
      gateway: null,
      internet: dead,
      httpsUrl: 'http://127.0.0.1:9/'
    })
  )
  const docDir = path.join(fx, 'doctor')
  fs.mkdirSync(docDir)
  const env = {
    ...process.env,
    GCC_SAFE_MODE: '1',
    GCC_DATA_DIR: dataDir,
    GCC_TOOLS_FIXTURE: toolsFx,
    GCC_ZAPRET_FIXTURE: path.join(fx, 'zapret-fixture.json'),
    GCC_LIBRARY_FIXTURE: path.join(fx, 'lib'),
    GCC_NETQ_FIXTURE: path.join(fx, 'netq-fixture.json'),
    GCC_DOCTOR_DIR: docDir,
    GCC_FRAMES_FIXTURE: '1'
  }
  return { dataDir, env }
}

// ---- the app process ---------------------------------------------------------------------------
let running = null // { child, dataDir, browser }
let log = ''

function startApp(envInfo) {
  const child = spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env: envInfo.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  running = { child, dataDir: envInfo.dataDir, browser: null, pid: child.pid }
  console.log(`started dev app, PID ${child.pid}, data folder ${envInfo.dataDir}`)
}

async function stopApp() {
  if (running === null) return
  const r = running
  running = null
  if (r.browser) await r.browser.close().catch(() => undefined)
  const res = stopDevApp({ pid: r.pid, port, cli, dataDir: r.dataDir, root })
  if (res.notKilled.length > 0) console.log('PIDs NOT ended (live check failed):', res.notKilled.join(', '))
  stoppedPids.push(...res.stopped)
  await sleep(1500)
}
const stoppedPids = []

async function connect() {
  let ok = false
  for (let i = 0; i < 120 && !ok; i++) {
    try {
      ok = (await fetch(`http://127.0.0.1:${port}/json/version`)).ok
    } catch {
      await sleep(500)
    }
  }
  if (!ok) throw new Error(`the app did not open the debugging port ${port} in time.\n${log.slice(-2000)}`)
  running.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = running.browser.contexts()[0]
  const find = () => context.pages().find((p) => !/overlay|crosshair|sounds-engine/.test(p.url()))
  let page = find()
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = find()
  }
  if (!page) throw new Error('no app window found')
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })
  return page
}

// ---- results -----------------------------------------------------------------------------------
const rows = []
const failures = []
function fail(run, view, what) {
  failures.push(`${run} / ${view}: ${what}`)
}

// In-page probes: a count of live intervals and of window/document listeners, and a log of error toasts.
async function installProbes(page) {
  await page.evaluate(() => {
    const w = window
    if (w.__e2e) return
    const live = new Set()
    const si = w.setInterval.bind(w)
    const ci = w.clearInterval.bind(w)
    w.setInterval = (...a) => {
      const id = si(...a)
      live.add(id)
      return id
    }
    w.clearInterval = (id) => {
      live.delete(id)
      return ci(id)
    }
    const listeners = new Map() // "target:type" -> Set of listeners
    const keyOf = (t) => (t === window ? 'window' : t === document ? 'document' : null)
    const add = EventTarget.prototype.addEventListener
    const rem = EventTarget.prototype.removeEventListener
    EventTarget.prototype.addEventListener = function (type, fn, opts) {
      const k = keyOf(this)
      if (k !== null && fn) {
        const key = `${k}:${type}`
        if (!listeners.has(key)) listeners.set(key, new Set())
        listeners.get(key).add(fn)
      }
      return add.call(this, type, fn, opts)
    }
    EventTarget.prototype.removeEventListener = function (type, fn, opts) {
      const k = keyOf(this)
      if (k !== null && fn) listeners.get(`${k}:${type}`)?.delete(fn)
      return rem.call(this, type, fn, opts)
    }
    const errToasts = []
    new MutationObserver((muts) => {
      for (const m of muts)
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue
          const el = n
          const found = el.matches?.('.toast.error') ? [el] : [...(el.querySelectorAll?.('.toast.error') ?? [])]
          for (const f of found) errToasts.push(f.textContent.trim().slice(0, 200))
        }
    }).observe(document.body, { childList: true, subtree: true })
    w.__e2e = {
      counts: () => {
        const l = {}
        for (const [k, v] of listeners) if (v.size > 0) l[k] = v.size
        return { intervals: live.size, listeners: l }
      },
      errToasts
    }
  })
}

// ---- checks ------------------------------------------------------------------------------------
async function overflowAt(page) {
  return page.evaluate(() => {
    const de = document.documentElement
    const wide = de.scrollWidth - window.innerWidth
    const bodyWide = document.body.scrollWidth - window.innerWidth
    return Math.max(wide, bodyWide)
  })
}

async function goToPage(page, id) {
  // Simple mode keeps tool pages behind "More tools"; open it when the item is not listed.
  if ((await page.locator(`nav [data-nav="${id}"]`).count()) === 0) {
    await page.getByRole('button', { name: 'More tools' }).click()
    await page.locator(`nav [data-nav="${id}"]`).waitFor({ timeout: 5000 })
  }
  await page.locator(`nav [data-nav="${id}"]`).click()
  await page.waitForSelector('main h1', { timeout: 15000 })
}

async function quickFindReaches(page, label, id) {
  // From a different page, so a stale highlight cannot pass the check.
  await page.keyboard.press('Control+K')
  const palette = page.getByRole('dialog', { name: 'Quick find' })
  await palette.waitFor({ timeout: 5000 })
  await palette.getByRole('combobox').fill(label)
  const first = palette.getByRole('option').first()
  await first.waitFor({ timeout: 5000 })
  await page.keyboard.press('Enter')
  await palette.waitFor({ state: 'detached', timeout: 5000 })
  await page.waitForSelector(`nav [data-nav="${id}"][aria-current="page"]`, { timeout: 5000 })
}

async function walk(page, run, pageErrors, navList) {
  const errorsSince = (mark) => pageErrors.slice(mark)
  const pageIds = navList.map((n) => n.id)
  for (const { id, label } of navList) {
    // start every view from a different page so navigation really happens
    const other = pageIds.find((p) => p !== id && p !== 'settings') ?? 'dashboard'
    await goToPage(page, other)
    await goToPage(page, id)
    await sleep(300)
    const tabs = await page.locator(TAB_SELECTOR).allInnerTexts()
    const views = [{ view: label, tab: null }, ...tabs.map((t) => ({ view: `${label} / ${t.trim()}`, tab: t.trim() }))]
    for (const v of views) {
      const row = { run, view: v.view, heading: '-', console: '-', toast: '-', nav: '-', find: '-', keys: '-', sizes: '-' }
      rows.push(row)
      const mark = pageErrors.length
      try {
        if (v.tab !== null) {
          await page.locator(TAB_SELECTOR, { hasText: v.tab }).first().click()
          await sleep(250)
        }
        // heading
        const h1 = (await page.locator('main h1').first().innerText()).trim()
        row.heading = h1.length > 0 ? 'ok' : 'FAIL'
        if (h1.length === 0) fail(run, v.view, 'the page has an empty heading')
        // nav highlight
        const cur = await page.locator(`nav [data-nav="${id}"][aria-current="page"]`).count()
        row.nav = cur === 1 ? 'ok' : 'FAIL'
        if (cur !== 1) fail(run, v.view, `sidebar item ${id} is not highlighted (aria-current count ${cur})`)
        // sizes
        const bad = []
        for (const s of SIZES) {
          await page.setViewportSize({ width: s.w, height: s.h })
          await sleep(120)
          const over = await overflowAt(page)
          if (over > 1) bad.push(`${s.w}x${s.h} (+${over}px)`)
        }
        await page.setViewportSize({ width: 1280, height: 720 })
        row.sizes = bad.length === 0 ? 'ok' : 'FAIL'
        if (bad.length > 0) fail(run, v.view, `sideways scroll at ${bad.join(', ')}`)
        // keys: Tab moves focus into something real; Escape leaves no dialog open
        await page.evaluate(() => document.activeElement?.blur?.())
        let moved = false
        for (let i = 0; i < 4 && !moved; i++) {
          await page.keyboard.press('Tab')
          moved = await page.evaluate(() => document.activeElement !== null && document.activeElement !== document.body)
        }
        await page.keyboard.press('Escape')
        await sleep(100)
        const open = await page.locator('[role="dialog"]').count()
        row.keys = moved && open === 0 ? 'ok' : 'FAIL'
        if (!moved) fail(run, v.view, 'Tab did not move focus to any control')
        if (open > 0) fail(run, v.view, `${open} dialog(s) open after Escape`)
        // quick find (only once per page, on its first view)
        if (v.tab === null) {
          await goToPage(page, other)
          try {
            await quickFindReaches(page, label, id)
            row.find = 'ok'
          } catch (e) {
            row.find = 'FAIL'
            fail(run, v.view, `quick find did not reach the page: ${String(e.message).split('\n')[0]}`)
            await page.keyboard.press('Escape')
          }
          await page.waitForSelector('main h1', { timeout: 10000 })
        } else row.find = '.'
      } catch (e) {
        fail(run, v.view, `walk threw: ${String(e.message).split('\n')[0]}`)
        row.heading = row.heading === '-' ? 'FAIL' : row.heading
      }
      // console / toast verdicts last, so everything above is covered
      await sleep(200)
      const errs = errorsSince(mark)
      row.console = errs.length === 0 ? 'ok' : 'FAIL'
      for (const e of errs) fail(run, v.view, `console: ${e.slice(0, 220)}`)
      const toasts = await page.evaluate(() => {
        const w = window
        const t = w.__e2e.errToasts.splice(0)
        return t
      })
      row.toast = toasts.length === 0 ? 'ok' : 'FAIL'
      for (const t of toasts) fail(run, v.view, `error toast: ${t}`)
      console.log(`  ${run} / ${v.view}: ${['heading', 'console', 'toast', 'nav', 'find', 'keys', 'sizes'].some((c) => row[c] === 'FAIL') ? 'FAIL' : 'ok'}`)
    }
  }
}

async function dialogs(page, run) {
  // Each dialog below opens without a side effect. Escape must close it and focus must come back.
  const cases = [
    {
      name: 'Quick find',
      open: async () => {
        await page.keyboard.press('Control+K')
        return page.getByRole('dialog', { name: 'Quick find' })
      }
    },
    {
      name: 'Notifications',
      open: async () => {
        await page.getByRole('button', { name: /^Notifications/ }).click()
        return page.getByRole('dialog', { name: 'Notifications' })
      }
    },
    {
      name: 'Tour',
      open: async () => {
        await page.getByRole('button', { name: 'Show the getting-started tour' }).click()
        return page.getByRole('dialog').first()
      }
    },
    {
      name: 'Add game',
      open: async () => {
        await goToPage(page, 'games')
        await page.getByRole('button', { name: 'Add game' }).first().click()
        return page.getByRole('dialog')
      }
    }
  ]
  for (const c of cases) {
    const row = { run, view: `dialog: ${c.name}`, heading: '.', console: '-', toast: '-', nav: '.', find: '.', keys: '-', sizes: '.' }
    rows.push(row)
    try {
      await goToPage(page, 'dashboard')
      const dlg = await c.open()
      await dlg.waitFor({ timeout: 8000 })
      await page.keyboard.press('Escape')
      await dlg.waitFor({ state: 'detached', timeout: 5000 })
      await sleep(150)
      const back = await page.evaluate(() => {
        const e = document.activeElement
        return e !== null && e !== document.body && !e.closest('[role="dialog"]')
      })
      row.keys = back ? 'ok' : 'FAIL'
      if (!back) fail(run, row.view, 'focus did not return to a control outside the dialog after Escape')
    } catch (e) {
      row.keys = 'FAIL'
      fail(run, row.view, `dialog check threw: ${String(e.message).split('\n')[0]}`)
      await page.keyboard.press('Escape').catch(() => undefined)
    }
  }
}

async function leakCheck(page, run, navList) {
  const row = { run, view: 'leak check (2 rounds, all pages)', heading: '.', console: '-', toast: '.', nav: '.', find: '.', keys: '.', sizes: '.' }
  rows.push(row)
  try {
    const round = async () => {
      for (const n of navList) {
        await goToPage(page, n.id)
        await sleep(250)
      }
      await goToPage(page, 'dashboard')
      await sleep(600)
      return page.evaluate(() => window.__e2e.counts())
    }
    await round() // warm-up: lazy singletons are allowed to appear once
    const a = await round()
    const b = await round()
    const grew = []
    if (b.intervals > a.intervals) grew.push(`intervals ${a.intervals} -> ${b.intervals}`)
    for (const [k, n] of Object.entries(b.listeners)) if (n > (a.listeners[k] ?? 0)) grew.push(`${k} listeners ${a.listeners[k] ?? 0} -> ${n}`)
    row.console = grew.length === 0 ? 'ok' : 'FAIL'
    for (const g of grew) fail(run, 'leak check', g)
    console.log(`leak check ${run}: intervals=${b.intervals}, window/document listener kinds=${Object.keys(b.listeners).length}`)
    // The probe must not be blind: an open dialog adds a document listener, which has to show up, and go again.
    // (the shared Modal adds a document keydown listener while it is open)
    await goToPage(page, 'games')
    const base = await page.evaluate(() => window.__e2e.counts())
    await page.getByRole('button', { name: 'Add game' }).first().click()
    await page.getByRole('dialog').waitFor({ timeout: 5000 })
    const open = await page.evaluate(() => window.__e2e.counts())
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'detached', timeout: 5000 })
    await sleep(200)
    const closed = await page.evaluate(() => window.__e2e.counts())
    const total = (c) => Object.values(c.listeners).reduce((x, y) => x + y, 0)
    if (total(open) <= total(base)) fail(run, 'leak check', 'the listener probe did not see the Add game dialog open (the check is blind)')
    if (total(closed) > total(base)) fail(run, 'leak check', `closing the Add game dialog left ${total(closed) - total(base)} listener(s) behind`)
  } catch (e) {
    row.console = 'FAIL'
    fail(run, 'leak check', `threw: ${String(e.message).split('\n')[0]}`)
  }
}

async function oneRun(kind) {
  const envInfo = makeEnvironment(kind)
  startApp(envInfo)
  const page = await connect()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(`console.error: ${m.text()}`)
  })
  await installProbes(page)
  await page.locator('main h1').first().waitFor({ timeout: 30000 })
  // The page list as this mode shows it; in Simple mode the rest sits behind "More tools".
  const visible = await page.locator('nav [data-nav]').evaluateAll((els) => els.map((e) => ({ id: e.getAttribute('data-nav'), label: (e.querySelector('span')?.textContent ?? '').trim() })))
  let navList = visible
  if (kind === 'simple') {
    await page.getByRole('button', { name: 'More tools' }).click()
    navList = await page.locator('nav [data-nav]').evaluateAll((els) => els.map((e) => ({ id: e.getAttribute('data-nav'), label: (e.querySelector('span')?.textContent ?? '').trim() })))
    if (navList.length <= visible.length) fail(kind, 'sidebar', 'More tools lists no extra pages')
  }
  console.log(`${kind}: ${navList.length} pages: ${navList.map((n) => n.id).join(', ')}`)
  await walk(page, kind, pageErrors, navList)
  await dialogs(page, kind)
  await leakCheck(page, kind, navList)
  await stopApp()
}

// ---- main --------------------------------------------------------------------------------------
try {
  for (const kind of ['simple', 'advanced']) {
    if (only !== undefined && only !== kind) continue
    await oneRun(kind)
  }
} catch (err) {
  failures.push(`runner: ${err instanceof Error ? err.stack : String(err)}`)
} finally {
  await stopApp().catch((e) => console.error('cleanup:', e))
  for (const d of made) fs.rmSync(d, { recursive: true, force: true })
}

const cols = ['run', 'view', 'heading', 'console', 'toast', 'nav', 'find', 'keys', 'sizes']
const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)))
const line = (r) => cols.map((c, i) => String(r[c]).padEnd(widths[i])).join('  ')
console.log('\n' + line(Object.fromEntries(cols.map((c) => [c, c]))))
for (const r of rows) console.log(line(r))
console.log(`\n${rows.length} views, ${failures.length} failure(s). PIDs ended: ${stoppedPids.join(', ') || 'none'}`)
for (const f of failures) console.log('FAIL', f)
process.exit(failures.length === 0 && rows.length > 0 ? 0 : 1)
