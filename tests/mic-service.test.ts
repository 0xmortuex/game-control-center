import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { engineHashWarning, findMicConflicts, hashFileSha256, KNOWN_ENGINE_SHA256, locateEngine } from '../src/main/mic/discovery'
import type { EngineChild, LaunchSpec } from '../src/main/mic/engine-manager'
import { MicConflictError, MicService, type MicServiceDeps } from '../src/main/mic/service'
import { setMainLanguage } from '../src/main/i18n'
import { buildMicTrayItems, micTrayLabel, type MicTrayState } from '../src/main/mic/tray-items'
import type { MicMeters, MicSnapshot } from '../src/shared/mic'
import { FAKE_ENGINE, FAST, tempDir, waitFor } from './fixtures/mic-helpers'

const services: MicService[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function service(over: Partial<MicServiceDeps> = {}, enginePath: string | null = FAKE_ENGINE) {
  const dir = tempDir()
  dirs.push(dir)
  const states: MicSnapshot[] = []
  const meters: MicMeters[] = []
  const logs: string[] = []
  const deps: MicServiceDeps = {
    dataDir: dir,
    safeMode: true,
    resourcesDir: path.join(dir, 'resources'),
    homeDir: path.join(dir, 'home'),
    execPath: process.execPath,
    ownPids: new Set([process.pid]),
    log: (l) => logs.push(l),
    listProcesses: () => Promise.resolve([]),
    processPaths: () => Promise.resolve(new Map()),
    pushState: (s) => states.push(s),
    pushMeters: (m) => meters.push(m),
    browse: () => Promise.resolve(null),
    manager: FAST,
    ...over
  }
  const s = new MicService(deps)
  if (enginePath) s.saveApp({ enginePath })
  services.push(s)
  return { s, dir, states, meters, logs }
}

const procs = (rows: [number, string][]): Pick<MicServiceDeps, 'listProcesses' | 'processPaths'> => ({
  listProcesses: () => Promise.resolve(rows.map(([pid, name]) => ({ pid, name }))),
  processPaths: (pids) => Promise.resolve(new Map(pids.map((p) => [p, `C:\\Users\\USER\\mic-boost\\${rows.find((r) => r[0] === p)?.[1] ?? ''}`])))
})

describe('conflict with a running micboost.exe', () => {
  it('finds micboost.exe and a foreign engine, ignores our own pids and unrelated programs', async () => {
    const list = () =>
      Promise.resolve([
        { pid: 10, name: 'chrome.exe' },
        { pid: 11, name: 'MicBoost.exe' },
        { pid: 12, name: 'micboost-engine.exe' },
        { pid: 13, name: 'micboost-engine.exe' }
      ])
    const paths = (pids: readonly number[]) => Promise.resolve(new Map(pids.map((p) => [p, p === 11 ? 'C:\\Users\\USER\\mic-boost\\micboost.exe' : null])))
    const c = await findMicConflicts({ list, paths, ownPids: new Set([13]), engineAlive: false })
    expect(c.processes).toEqual([
      { pid: 11, name: 'MicBoost.exe', path: 'C:\\Users\\USER\\mic-boost\\micboost.exe' },
      { pid: 12, name: 'micboost-engine.exe', path: null }
    ])
    // while our own engine runs, engine-named processes (its one-file launcher) are not conflicts
    const alive = await findMicConflicts({ list, paths, ownPids: new Set(), engineAlive: true })
    expect(alive.processes.map((p) => p.pid)).toEqual([11])
  })

  it('does not start the engine when micboost.exe runs (outside safe mode)', async () => {
    let spawned = 0
    const { s } = service(
      {
        safeMode: false,
        exists: () => true,
        hashFile: () => Promise.resolve(KNOWN_ENGINE_SHA256),
        spawn: () => {
          spawned += 1
          throw new Error('must not spawn')
        },
        ...procs([[4242, 'micboost.exe']])
      },
      'C:\\fake\\micboost-engine.exe'
    )
    await expect(s.start()).rejects.toThrow('micboost.exe is already running')
    expect(spawned).toBe(0)
    const snap = s.snapshot()
    expect(snap.status.conflict?.processes[0]).toMatchObject({ pid: 4242, name: 'micboost.exe' })
    expect(snap.status.error).toContain('fight')
    expect(snap.status.phase).toBe('idle')
    // opening the page must not start it either
    s.subscribe(true)
    await new Promise((r) => setTimeout(r, 100))
    expect(spawned).toBe(0)
  })

  it('a normal Start looks at names only: the slow path lookup runs only when something conflicts', async () => {
    let pathLookups = 0
    const { s } = service({
      listProcesses: () => Promise.resolve([{ pid: 5, name: 'chrome.exe' }]),
      processPaths: () => {
        pathLookups += 1
        return Promise.resolve(new Map())
      }
    })
    await s.start()
    expect(pathLookups).toBe(0)
  })

  it('in safe mode the conflict is shown but does not block (synthetic audio only)', async () => {
    const { s } = service({ ...procs([[4242, 'micboost.exe']]) })
    await s.start()
    expect(s.snapshot().status.running).toBe(true)
    expect(s.snapshot().status.conflict?.processes).toHaveLength(1)
    await s.stop()
  })

  it('starts normally when nothing conflicts, and a cleared conflict clears the message', async () => {
    let rows: [number, string][] = [[7, 'micboost.exe']]
    const { s } = service({
      safeMode: false,
      exists: () => true,
      listProcesses: () => Promise.resolve(rows.map(([pid, name]) => ({ pid, name }))),
      processPaths: () => Promise.resolve(new Map()),
      spawn: () => {
        throw new Error('stop here')
      }
    }, 'C:\\fake\\micboost-engine.exe')
    await expect(s.start()).rejects.toThrow('already running')
    rows = []
    await s.checkConflict()
    expect(s.snapshot().status.error).toBeNull()
    await expect(s.start()).rejects.toThrow('stop here') // got as far as spawning
  })

  it('a cleared conflict clears the message in Turkish too (recognised by its kind, not its text)', async () => {
    setMainLanguage('tr')
    try {
      let rows: [number, string][] = [[7, 'micboost.exe']]
      const { s } = service({
        safeMode: false,
        exists: () => true,
        listProcesses: () => Promise.resolve(rows.map(([pid, name]) => ({ pid, name }))),
        processPaths: () => Promise.resolve(new Map()),
        spawn: () => {
          throw new Error('stop here')
        }
      }, 'C:\\fake\\micboost-engine.exe')
      await expect(s.start()).rejects.toBeInstanceOf(MicConflictError)
      expect(s.snapshot().status.error).toContain('zaten çalışıyor')
      rows = []
      await s.checkConflict()
      expect(s.snapshot().status.error).toBeNull()
    } finally {
      setMainLanguage('en')
    }
  })
})

describe('engine location and hash', () => {
  const exists = (set: string[]) => (p: string) => set.includes(p)
  it('prefers the setting, then resources, then the mic-boost dist folder', () => {
    const r = 'C:\\app\\resources'
    const h = 'C:\\Users\\USER'
    const res = path.join(r, 'engine', 'micboost-engine.exe')
    const dist = path.join(h, 'mic-boost', 'dist', 'micboost-engine.exe')
    expect(locateEngine({ setting: 'D:\\mine.exe', resourcesDir: r, homeDir: h, exists: exists(['D:\\mine.exe', res, dist]) })).toMatchObject({ source: 'setting', path: 'D:\\mine.exe' })
    expect(locateEngine({ setting: 'D:\\mine.exe', resourcesDir: r, homeDir: h, exists: exists([res, dist]) })).toMatchObject({ source: 'resources', path: res })
    expect(locateEngine({ setting: null, resourcesDir: r, homeDir: h, exists: exists([dist]) })).toMatchObject({ source: 'dist', path: dist })
    const none = locateEngine({ setting: null, resourcesDir: r, homeDir: h, exists: exists([]) })
    expect(none.path).toBeNull()
    expect(none.tried.map((t) => t.source)).toEqual(['resources', 'dist'])
  })

  it('warns, never blocks, when the engine hash differs', async () => {
    expect(engineHashWarning('a.exe', KNOWN_ENGINE_SHA256.toLowerCase())).toBeNull()
    expect(engineHashWarning('a.exe', 'B'.repeat(64))).toContain('not the build')
    const f = path.join(tempDir(), 'x.bin')
    dirs.push(path.dirname(f))
    fs.writeFileSync(f, 'abc')
    expect(await hashFileSha256(f)).toBe('BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD')

    const { s } = service(
      { safeMode: false, exists: () => true, hashFile: () => Promise.resolve('C'.repeat(64)), spawn: () => { throw new Error('no spawn in this test') } },
      'C:\\fake\\micboost-engine.exe'
    )
    s.subscribe(true)
    await waitFor(() => s.snapshot().status.engineWarning !== null, 3000, 'hash warning')
    expect(s.snapshot().status.engineWarning).toContain('not the build')
  })
})

describe('service with the fake engine', () => {
  it('starts, streams meters only while subscribed, applies settings, and shuts down clean', async () => {
    const { s, meters, states, dir } = service()
    s.subscribe(true)
    await waitFor(() => s.snapshot().status.devices !== null, 5000, 'devices')
    await s.set({ clarity: 9 })
    expect(s.snapshot().settings).toMatchObject({ clarity: 9, preset: 'Custom' })
    await s.setPreset('Loud')
    expect(s.snapshot().settings).toMatchObject({ preset: 'Loud', target: -9 })
    await s.start()
    await waitFor(() => meters.length > 3, 5000, 'meters')
    s.subscribe(false)
    const n = meters.length
    await new Promise((r) => setTimeout(r, 250))
    expect(meters.length).toBe(n)
    await s.monitor(true)
    expect(s.snapshot().status.monitoring).toBe(true)
    expect(states.length).toBeGreaterThan(3)
    expect(await s.shutdown()).toEqual([])
    // the engine's file is the app's own, in the data folder; mic.json holds the app copy
    expect(s.engineSettingsPath).toBe(path.join(dir, 'mic-engine.json'))
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'mic.json'), 'utf8')).settings.preset).toBe('Loud')
  })

  it('hands the engine its own settings file with --settings, written from mic.json', async () => {
    const { s, dir } = service()
    await s.set({ target: -12 })
    await s.start()
    const engineFile = JSON.parse(fs.readFileSync(path.join(dir, 'mic-engine.json'), 'utf8'))
    expect(engineFile).toMatchObject({ target: -12, preset: 'Custom' })
    expect(engineFile.target).toBe(-12)
  })

  it('imports a micboost file into mic.json and sends it to a running engine', async () => {
    const { s, dir } = service()
    await s.start()
    const src = path.join(dir, 'micboost-copy.json')
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'micboost-settings.json'), src)
    const r = await s.importFrom(src)
    expect(r).toMatchObject({ path: src, imported: 22 })
    await waitFor(() => s.snapshot().settings.preset === 'Natural', 3000, 'preset restored')
    const snap = s.snapshot()
    expect(snap.settings).toMatchObject({ target: -16, call_safe: true, gate_range: 12 })
    expect(snap.app.importPath).toBe(src)
  })

  it('reports a missing engine file with where it looked', async () => {
    const { s } = service({}, null)
    await expect(s.start()).rejects.toThrow('micboost-engine.exe) was not found')
    expect(s.snapshot().status.error).toContain('Looked in')
  })

  it('autoStart does nothing unless the option is on', async () => {
    const off = service()
    off.s.autoStart()
    await new Promise((r) => setTimeout(r, 150))
    expect(off.s.snapshot().status.phase).toBe('idle')
    const on = service()
    on.s.saveApp({ startProcessing: true })
    on.s.autoStart()
    await waitFor(() => on.s.snapshot().status.running, 5000, 'running')
  })

  // The fake engine with --input-after: the headset microphone is not there at first (its dongle is elsewhere).
  const pluggedInLater = (ms: number) => (spec: LaunchSpec): EngineChild =>
    spawn(spec.command, [spec.args[0] as string, '--input-after', String(ms), ...spec.args.slice(1)], {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: spec.env
    }) as unknown as EngineChild

  it('autoStart waits for a microphone that is plugged in later and starts when it is there', async () => {
    const { s, logs } = service({ spawn: pluggedInLater(1500), autoStartRetryMs: 100 })
    s.saveApp({ startProcessing: true })
    s.autoStart()
    await waitFor(() => logs.some((l) => l.includes('not plugged in yet')), 5000, 'the wait for the microphone')
    expect(s.snapshot().status.running).toBe(false)
    expect(s.snapshot().status.error).toContain('not found among input devices')
    await waitFor(() => s.snapshot().status.running, 8000, 'running once the microphone is there')
    await waitFor(() => s.snapshot().status.error === null, 3000, 'the error to clear')
    expect(logs.filter((l) => l.includes('not plugged in yet'))).toHaveLength(1) // said once, not on every look
    expect(logs.some((l) => l.includes('the devices are there now'))).toBe(true)
  })

  it('Stop ends the wait for a microphone that is not there', async () => {
    const { s, logs } = service({ spawn: pluggedInLater(800), autoStartRetryMs: 100 })
    s.saveApp({ startProcessing: true })
    s.autoStart()
    await waitFor(() => logs.some((l) => l.includes('not plugged in yet')), 5000, 'the wait for the microphone')
    await s.stop()
    await new Promise((r) => setTimeout(r, 1500)) // well past the moment the microphone appears
    expect(s.snapshot().status.running).toBe(false)
    expect(logs.some((l) => l.includes('the devices are there now'))).toBe(false)
  })

  it('refuses a script engine outside safe mode', async () => {
    const { s } = service({ safeMode: false, exists: () => true, hashFile: () => Promise.resolve(KNOWN_ENGINE_SHA256) })
    await expect(s.start()).rejects.toThrow('is a script')
  })
})

describe('tray menu entries', () => {
  const base: MicTrayState = {
    status: { phase: 'ready', running: false, conflict: null, safeMode: false, engine: { path: 'C:\\e.exe', source: 'dist', tried: [] }, error: null },
    preset: 'Clear'
  }
  const noop = (): void => undefined
  const actions = { start: noop, stop: noop, setPreset: noop }

  it('offers Start when idle and Stop when running', () => {
    const idle = buildMicTrayItems(base, actions)
    expect(idle[1]).toMatchObject({ label: 'Start microphone processing', enabled: true })
    const run = buildMicTrayItems({ ...base, status: { ...base.status, running: true } }, actions)
    expect(run[1]).toMatchObject({ label: 'Stop microphone processing', enabled: true })
    expect(micTrayLabel({ ...base, status: { ...base.status, running: true } })).toBe('Microphone: processing (Clear)')
  })

  it('lists the five presets as radio items with the current one checked', () => {
    const sub = buildMicTrayItems({ ...base, preset: 'Loud' }, actions)[2]?.submenu
    if (!Array.isArray(sub)) throw new Error('no submenu')
    expect(sub.map((i) => i.label)).toEqual(['Natural', 'Clear', 'Loud', 'Broadcast', 'Max'])
    expect(sub.filter((i) => i.checked).map((i) => i.label)).toEqual(['Loud'])
    expect(sub.every((i) => i.type === 'radio')).toBe(true)
  })

  it('calls the actions', () => {
    const calls: string[] = []
    const items = buildMicTrayItems(base, { start: () => calls.push('start'), stop: () => calls.push('stop'), setPreset: (n) => calls.push(`preset:${n}`) })
    ;(items[1]?.click as () => void)()
    const sub = items[2]?.submenu
    if (!Array.isArray(sub)) throw new Error('no submenu')
    ;(sub[4]?.click as () => void)()
    expect(calls).toEqual(['start', 'preset:Max'])
  })

  it('disables Start for a conflict, a missing engine and a busy engine', () => {
    const conflict = { ...base, status: { ...base.status, conflict: { processes: [{ pid: 1, name: 'micboost.exe', path: null }] } } }
    expect(buildMicTrayItems(conflict, actions)[1]?.enabled).toBe(false)
    expect(micTrayLabel(conflict)).toBe('Microphone: micboost.exe is running')
    expect(buildMicTrayItems({ ...conflict, status: { ...conflict.status, safeMode: true } }, actions)[1]?.enabled).toBe(true)
    expect(buildMicTrayItems({ ...base, status: { ...base.status, engine: { path: null, source: null, tried: [] } } }, actions)[1]?.enabled).toBe(false)
    expect(buildMicTrayItems({ ...base, status: { ...base.status, phase: 'starting' } }, actions)[1]?.enabled).toBe(false)
    expect(micTrayLabel({ ...base, status: { ...base.status, phase: 'failed' } })).toContain('failed')
  })
})
