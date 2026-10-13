/* global document, window, getComputedStyle, innerWidth, innerHeight, NodeFilter -- used inside page.evaluate callbacks, which run in the app page */
// Scripted keyboard / screen-reader / layout audit of every page, in both themes and at several window sizes.
//
//  - Starts the app the way `pnpm dev` does (electron-vite dev) with GCC_SAFE_MODE=1, a throwaway data
//    folder, the fake mic engine and the tools/library fixtures. No system change, no real Steam/Temp scan.
//  - Drives the page over the DevTools protocol only (page clicks and CDP key events: no OS-level input).
//  - Does NOT build the app. Closes what it started by its exact PID (and that process's own children).
//
// Per page and tab, in dark and light and at each size, it reports:
//   no-name       a control without an accessible name
//   pos-tabindex  a positive tabindex
//   contrast      text below 4.5:1 (3:1 for large text), disabled controls excluded
//   target        an interactive target smaller than 24x24 CSS px
//   overflow      the page scrolls sideways, or an element sticks out of the window
//   truncated     text cut off (ellipsis / clip) with no tooltip or accessible name carrying the full text
//   outside-card  something sticking out of the card (or dialog) it sits in
//   clipped-bottom a non-scrolling part of the window (sidebar footer) running off the bottom edge
//   titlebar      content drawn over the title bar
//   overlap       two interactive elements overlapping each other
//   covered       an interactive element whose centre is covered by something else (click-swallowing layer)
//   hidden-focus  a focusable element inside aria-hidden
//   no-focus-ring a tab stop with no visible focus indicator, or a ring under 3:1
//   focus-order   focus jumps backwards on the screen, vanishes to <body>, or lands off-screen
//
// Run: node scripts/a11y-audit.mjs [--out <json>] [--port 9350] [--quick] [--only <page,page>]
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
const quick = process.argv.includes('--quick')
const only = argValue('--only')?.split(',')
const port = Number(argValue('--attach') ?? argValue('--port') ?? 9350)
const outFile = argValue('--out') ?? path.join(os.tmpdir(), 'gcc-a11y-audit.json')

// CSS viewport sizes. Electron window sizes are DIPs, so 150% DPI on a 1920x1080 screen is 1280x720 and
// 200% on 2560x1440 is 1280x720 as well; the window cannot go below its 980x640 minimum.
const SIZES = quick ? [{ w: 1280, h: 820 }] : [{ w: 980, h: 640 }, { w: 1280, h: 720 }, { w: 1280, h: 820 }, { w: 1707, h: 960 }, { w: 2560, h: 1440 }]
const THEMES = ['dark', 'light']

// ---- throwaway environment -------------------------------------------------------------------
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-a11y-'))
fs.copyFileSync(path.join(root, 'scripts', 'demo-data.json'), path.join(dataDir, 'data.json'))
const fx = path.join(dataDir, 'fixture')
fs.mkdirSync(fx, { recursive: true })
const MB = 1024 * 1024
// The tools fixture lives OUTSIDE the data folder: the app never lists its own data folder.
const toolsFx = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-a11y-tools-'))
const put = (rel, bytes, ageDays = 0) => {
  const f = path.join(toolsFx, ...rel.split('/'))
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, Buffer.alloc(bytes, 7))
  const t = new Date(Date.now() - ageDays * 86400000)
  fs.utimesSync(f, t, t)
}
for (let i = 0; i < 6; i++) put(`Local/Temp/installer-${i}.tmp`, 300 * 1024, 20 + i)
put('Local/Temp/today.tmp', 100 * 1024)
put('Local/CrashDumps/game.dmp', 4 * MB, 5)
put('Space/Games/ShooterX/data.pak', 8 * MB)
put('Space/Videos/holiday.mkv', 6 * MB)
// a Steam library fixture
const steamapps = path.join(fx, 'lib', 'Steam', 'steamapps')
fs.mkdirSync(steamapps, { recursive: true })
fs.writeFileSync(path.join(steamapps, 'libraryfolders.vdf'), '"libraryfolders"\n{\n}\n')
for (const [appid, name, dir, exe] of [
  [1808500, 'ARC Raiders', 'ARC Raiders', 'PioneerGame.exe'],
  [553850, 'HELLDIVERS 2', 'Helldivers 2', 'bin\\helldivers2.exe'],
  [2900001, 'A very long game title that goes on and on for ever and ever and ever', 'LongGame', 'long.exe']
]) {
  fs.writeFileSync(path.join(steamapps, `appmanifest_${appid}.acf`), `"AppState"\n{\n\t"appid"\t\t"${appid}"\n\t"name"\t\t"${name}"\n\t"installdir"\t\t"${dir}"\n}\n`)
  const full = path.join(steamapps, 'common', dir, exe)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, '')
}
const fakeEngine = path.join(root, 'tests', 'fixtures', 'fake-mic-engine.mjs')
fs.writeFileSync(
  path.join(dataDir, 'mic.json'),
  JSON.stringify({ version: 1, app: { startProcessing: false, startMinimised: false, enginePath: fakeEngine, importPath: null }, settings: { auto_level: true, target: -14, drive: 3, clarity: 7, denoise: 0.7, gain: 10, threshold: -24, ratio: 3, makeup: 6, gate: true, gate_threshold: -52, gate_range: 60, highpass: 80, release: 80, ceiling: -1, max_boost: 45, level_speed: 1200, call_safe: false, preset: 'Clear', input_name: null, output_name: null, monitor_name: null }, extra: {} })
)

// no other winws on this "PC": the Bypass page then shows its normal start state
fs.writeFileSync(path.join(fx, 'zapret-fixture.json'), JSON.stringify({ tasksXml: '<Tasks></Tasks>', startupItems: [], runKeys: [], winwsProcesses: [], files: {}, autostartXml: null, goodbyeDpiPids: [] }))
const env = { ...process.env, GCC_SAFE_MODE: '1', GCC_DATA_DIR: dataDir, GCC_TOOLS_FIXTURE: toolsFx, GCC_ZAPRET_FIXTURE: path.join(fx, 'zapret-fixture.json'), GCC_LIBRARY_FIXTURE: path.join(fx, 'lib') }
const cli = path.join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
// --attach <port>: audit an app that is already running (started by you, in safe mode) instead of starting one.
const attach = argValue('--attach')
const child = attach ? null : spawn(process.execPath, [cli, 'dev', '--', `--remote-debugging-port=${port}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
const pid = child?.pid
console.log(attach ? `attaching to the app on port ${port}` : `started dev app, PID ${pid}, data folder ${dataDir}`)
let log = ''
child?.stdout.on('data', (d) => (log += d))
child?.stderr.on('data', (d) => (log += d))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function stop() {
  if (pid === undefined) return
  const r = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8' })
  console.log('stopped PID', pid, (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] ?? '')
}

// ---- the in-page audit -------------------------------------------------------------------------
function auditInPage() {
  const out = []
  const stats = { text: 0, interactive: 0 }
  const add = (kind, el, detail) => {
    const r = el.getBoundingClientRect()
    out.push({
      kind,
      detail,
      el: describe(el),
      rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]
    })
  }
  function describe(el) {
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 3).join('.') : ''
    const txt = (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 40)
    return `${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}${txt ? ` "${txt}"` : ''}`
  }
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return false
    // checkVisibility also sees through content-visibility:hidden, which is how a closed <details> hides its body
    return el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })
  }
  const IA = 'button, a[href], input, select, textarea, [role=button], [role=switch], [role=tab], [role=checkbox], [role=slider], [role=link], [role=menuitem], [tabindex]'
  const interactive = [...document.querySelectorAll(IA)].filter((e) => visible(e) && !(e.getAttribute('tabindex') === '-1' && !/^(button|a|input|select|textarea)$/i.test(e.tagName)))
  const nameOf = (el) => {
    const al = el.getAttribute('aria-label')
    if (al && al.trim()) return al.trim()
    const lb = el.getAttribute('aria-labelledby')
    if (lb) {
      const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ').trim()
      if (t) return t
    }
    if (el.labels && el.labels.length) {
      const t = [...el.labels].map((l) => l.textContent).join(' ').trim()
      if (t) return t
    }
    const tag = el.tagName
    if (tag === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type) && el.value) return el.value
    if (tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA') {
      const t = (el.innerText || el.textContent || '').trim()
      if (t) return t
      const img = el.querySelector('img[alt]')
      if (img && img.alt.trim()) return img.alt.trim()
      const svgTitle = el.querySelector('svg title')
      if (svgTitle && svgTitle.textContent.trim()) return svgTitle.textContent.trim()
    }
    const t = el.getAttribute('title')
    if (t && t.trim()) return t.trim()
    return ''
  }
  stats.interactive = interactive.length
  // 1. names, tabindex, aria-hidden
  for (const el of interactive) {
    if (el.matches('input[type=hidden]')) continue
    if (!nameOf(el)) add('no-name', el, el.getAttribute('placeholder') ? `only a placeholder: "${el.getAttribute('placeholder')}"` : 'no accessible name')
    const ti = el.getAttribute('tabindex')
    if (ti !== null && Number(ti) > 0) add('pos-tabindex', el, `tabindex=${ti}`)
    if (el.closest('[aria-hidden=true]') && !el.disabled) add('hidden-focus', el, 'focusable inside aria-hidden')
  }
  // 2. targets (WCAG 2.5.8: 24x24, or a 24px circle around the target that touches no other target)
  const rectCircleHit = (r, cx, cy, rad) => {
    const nx = Math.max(r.left, Math.min(cx, r.right))
    const ny = Math.max(r.top, Math.min(cy, r.bottom))
    return (nx - cx) ** 2 + (ny - cy) ** 2 < rad * rad
  }
  for (const el of interactive) {
    if (el.matches('input[type=checkbox], input[type=radio]')) {
      const lab = el.labels && el.labels[0]
      if (lab && Math.min(lab.getBoundingClientRect().width, lab.getBoundingClientRect().height) >= 24) continue
    }
    if (el.matches('a') && el.closest('p, li, .hint, .small, .desc')) continue
    if (el.matches('input[type=range]')) {
      const r = el.getBoundingClientRect()
      if (r.height >= 16) continue
    }
    const r = el.getBoundingClientRect()
    if (r.width >= 24 && r.height >= 24) continue
    const cx = r.left + r.width / 2
    const cy = r.top + r.height / 2
    const clash = interactive.some((o) => {
      if (o === el || o.contains(el) || el.contains(o)) return false
      return rectCircleHit(o.getBoundingClientRect(), cx, cy, 12)
    })
    if (clash) add('target', el, `${Math.round(r.width)}x${Math.round(r.height)} and another target within 12px`)
    else if (r.width < 16 || r.height < 16) add('target-small', el, `${Math.round(r.width)}x${Math.round(r.height)} (passes only by spacing)`)
  }
  // 3. contrast
  const parse = (s) => {
    const m = s.match(/rgba?\(([^)]+)\)/)
    if (!m) return null
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number)
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]
  }
  const blend = (fg, bg) => [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat([1])
  const lum = (c) => {
    const [r, g, b] = c.slice(0, 3).map((v) => {
      const x = v / 255
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const ratio = (a, b) => {
    const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x)
    return (l1 + 0.05) / (l2 + 0.05)
  }
  const bgOf = (el) => {
    const chain = []
    for (let e = el; e; e = e.parentElement) chain.push(e)
    let c = [255, 255, 255, 1]
    let unknown = false
    for (const e of chain.reverse()) {
      const cs = getComputedStyle(e)
      if (cs.backgroundImage && cs.backgroundImage !== 'none') unknown = true
      const b = parse(cs.backgroundColor)
      if (b && b[3] > 0) c = blend(b, c)
    }
    return { c, unknown }
  }
  const opacityOf = (el) => {
    let o = 1
    for (let e = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity)
    return o
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  const seen = new Set()
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.nodeValue || !n.nodeValue.trim()) continue
    const el = n.parentElement
    if (!el || seen.has(el) || !visible(el)) continue
    if (el.closest('script, style, [aria-hidden=true], .sr-only')) continue
    stats.text += 1
    seen.add(el)
    if (el.closest(':disabled, [aria-disabled=true], .disabled')) continue
    // The text node itself must be on screen
    const range = document.createRange()
    range.selectNodeContents(n)
    const rr = range.getBoundingClientRect()
    if (rr.width === 0 || rr.height === 0) continue
    const cs = getComputedStyle(el)
    const fg = parse(cs.color)
    if (!fg) continue
    const { c: bg, unknown } = bgOf(el)
    if (unknown) continue
    const op = opacityOf(el)
    const f = blend([fg[0], fg[1], fg[2], fg[3] * op], bg)
    const r = ratio(f, bg)
    const size = parseFloat(cs.fontSize)
    const bold = Number(cs.fontWeight) >= 700
    const large = size >= 24 || (size >= 18.66 && bold)
    const need = large ? 3 : 4.5
    if (r < need) add('contrast', el, `${r.toFixed(2)}:1 (needs ${need}) ${cs.color} on rgb(${bg.slice(0, 3).map(Math.round)})`)
  }
  // 4. overflow / clipping / truncation
  const doc = document.documentElement
  if (doc.scrollWidth > doc.clientWidth + 1) add('overflow', doc, `document scrolls sideways: ${doc.scrollWidth} > ${doc.clientWidth}`)
  const content = document.querySelector('main.content')
  if (content && content.scrollWidth > content.clientWidth + 1) add('overflow', content, `main scrolls sideways: ${content.scrollWidth} > ${content.clientWidth}`)
  const scrollers = (el) => {
    for (let e = el.parentElement; e; e = e.parentElement) {
      const o = getComputedStyle(e)
      if (/(auto|scroll|hidden|clip)/.test(o.overflowX)) return true
    }
    return false
  }
  for (const el of document.body.querySelectorAll('*')) {
    if (!visible(el) || el.closest('.sr-only')) continue
    const r = el.getBoundingClientRect()
    if ((r.right > innerWidth + 1 || r.left < -1) && !scrollers(el) && getComputedStyle(el).position !== 'fixed' && !el.closest('svg')) add('overflow', el, `outside the window: left ${Math.round(r.left)} right ${Math.round(r.right)} of ${innerWidth}`)
    const cs = getComputedStyle(el)
    if (el.scrollWidth > el.clientWidth + 1 && (cs.textOverflow === 'ellipsis' || /(hidden|clip)/.test(cs.overflowX)) && el.children.length < 4 && (el.innerText || '').trim()) {
      let tip = false
      for (let e = el; e && e !== document.body; e = e.parentElement) if (e.getAttribute('title') || (e.getAttribute('aria-label') && e !== el)) tip = true
      if (!tip && !el.closest('svg')) add('truncated', el, `${el.scrollWidth}px of text in ${el.clientWidth}px, no title`)
    }
  }
  // 4b. a control or text that sticks out of the card/dialog it is in, and non-scrolling things cut off at the bottom
  for (const el of document.body.querySelectorAll('*')) {
    if (!visible(el) || el.closest('.sr-only, svg, .toasts')) continue
    const holder = el.parentElement ? el.parentElement.closest('.card, .modal, .notice, .lib-card, .snd-pad, button, a[href], .list-item') : null
    if (holder && holder !== el && !(holder.contains(el) === false)) {
      const r = el.getBoundingClientRect()
      const h = holder.getBoundingClientRect()
      const hs = getComputedStyle(holder)
      // a scroller inside the card (a table, a log) is allowed to be wider than the card's inner box
      let insideScroller = false
      for (let e = el.parentElement; e && e !== holder; e = e.parentElement) if (/(auto|scroll)/.test(getComputedStyle(e).overflowX)) insideScroller = true
      if (!insideScroller && r.width > 0 && (r.right > h.right + 1 || r.left < h.left - 1) && hs.position !== 'fixed' && getComputedStyle(el).position !== 'absolute') {
        add('outside-card', el, `right ${Math.round(r.right)} beyond the ${holder.className.split(' ')[0]} edge ${Math.round(h.right)} (by ${Math.round(r.right - h.right)}px)`)
      }
    }
    const rb = el.getBoundingClientRect()
    if (rb.bottom > innerHeight + 1 && rb.top < innerHeight && !el.closest('main.content')) {
      let scrolls = false
      for (let e = el.parentElement; e; e = e.parentElement) if (/(auto|scroll)/.test(getComputedStyle(e).overflowY)) scrolls = true
      if (!scrolls && getComputedStyle(el).position !== 'fixed') add('clipped-bottom', el, `bottom ${Math.round(rb.bottom)} of a ${innerHeight}px window and nothing scrolls it`)
    }
  }
  // 5. title bar (looked at with the page scrolled to the top; clipped-away parts of the scroller do not count)
  const scroller = document.querySelector('main.content')
  const savedTop = scroller ? scroller.scrollTop : 0
  if (scroller) scroller.scrollTop = 0
  const clippedAway = (el) => {
    if (!scroller || !scroller.contains(el)) return false
    const sr = scroller.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    return r.bottom <= sr.top + 1 || r.top >= sr.bottom - 1
  }
  const tb = document.querySelector('.titlebar')
  if (tb) {
    const bottom = tb.getBoundingClientRect().bottom
    for (const el of document.body.querySelectorAll('*')) {
      if (tb.contains(el) || !visible(el) || el.closest('.titlebar') || el.closest('.modal-backdrop, .toasts, .skip-link') || clippedAway(el)) continue
      const r = el.getBoundingClientRect()
      if (r.top < bottom - 1 && r.bottom > 1 && getComputedStyle(el).position !== 'static' && !el.closest('svg')) add('titlebar', el, `top ${Math.round(r.top)} < title bar bottom ${Math.round(bottom)}`)
    }
  }
  // 6. overlap / covered
  const inView = interactive.filter((e) => !e.closest('.sr-only') && !clippedAway(e))
  for (let i = 0; i < inView.length; i++) {
    for (let j = i + 1; j < inView.length; j++) {
      const a = inView[i]
      const b = inView[j]
      if (a.contains(b) || b.contains(a)) continue
      const ra = a.getBoundingClientRect()
      const rb = b.getBoundingClientRect()
      const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left)
      const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top)
      if (w > 4 && h > 4) add('overlap', a, `overlaps ${describe(b)} by ${Math.round(w)}x${Math.round(h)}`)
    }
  }
  for (const el of inView) {
    if (el.matches(':disabled') || el.matches('input[type=range], input[type=hidden]')) continue
    el.scrollIntoView({ block: 'nearest' })
    if (clippedAway(el)) continue
    const r = el.getBoundingClientRect()
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue
    const hit = document.elementFromPoint(x, y)
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el) && !(el.labels && [...el.labels].some((l) => l.contains(hit)))) add('covered', el, `centre is covered by ${describe(hit)}`)
  }
  if (scroller) scroller.scrollTop = savedTop
  out.push({ kind: 'stats', el: '', detail: `${stats.text} text elements and ${stats.interactive} controls checked`, rect: [0, 0, 0, 0] })
  return out
}

// ---- keyboard pass -------------------------------------------------------------------------------
async function tabPass(page, maxStops) {
  const issues = []
  const stops = []
  await page.evaluate(() => {
    document.activeElement?.blur?.()
    window.scrollTo(0, 0)
  })
  // Start from the content's top: click an inert spot is OS-level-free (CDP mouse event).
  for (let i = 0; i < maxStops; i++) {
    await page.keyboard.press('Tab')
    const s = await page.evaluate(() => {
      const el = document.activeElement
      if (!el || el === document.body) return { body: true }
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      const parse = (v) => {
        const m = v.match(/rgba?\(([^)]+)\)/)
        if (!m) return null
        const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number)
        return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]
      }
      let ring = null
      if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) ring = parse(cs.outlineColor)
      else if (cs.boxShadow && cs.boxShadow !== 'none') {
        const m = cs.boxShadow.match(/rgba?\([^)]+\)/)
        ring = m ? parse(m[0]) : null
      }
      // effective background
      // An outline with an offset sits on what is around the control, not on its own fill.
      const around = parseFloat(cs.outlineOffset) > 0 && cs.outlineStyle !== 'none' ? el.parentElement : el
      const chain = []
      for (let e = around; e; e = e.parentElement) chain.push(e)
      let bg = [255, 255, 255, 1]
      for (const e of chain.reverse()) {
        const b = parse(getComputedStyle(e).backgroundColor)
        if (b && b[3] > 0) bg = [0, 1, 2].map((k) => b[k] * b[3] + bg[k] * (1 - b[3])).concat([1])
      }
      const lum = (c) => {
        const [r2, g, b] = c.slice(0, 3).map((v) => {
          const x = v / 255
          return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * r2 + 0.7152 * g + 0.0722 * b
      }
      let ratio = null
      if (ring) {
        const f = [0, 1, 2].map((k) => ring[k] * ring[3] + bg[k] * (1 - ring[3])).concat([1])
        const [l1, l2] = [lum(f), lum(bg)].sort((a, b) => b - a)
        ratio = (l1 + 0.05) / (l2 + 0.05)
      }
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 3).join('.') : ''
      const txt = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || el.value || '').toString().trim().replace(/\s+/g, ' ').slice(0, 40)
      return {
        id: `${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}`,
        name: txt,
        rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
        ring: ring !== null,
        ratio,
        offset: parseFloat(cs.outlineOffset),
        absY: el.closest('main') ? Math.round(r.top - document.querySelector('main').getBoundingClientRect().top + document.querySelector('main').scrollTop) : null,
        inMain: !!el.closest('main'),
        inModal: !!el.closest('[role=dialog]'),
        vw: innerWidth,
        vh: innerHeight,
        key: `${el.tagName}|${Math.round(r.left)}|${Math.round(r.top)}`
      }
    })
    if (s.body) {
      issues.push({ kind: 'focus-order', el: 'body', detail: `focus fell back to <body> after ${i} tab stops` })
      break
    }
    if (stops.length && stops[0].key === s.key && i > 1) break
    stops.push(s)
  }
  let prev = null
  for (const s of stops) {
    if (!s.ring) issues.push({ kind: 'no-focus-ring', el: `${s.id} "${s.name}"`, detail: 'no outline or box-shadow when focused' })
    else if (s.ratio !== null && s.ratio < 3) issues.push({ kind: 'no-focus-ring', el: `${s.id} "${s.name}"`, detail: `focus ring ${s.ratio.toFixed(2)}:1` })
    const [x, y, w, h] = s.rect
    if (w === 0 || h === 0 || x + w < 0 || y + h < 0 || x > s.vw || y > s.vh) issues.push({ kind: 'focus-order', el: `${s.id} "${s.name}"`, detail: `focused element is off-screen/zero-size: ${s.rect}` })
    if (prev && s.inMain && prev.inMain && s.absY < prev.absY - 40 && s.rect[0] < prev.rect[0] + prev.rect[2]) {
      issues.push({ kind: 'focus-order', el: `${s.id} "${s.name}"`, detail: `focus jumps UP from "${prev.name}" (y ${prev.absY}) to y ${s.absY}` })
    }
    prev = s
  }
  return { issues, stops }
}

// ---- main ----------------------------------------------------------------------------------------
const results = []
let browser
let failed = false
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
  let page = context.pages().find((p) => !p.url().includes('overlay') && !p.url().includes('crosshair') && !p.url().includes('sounds-engine'))
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(500)
    page = context.pages().find((p) => !p.url().includes('overlay') && !p.url().includes('crosshair') && !p.url().includes('sounds-engine'))
  }
  if (!page) throw new Error('no app window found')
  const rejections = []
  page.on('pageerror', (e) => rejections.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') rejections.push(`console.${m.type()}: ${m.text().slice(0, 300)}`)
  })
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.waitForSelector('.nav-item', { timeout: 30000 })

  const labels = await page.locator('nav .nav-item span:not(.nav-dot):not(.sr-only)').allInnerTexts()
  console.log('pages:', labels.join(', '))
  for (const label of labels) {
    if (only && !only.includes(label)) continue
    await page.locator('nav .nav-item', { hasText: new RegExp(`^\\s*${label}`) }).first().click()
    await sleep(900)
    if (label === 'Tools' || label === 'Library' || label === 'Microphone') await sleep(1500)
    // tabs inside the page
    const tabButtons = await page.locator('main .segmented button').allInnerTexts()
    const views = [{ name: label, tab: null }]
    // Only the first segmented group on a page is a view switch; every one is audited once.
    for (const t of tabButtons) views.push({ name: `${label} / ${t}`, tab: t })
    for (const v of views) {
      if (v.tab !== null) {
        await page.locator('main .segmented button', { hasText: v.tab }).first().click()
        await sleep(500)
      }
      for (const theme of THEMES) {
        await page.evaluate((t) => {
          document.documentElement.dataset['theme'] = t
        }, theme)
        for (const size of SIZES) {
          await page.setViewportSize({ width: size.w, height: size.h })
          await sleep(150)
          const issues = await page.evaluate(auditInPage)
          results.push({ view: v.name, theme, size: `${size.w}x${size.h}`, issues })
        }
        await page.setViewportSize({ width: 1280, height: 820 })
        await sleep(100)
        const pass = await tabPass(page, 90)
        results.push({ view: v.name, theme, size: 'tab-pass', stops: pass.stops.length, issues: pass.issues })
      }
    }
    // back to the first view for the next page
    await page.setViewportSize({ width: 1280, height: 820 })
  }
  // ---- dialogs: focus trap, Escape, focus return, resizing and a data event while open ----------------
  const dlgIssues = []
  const flag = (kind, detail) => dlgIssues.push({ kind, el: 'dialog "Add a game"', detail })
  const active = () => page.evaluate(() => { const e = document.activeElement; return e ? { tag: e.tagName, id: e.id, inDialog: !!e.closest('[role=dialog]'), text: (e.innerText || '').trim().slice(0, 30) } : null })
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.locator('nav .nav-item', { hasText: /^\s*Games/ }).first().click()
  await sleep(700)
  const opener = page.getByRole('button', { name: 'Add game' }).first()
  await opener.focus()
  await opener.click()
  const dlg = page.getByRole('dialog')
  await dlg.waitFor({ timeout: 10000 })
  await sleep(200)
  const first = await active()
  if (!first?.inDialog) flag('dialog-focus', 'focus is not inside the dialog when it opens')
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab')
    const a = await active()
    if (!a?.inDialog) { flag('dialog-focus', `Tab ${i + 1} left the dialog (focus on ${a?.tag})`); break }
  }
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Shift+Tab')
    const a = await active()
    if (!a?.inDialog) { flag('dialog-focus', `Shift+Tab ${i + 1} left the dialog (focus on ${a?.tag})`); break }
  }
  await page.locator('#ng-exe').focus()
  await page.keyboard.type('typed.exe')
  await page.evaluate(() => window.gcc.invoke('settings:update', { startMinimized: false }))
  await sleep(500)
  const afterEvent = await active()
  if (afterEvent?.id !== 'ng-exe') flag('dialog-focus', `a data event behind the dialog moved focus to ${afterEvent?.tag}#${afterEvent?.id}`)
  for (const size of [{ w: 980, h: 640 }, { w: 2560, h: 1440 }]) {
    await page.setViewportSize({ width: size.w, height: size.h })
    await sleep(200)
    const box = await dlg.boundingBox()
    if (!box || box.x < 0 || box.y < 0 || box.x + box.width > size.w + 1 || box.y + box.height > size.h + 1) flag('dialog-size', `the dialog does not fit a ${size.w}x${size.h} window: ${JSON.stringify(box)}`)
    const footer = await dlg.getByRole('button', { name: 'Cancel' }).boundingBox()
    if (!footer || footer.y + footer.height > size.h) flag('dialog-size', `the Cancel button is off the bottom of a ${size.w}x${size.h} window`)
  }
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.keyboard.press('Escape')
  await sleep(300)
  if (await dlg.count()) flag('dialog-escape', 'Escape did not close the dialog')
  const back = await active()
  if (!back || back.text !== 'Add game') flag('dialog-focus-return', `focus did not return to the Add game button (it is on ${back?.tag} "${back?.text}")`)
  results.push({ view: 'Dialogs', theme: 'dark', size: '1280x820', issues: dlgIssues })

  results.push({ view: 'ALL', theme: '-', size: '-', issues: rejections.map((d) => ({ kind: 'console', el: '', detail: d })) })
} catch (e) {
  failed = true
  console.error('FAILED:', e)
  console.error(log.slice(-3000))
} finally {
  if (browser) await browser.close().catch(() => undefined)
  stop()
}
fs.writeFileSync(outFile, JSON.stringify(results, null, 1))
// summary: findings grouped by view, kind and element shape (digits and "(...)" stripped), with a count
const uniq = new Map()
for (const r of results) {
  for (const i of r.issues) {
    const shape = String(i.el).replace(/\([^)]*\)/g, '(#)').replace(/"[^"]*"/g, '"~"').replace(/[0-9]+/g, '#')
    const key = `${r.view} | ${i.kind} | ${shape} | ${String(i.detail).replace(/[0-9.]+/g, '#').replace(/"[^"]*"/g, '"~"')}`
    const v = uniq.get(key) ?? { view: r.view, kind: i.kind, el: i.el, detail: i.detail, n: 0, where: new Set() }
    v.n += 1
    v.where.add(`${r.theme}@${r.size}`)
    uniq.set(key, v)
  }
}
const byKind = {}
for (const v of uniq.values()) byKind[v.kind] = (byKind[v.kind] ?? 0) + 1
console.log('unique findings by kind:', byKind)
for (const v of [...uniq.values()].sort((a, b) => a.view.localeCompare(b.view) || a.kind.localeCompare(b.kind))) {
  console.log(`[${v.view}] ${v.kind}: ${v.el} :: ${v.detail}  (${[...v.where].slice(0, 5).join(', ')}${v.where.size > 5 ? ` +${v.where.size - 5}` : ''})`)
}
console.log('full results:', outFile)
if (failed) process.exit(1)
