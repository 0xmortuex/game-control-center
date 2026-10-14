import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOOST2_SESSION_FILE, PRESETS, advancedSessionSchema, type AdvancedSession, type GameAdvancedConfig, type TweakId } from '../src/shared/boost2'
import { applyAdvanced, restoreAdvanced } from '../src/main/boost2/executor'
import { buildAdvancedPlan } from '../src/main/boost2/logic'
import { AdvancedBoostService } from '../src/main/boost2/service'
import { FakeSystem, SCHEME } from './boost2-fakes'

const GAME = { id: 'shooter', name: 'Shooter', exe: 'Shooter.exe' }
let dir: string
let sys: FakeSystem

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-boost2-test-'))
  sys = new FakeSystem()
  sys.addProc({ pid: 200, name: 'Shooter.exe', path: 'D:\\Games\\Shooter\\Shooter.exe', priority: 'high' })
  sys.addProc({ pid: 300, name: 'chrome.exe', priority: 'normal', controlMask: 1, stateMask: 0 })
  sys.addProc({ pid: 301, name: 'spotify.exe', priority: 'aboveNormal' })
  sys.registry.set('gameDvrEnabled|', 1)
  sys.registry.set('autoGameMode|', 0)
  sys.registry.set('compatLayer|D:\\Games\\Shooter\\Shooter.exe', '~ HIGHDPIAWARE')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

function service(over: { running?: boolean } = {}): AdvancedBoostService {
  return new AdvancedBoostService({
    dataDir: dir,
    ops: sys.ops(),
    reader: sys.reader(),
    games: () => [GAME],
    ownPids: new Set([999]),
    runningPids: () => (over.running === false ? [] : [200]),
    helperConnected: () => true,
    changed: () => undefined
  })
}

const ALL: TweakId[] = [...(PRESETS[2]?.tweaks ?? []), 'bg.trimWorkingSet', 'timer.resolution']

async function planAll(): Promise<ReturnType<typeof buildAdvancedPlan>> {
  sys.hybrid = { hybrid: true, reliable: true, pCoreIds: [256, 258], pCores: 2, eCores: 2, note: '' }
  const cfg: GameAdvancedConfig = { tweaks: ALL, backgroundApps: ['chrome.exe', 'spotify.exe'], auto: false, exePath: null }
  const procs = await sys.reader().processes()
  return buildAdvancedPlan(GAME, cfg, {
    procs,
    ownPids: new Set([999]),
    activeScheme: SCHEME,
    power: { minProcessorState: { ac: 5 }, usbSelectiveSuspend: { ac: 1 }, pcieLinkState: { ac: 2 } },
    registry: {
      gameDvrEnabled: { present: true, type: 'REG_DWORD', data: 1 },
      appCaptureEnabled: { present: false },
      autoGameMode: { present: true, type: 'REG_DWORD', data: 0 }
    },
    layer: { value: '~ HIGHDPIAWARE' },
    hybrid: sys.hybrid
  })
}

function snapshotOfSystem(): string {
  return JSON.stringify({
    procs: [...sys.procs.values()].map((p) => [p.pid, p.controlMask, p.stateMask, p.priority, p.cpuSets]),
    power: [...sys.power.entries()].sort(),
    registry: [...sys.registry.entries()].sort(),
    timer: sys.timerRequested
  })
}

describe('apply and restore with a fake backend', () => {
  it('changes every tweak and puts every value back exactly', async () => {
    const before = snapshotOfSystem()
    const plan = await planAll()
    expect(plan.steps.length).toBeGreaterThan(8)
    const saved: AdvancedSession[] = []
    const session = await applyAdvanced(plan, sys.ops(), (s) => saved.push(structuredClone(s)))
    expect(session.errors).toEqual([])
    expect(snapshotOfSystem()).not.toBe(before)
    expect(sys.power.get(`${SCHEME}|minProcessorState`)).toBe(100)
    expect(sys.power.get(`${SCHEME}|usbSelectiveSuspend`)).toBe(0)
    expect(sys.procs.get(200)?.controlMask).toBe(1)
    expect(sys.procs.get(200)?.stateMask).toBe(0) // efficiency mode forced off
    expect(sys.procs.get(300)?.stateMask).toBe(1) // chrome in EcoQoS
    expect(sys.procs.get(300)?.priority).toBe('belowNormal')
    expect(sys.procs.get(200)?.cpuSets).toEqual([256, 258])
    expect(sys.registry.get('gameDvrEnabled|')).toBe(0)
    expect(sys.registry.get('autoGameMode|')).toBe(1)
    expect(sys.registry.get('compatLayer|D:\\Games\\Shooter\\Shooter.exe')).toBe('~ HIGHDPIAWARE DISABLEDXMAXIMIZEDWINDOWEDMODE')
    expect(sys.timerRequested).toBe(true)
    expect(sys.trimmed.sort()).toEqual([300, 301])
    // every persisted record is valid and the snapshot is on disk before the change
    for (const s of saved) expect(advancedSessionSchema.safeParse(s).success).toBe(true)

    const r = await restoreAdvanced(session, sys.ops(), { includePersistent: true })
    expect(r.errors).toEqual([])
    expect(r.failed).toEqual([])
    expect(snapshotOfSystem()).toBe(before)
  })

  it('leaves the persistent fullscreen flag on a normal restore, and removes it on "restore everything"', async () => {
    const plan = await planAll()
    const session = await applyAdvanced(plan, sys.ops(), () => undefined)
    const r = await restoreAdvanced(session, sys.ops(), { includePersistent: false })
    expect(r.kept.map((i) => i.tweak)).toEqual(['game.fullscreenOptOff'])
    expect(sys.registry.get('compatLayer|D:\\Games\\Shooter\\Shooter.exe')).toBe('~ HIGHDPIAWARE DISABLEDXMAXIMIZEDWINDOWEDMODE')
    const rest = await restoreAdvanced({ ...session, items: r.kept }, sys.ops(), { includePersistent: true })
    expect(rest.errors).toEqual([])
    expect(sys.registry.get('compatLayer|D:\\Games\\Shooter\\Shooter.exe')).toBe('~ HIGHDPIAWARE')
  })

  it('removes a registry value that was absent before', async () => {
    sys.registry.delete('autoGameMode|')
    sys.registry.set('gameDvrEnabled|', 1)
    const plan = await planAll()
    const session = await applyAdvanced({ ...plan, steps: plan.steps.filter((s) => s.tweak === 'capture.gameDvrOff') }, sys.ops(), () => undefined)
    expect(sys.registry.get('appCaptureEnabled|')).toBe(0)
    await restoreAdvanced(session, sys.ops(), { includePersistent: true })
    expect(sys.registry.has('appCaptureEnabled|')).toBe(false)
    expect(sys.registry.get('gameDvrEnabled|')).toBe(1)
  })

  it('a step whose current value cannot be read is not changed', async () => {
    const plan = await planAll()
    sys.failOn = (op) => op === 'getThrottle 300'
    const before300 = JSON.stringify(sys.procs.get(300))
    const session = await applyAdvanced(plan, sys.ops(), () => undefined)
    expect(session.errors.join('\n')).toMatch(/could not read the current value first, so nothing was changed/)
    expect(JSON.stringify(sys.procs.get(300))).toBe(before300.replace('"priority":"normal"', '"priority":"belowNormal"'))
  })

  it('a failing change is undone at once and reported; the other steps still run', async () => {
    const plan = await planAll()
    sys.failOn = (op) => op === 'setPower usbSelectiveSuspend 0'
    const session = await applyAdvanced(plan, sys.ops(), () => undefined)
    expect(session.errors.join('\n')).toMatch(/injected failure: setPower usbSelectiveSuspend 0/)
    expect(sys.power.get(`${SCHEME}|usbSelectiveSuspend`)).toBe(1)
    expect(sys.power.get(`${SCHEME}|minProcessorState`)).toBe(100)
  })

  it('restore failing midway: every other step is still restored and the failed one stays on record', async () => {
    const before = snapshotOfSystem()
    const plan = await planAll()
    const session = await applyAdvanced(plan, sys.ops(), () => undefined)
    sys.failOn = (op) => op === 'setPower pcieLinkState 2'
    const r = await restoreAdvanced(session, sys.ops(), { includePersistent: true })
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toMatch(/power setting pcieLinkState/)
    expect(r.failed).toHaveLength(1)
    expect(sys.power.get(`${SCHEME}|pcieLinkState`)).toBe(0) // still changed
    expect(sys.power.get(`${SCHEME}|minProcessorState`)).toBe(5) // others restored
    expect(sys.procs.get(300)?.priority).toBe('normal')
    // a later retry finishes the job
    sys.failOn = () => false
    const again = await restoreAdvanced({ ...session, items: r.failed }, sys.ops(), { includePersistent: true })
    expect(again.errors).toEqual([])
    expect(snapshotOfSystem()).toBe(before)
  })

  it('does not touch a PID that now belongs to another program, or a process that is gone', async () => {
    const plan = await planAll()
    const session = await applyAdvanced(plan, sys.ops(), () => undefined)
    const reused = sys.procs.get(300)
    if (!reused) throw new Error('fixture process missing')
    reused.name = 'notepad.exe' // PID reused
    reused.priority = 'high'
    sys.procs.delete(301)
    const r = await restoreAdvanced(session, sys.ops(), { includePersistent: true })
    expect(r.errors).toEqual([])
    expect(r.notes.join('\n')).toMatch(/now belongs to notepad\.exe/)
    expect(r.notes.join('\n')).toMatch(/no longer running/)
    expect(sys.procs.get(300)?.priority).toBe('high') // left alone
  })
})

describe('service: crash recovery and the restore record', () => {
  async function configure(svc: AdvancedBoostService, tweaks: TweakId[]): Promise<void> {
    svc.setConfig('shooter', { tweaks, backgroundApps: ['chrome.exe'] })
  }

  it('applies, then restores when the game exits, and removes the record', async () => {
    const before = snapshotOfSystem()
    const svc = service()
    await configure(svc, ['power.minProcessor', 'game.ecoQosOff', 'bg.ecoQos', 'timer.resolution'])
    await svc.apply('shooter')
    expect(fs.existsSync(path.join(dir, BOOST2_SESSION_FILE))).toBe(true)
    expect(sys.power.get(`${SCHEME}|minProcessorState`)).toBe(100)
    expect(await svc.gameExited(GAME)).toEqual([])
    expect(fs.existsSync(path.join(dir, BOOST2_SESSION_FILE))).toBe(false)
    expect(snapshotOfSystem()).toBe(before)
  })

  it('a crash mid-way: the next start restores from the record (a new service instance)', async () => {
    const before = snapshotOfSystem()
    const svc = service()
    await configure(svc, ['power.minProcessor', 'power.usbSuspendOff', 'bg.ecoQos', 'capture.gameDvrOff'])
    await svc.apply('shooter')
    expect(snapshotOfSystem()).not.toBe(before)
    // the app dies here: nothing is restored, the record is on disk. A new process starts:
    const next = service({ running: false })
    const notes: string[] = []
    const problems: string[] = []
    await next.recoverOnStartup(notes, problems)
    expect(problems).toEqual([])
    expect(notes.join(' ')).toMatch(/restored at the next start/)
    expect(snapshotOfSystem()).toBe(before)
    expect(fs.existsSync(path.join(dir, BOOST2_SESSION_FILE))).toBe(false)
  })

  it('the record is written before each change (crash between snapshot and change is harmless)', async () => {
    const svc = service()
    await configure(svc, ['power.minProcessor'])
    let seenPendingBeforeChange = false
    const ops = sys.ops()
    const realSet = ops.setPowerAc
    ops.setPowerAc = async (...a) => {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, BOOST2_SESSION_FILE), 'utf8')) as AdvancedSession
      seenPendingBeforeChange = rec.items.some((i) => i.status === 'pending' && i.before.kind === 'power' && i.before.ac === 5)
      return realSet(...a)
    }
    const svc2 = new AdvancedBoostService({ dataDir: dir, ops, reader: sys.reader(), games: () => [GAME], ownPids: new Set(), runningPids: () => [200], helperConnected: () => true, changed: () => undefined })
    svc2.setConfig('shooter', { tweaks: ['power.minProcessor'] })
    await svc2.apply('shooter')
    expect(seenPendingBeforeChange).toBe(true)
  })

  it('a restore that fails at exit is kept and retried at the next start; if it fails again it is reported and dropped', async () => {
    const svc = service()
    await configure(svc, ['power.minProcessor', 'power.usbSuspendOff'])
    await svc.apply('shooter')
    sys.failOn = (op) => op.startsWith('setPower usbSelectiveSuspend 1')
    const errs = await svc.gameExited(GAME)
    expect(errs).toHaveLength(1)
    const rec = JSON.parse(fs.readFileSync(path.join(dir, BOOST2_SESSION_FILE), 'utf8')) as AdvancedSession
    expect(rec.items).toHaveLength(1)
    expect(sys.power.get(`${SCHEME}|minProcessorState`)).toBe(5)

    // next start, still failing: reported once, record dropped (no endless retry)
    const next = service({ running: false })
    const notes: string[] = []
    const problems: string[] = []
    await next.recoverOnStartup(notes, problems)
    expect(problems).toHaveLength(1)
    expect(fs.existsSync(path.join(dir, BOOST2_SESSION_FILE))).toBe(false)
  })

  it('a later start with the problem gone finishes the restore', async () => {
    const svc = service()
    await configure(svc, ['power.usbSuspendOff'])
    await svc.apply('shooter')
    sys.failOn = () => true
    await svc.gameExited(GAME)
    sys.failOn = () => false
    const next = service({ running: false })
    const problems: string[] = []
    await next.recoverOnStartup([], problems)
    expect(problems).toEqual([])
    expect(sys.power.get(`${SCHEME}|usbSelectiveSuspend`)).toBe(1)
  })

  it('an unreadable record is an explicit error, not a silent skip', async () => {
    fs.writeFileSync(path.join(dir, BOOST2_SESSION_FILE), '{"nope":')
    const svc = service()
    await expect(svc.recoverOnStartup([], [])).rejects.toThrow(/not valid|not JSON/)
  })

  it('refuses a background app that is not on the allow-list, and refuses to apply when the game is not running', async () => {
    const svc = service({ running: false })
    expect(() => svc.setConfig('shooter', { backgroundApps: ['msmpeng.exe'] })).toThrow(/fixed list/)
    svc.setConfig('shooter', { tweaks: ['power.minProcessor'] })
    await expect(svc.apply('shooter')).rejects.toThrow(/is not running/)
  })

  it('refuses a second application while one is on', async () => {
    const svc = service()
    svc.setConfig('shooter', { tweaks: ['power.minProcessor'] })
    await svc.apply('shooter')
    await expect(svc.apply('shooter')).rejects.toThrow(/already on/)
    const r = await svc.restoreNow()
    expect(r.errors).toEqual([])
  })

  it('auto-apply happens only when the owner turned it on', async () => {
    const svc = service()
    svc.setConfig('shooter', { tweaks: ['power.minProcessor'] })
    await svc.gameStarted(GAME)
    expect(sys.power.get(`${SCHEME}|minProcessorState`)).toBe(5)
    svc.setConfig('shooter', { auto: true })
    await svc.gameStarted(GAME)
    expect(sys.power.get(`${SCHEME}|minProcessorState`)).toBe(100)
  })

  it('the snapshot shows current, applied and read-only rows', async () => {
    const svc = service()
    svc.setConfig('shooter', { preset: 'safe' })
    const s0 = await svc.snapshot('shooter')
    expect(s0.matchedPreset).toBe('safe')
    expect(s0.rows.find((r) => r.tweak === 'power.minProcessor')?.current).toBe('5%')
    await svc.apply('shooter')
    const s1 = await svc.snapshot('shooter')
    expect(s1.session?.active).toBe(true)
    expect(s1.rows.find((r) => r.tweak === 'power.minProcessor')?.applied).toMatchObject({ before: '5%', after: '100%' })
  })
})

describe('a protected program that refuses a change', () => {
  it('is a plain skip, not a problem, and nothing is left on record for it', async () => {
    const plan = await planAll()
    const ops = sys.ops()
    ops.setThrottle = (pid) => {
      if (pid === 200) return Promise.reject(new Error('SetProcessInformation(200) failed (Win32 error 5)'))
      return sys.ops().setThrottle(pid, 1, 1)
    }
    const denied: string[] = []
    const session = await applyAdvanced(plan, ops, () => undefined, () => new Date(), null, (n) => denied.push(n))
    expect(session.errors.join(' ')).not.toMatch(/Win32 error 5/)
    expect(session.notes?.join(' ')).toMatch(/Windows does not allow changing the power mode of Shooter\.exe; it is protected by its anti-cheat\. Nothing was changed\./)
    expect(denied).toContain('Shooter.exe')
    expect(session.items.some((i) => i.spec.kind === 'throttle' && i.spec.pid === 200)).toBe(false)
  })

  it('other failures on a game process are still problems', async () => {
    const plan = await planAll()
    const ops = sys.ops()
    ops.setThrottle = (pid) => (pid === 200 ? Promise.reject(new Error('the disk is on fire')) : Promise.resolve())
    const session = await applyAdvanced(plan, ops, () => undefined)
    expect(session.errors.join(' ')).toMatch(/disk is on fire/)
  })

  it('the next preview warns up front and drops the steps for that program', async () => {
    const failing = new FakeSystem()
    failing.procs = sys.procs
    const realOps = failing.ops()
    realOps.setThrottle = (pid) => (pid === 200 ? Promise.reject(new Error('Access is denied')) : Promise.resolve())
    const s2 = new AdvancedBoostService({
      dataDir: dir,
      ops: realOps,
      reader: sys.reader(),
      games: () => [GAME],
      ownPids: new Set([999]),
      runningPids: () => [200],
      helperConnected: () => true,
      changed: () => undefined
    })
    s2.setConfig('shooter', { tweaks: ['game.ecoQosOff'] as TweakId[] })
    const first = await s2.preview('shooter')
    expect(first.steps.some((s) => s.spec.kind === 'throttle' && s.spec.name === 'Shooter.exe')).toBe(true)
    await s2.apply('shooter').catch(() => undefined)
    const second = await s2.preview('shooter')
    expect(second.steps.some((s) => s.spec.kind === 'throttle' && s.spec.name === 'Shooter.exe')).toBe(false)
    expect(second.skipped.map((k) => k.reason).join(' ')).toMatch(/protected by its anti-cheat/)
  })
})

describe('the fullscreen flag only ever targets the exe of its own game', () => {
  const ROBLOX = 'C:\\Users\\USER\\AppData\\Local\\Roblox\\Versions\\version-abc\\RobloxPlayerBeta.exe'
  const cfg = (exePath: string | null): GameAdvancedConfig => ({ tweaks: ['game.fullscreenOptOff'], backgroundApps: [], auto: false, exePath })
  const env = (procs: Awaited<ReturnType<ReturnType<FakeSystem['reader']>['processes']>>) => ({
    procs,
    ownPids: new Set<number>([999]),
    activeScheme: SCHEME,
    power: {},
    registry: {},
    layer: { value: null },
    hybrid: sys.hybrid
  })

  it('a saved path of another game is not used, and the reason is plain', () => {
    const plan = buildAdvancedPlan(GAME, cfg(ROBLOX), env([]))
    expect(plan.steps).toEqual([])
    expect(plan.skipped.map((s) => s.reason).join(' ')).toMatch(/robloxplayerbeta\.exe\) is not Shooter\.exe/)
  })

  it('even with the game running, only the running Shooter.exe path is used', async () => {
    const plan = buildAdvancedPlan(GAME, cfg(ROBLOX), env(await sys.reader().processes()))
    expect(plan.steps).toHaveLength(1)
    expect(plan.steps[0]?.spec).toMatchObject({ kind: 'registry', target: 'compatLayer', valueName: 'D:\\Games\\Shooter\\Shooter.exe' })
  })

  it('a saved path whose file name is the game exe is used when the game is not running', () => {
    const plan = buildAdvancedPlan(GAME, cfg('D:\\Games\\Shooter\\Shooter.exe'), env([]))
    expect(plan.steps).toHaveLength(1)
  })

  it('a stored record that targets another game\'s exe is put back at the next start and reported once', async () => {
    sys.registry.set(`compatLayer|${ROBLOX}`, '~ DISABLEDXMAXIMIZEDWINDOWEDMODE')
    const record: AdvancedSession = {
      gameId: 'shooter',
      gameName: 'Shooter',
      startedAt: '2026-10-10T10:00:00.000Z',
      errors: [],
      items: [
        {
          seq: 0,
          tweak: 'game.fullscreenOptOff',
          persistent: true,
          status: 'applied',
          spec: { kind: 'registry', target: 'compatLayer', valueName: ROBLOX, data: '~ DISABLEDXMAXIMIZEDWINDOWEDMODE' },
          before: { kind: 'registry', present: false, data: null }
        }
      ]
    }
    fs.writeFileSync(path.join(dir, BOOST2_SESSION_FILE), JSON.stringify(record))
    const notes: string[] = []
    const problems: string[] = []
    await service({ running: false }).recoverOnStartup(notes, problems)
    expect(problems).toEqual([])
    expect(sys.registry.has(`compatLayer|${ROBLOX}`)).toBe(false)
    expect(notes.filter((n) => /did not belong to Shooter/.test(n))).toHaveLength(1)
    expect(fs.existsSync(path.join(dir, BOOST2_SESSION_FILE))).toBe(false)
    const again: string[] = []
    await service({ running: false }).recoverOnStartup(again, [])
    expect(again).toEqual([])
  })

  it('a stored record for its own exe is left alone', async () => {
    const own = 'D:\\Games\\Shooter\\Shooter.exe'
    const svc = service()
    await svc.setConfig('shooter', { tweaks: ['game.fullscreenOptOff'] })
    await svc.apply('shooter')
    expect(sys.registry.get(`compatLayer|${own}`)).toMatch(/DISABLEDXMAXIMIZEDWINDOWEDMODE/)
    const notes: string[] = []
    await service({ running: false }).recoverOnStartup(notes, [])
    expect(sys.registry.get(`compatLayer|${own}`)).toMatch(/DISABLEDXMAXIMIZEDWINDOWEDMODE/)
    expect(notes.join(' ')).not.toMatch(/did not belong/)
  })
})
