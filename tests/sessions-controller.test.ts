/**
 * The controller feeding the session history: what was on, whether it was restored, a game
 * that exits with a failing restore, two games, weak names, quitting, and the next start after a crash.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppController, type ControllerUi } from '../src/main/controller'
import { BypassManager } from '../src/main/bypass/manager'
import { GammaController, type GammaRestoreFile } from '../src/main/gamma/controller'
import { HelperConnection } from '../src/main/helper/connection'
import { PingMonitor } from '../src/main/network/monitor'
import { SessionsService } from '../src/main/sessions/service'
import { DataStore, upsertGame } from '../src/main/store'
import { buildRamp, GAMMA_PRESETS, identityRamp, rampToArray } from '../src/shared/gamma-curve'
import { BOOST_SESSION_FILE } from '../src/shared/app'
import type { BoostOps, BoostSession, PriorityLevel } from '../src/main/boost/executor'
import type { HelperCommand, HelperResults } from '../src/main/helper/protocol'
import type { ProcessInfo } from '../src/main/processes/list'
import type { Scheduler } from '../src/main/processes/watcher'
import { legacyDefaultData } from './legacy-data'

const MIN = 60_000
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const noopScheduler: Scheduler = { setInterval: () => 1, clearInterval: () => undefined }

interface Opts {
  autoBoost?: boolean
  gammaFails?: boolean
  stopFails?: boolean
  /** true = a shared name seen inside the game folder; 'outside' = seen somewhere else. */
  weak?: boolean | 'outside'
  dir?: string
  preGamma?: boolean
  preSession?: BoostSession
  startAt?: number
}

function setup(o: Opts = {}) {
  const dir = o.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-sesctl-'))
  if (!o.dir) dirs.push(dir)
  const store = DataStore.open(path.join(dir, 'data.json'), () => legacyDefaultData())
  const base = store.get().games[0]
  if (!base) throw new Error('no default game')
  store.update((d) => {
    let next = upsertGame(d, { ...base, gammaPreset: 'light', overlay: false, boost: { ...base.boost, enabled: true, auto: o.autoBoost ?? false, closeApps: ['Discord.exe'], powerPlan: 'none', raisePriority: false } })
    next = upsertGame(next, { ...base, id: 'cs2', name: 'Counter-Strike 2', exe: 'cs2.exe', bypassProfileId: null, gammaPreset: 'off', boost: { ...base.boost, enabled: false } })
    return next
  })
  if (o.preSession) fs.writeFileSync(path.join(dir, BOOST_SESSION_FILE), JSON.stringify(o.preSession))

  let now = o.startAt ?? Date.parse('2026-10-13T18:00:00.000Z')
  let seq = 0
  let processes: ProcessInfo[] = [{ name: 'Discord.exe', pid: 200 }]
  const request = (async (cmd: HelperCommand) => {
    if (cmd.type === 'winws.start') return { pid: 5000 }
    if (cmd.type === 'winws.stop' && o.stopFails) throw new Error('winws would not stop')
    return { stopped: true }
  }) as <C extends HelperCommand>(c: C) => Promise<HelperResults[C['type']]>
  let ramp = o.preGamma ? buildRamp(GAMMA_PRESETS.strong) : identityRamp()
  let gammaFile: GammaRestoreFile | null = o.preGamma ? { ramp: rampToArray(identityRamp()), savedAt: '' } : null
  let gammaWrites = 0
  const gamma = new GammaController(
    {
      read: () => ramp,
      write: (r) => {
        gammaWrites++
        // The first write (turning gamma on for the game) works; the restore write fails when asked to.
        if (o.gammaFails && gammaWrites > 1) throw new Error('driver refused the ramp')
        ramp = Uint16Array.from(r)
      }
    },
    { load: () => gammaFile, save: (d) => void (gammaFile = d), clear: () => void (gammaFile = null) }
  )
  const boostOps: BoostOps = {
    getProcessPaths: async (pids) => new Map(pids.map((p) => [p, 'C:\\Discord\\Discord.exe'])),
    getPriority: (): PriorityLevel => 'normal',
    setPriority: async () => undefined,
    setPowerPlan: async () => undefined,
    closeProcess: async () => undefined,
    suspendProcess: () => undefined,
    resumeProcess: () => undefined,
    isAlive: () => true,
    launch: async () => undefined
  }
  const ui: ControllerUi = { notify: () => undefined, setOverlayVisible: () => undefined, statusChanged: () => undefined, navigate: () => undefined }
  const helper = new HelperConnection({
    safeMode: true,
    isInstalled: async () => false,
    listen: async () => {
      throw new Error('no')
    },
    writeSession: () => undefined,
    removeSession: () => undefined,
    runTask: async () => undefined,
    logPath: 'C:/test/helper.log'
  })
  const bypass = new BypassManager({ request, profiles: () => ({ profiles: store.get().bypassProfiles, zapretDir: store.get().settings.zapretDir }) })
  const sessions = new SessionsService({
    filePath: path.join(dir, 'sessions.json'),
    safeMode: true,
    now: () => now,
    newId: () => `s-${seq++}`,
    emit: () => undefined,
    chooseExportPath: async () => null
  })
  const ctl = new AppController({
    store,
    dataDir: dir,
    safeMode: true,
    helper,
    bypass,
    gamma,
    boostOps,
    ping: new PingMonitor({ ping: async () => 5, scheduler: noopScheduler }),
    listProcesses: async () => processes,
    weakGuard: o.weak ? { weakReason: () => ({ kind: 'shared', presetIds: ['a', 'b'] }), insideOwnFolder: async () => o.weak !== 'outside' } : undefined,
    listPowerPlans: async () => [{ guid: '381b4222-f694-41f0-9685-ff5bb260df2e', name: 'Balanced', active: true }],
    readDns: async () => [],
    scheduler: noopScheduler,
    ownPids: new Set(),
    sessions,
    ui,
    now: () => new Date(now)
  })
  const tick = async (procs: ProcessInfo[]): Promise<void> => {
    processes = procs
    await ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
  }
  return {
    ctl,
    sessions,
    dir,
    tick,
    advance: (ms: number) => void (now += ms),
    discord: { name: 'Discord.exe', pid: 200 } as ProcessInfo,
    roblox: { name: 'RobloxPlayerBeta.exe', pid: 100 } as ProcessInfo,
    cs2: { name: 'cs2.exe', pid: 300 } as ProcessInfo
  }
}

describe('recording a game', () => {
  it('records the game, how long it ran, what was on and that it was restored cleanly', async () => {
    const t = setup({ autoBoost: true })
    await t.ctl.init()
    await t.tick([t.discord, t.roblox])
    expect(t.sessions.snapshot().active.map((a) => a.gameId)).toEqual(['roblox'])
    t.advance(45 * MIN)
    await t.tick([t.discord])
    const [rec] = t.sessions.snapshot().sessions
    expect(rec).toMatchObject({ gameId: 'roblox', gameName: 'Roblox', durationMs: 45 * MIN, restore: 'clean', endReason: 'game-exited', problems: [] })
    expect(rec?.applied).toEqual({ bypass: { profileName: 'Roblox (owner preset)', byGame: true }, boost: true, gamma: 'light', crosshair: false, overlay: false })
    expect(t.sessions.snapshot().active).toEqual([])
  })

  it('a boost the owner has not approved is not recorded as applied', async () => {
    const t = setup({ autoBoost: false })
    await t.ctl.init()
    await t.tick([t.discord, t.roblox])
    t.advance(MIN)
    await t.tick([t.discord])
    expect(t.sessions.snapshot().sessions[0]?.applied.boost).toBe(false)
  })

  it('a restore step that fails makes the record "problems" with the reason, and the app reports it too', async () => {
    const t = setup({ gammaFails: true })
    await t.ctl.init()
    await t.tick([t.roblox])
    t.advance(MIN)
    await t.tick([])
    const [rec] = t.sessions.snapshot().sessions
    expect(rec).toMatchObject({ restore: 'problems' })
    expect(rec?.problems.join(' ')).toMatch(/gamma: .*driver refused the ramp/)
    expect(t.ctl.getStatus().lastError).toMatch(/Restore gamma after Roblox/)
  })

  it('a bypass that will not stop is recorded as a problem', async () => {
    const t = setup({ stopFails: true })
    await t.ctl.init()
    await t.tick([t.roblox])
    t.advance(MIN)
    await t.tick([])
    expect(t.sessions.snapshot().sessions[0]?.problems.join(' ')).toMatch(/bypass: .*would not stop/)
  })

  it('two games at once are two sessions with their own lengths', async () => {
    const t = setup()
    await t.ctl.init()
    await t.tick([t.roblox])
    t.advance(10 * MIN)
    await t.tick([t.roblox, t.cs2])
    t.advance(5 * MIN)
    await t.tick([t.cs2]) // Roblox exits after 15 minutes
    t.advance(20 * MIN)
    await t.tick([])
    const byGame = Object.fromEntries(t.sessions.snapshot().sessions.map((s) => [s.gameId, s.durationMs]))
    expect(byGame).toEqual({ roblox: 15 * MIN, cs2: 25 * MIN })
  })

  it('a program with a shared name that was recognised in the game folder is counted, with nothing applied', async () => {
    const t = setup({ weak: true, autoBoost: true })
    await t.ctl.init()
    await t.tick([t.roblox])
    t.advance(8 * MIN)
    await t.tick([])
    const [rec] = t.sessions.snapshot().sessions
    expect(rec).toMatchObject({ gameId: 'roblox', durationMs: 8 * MIN, restore: 'clean' })
    expect(rec?.applied).toEqual({ bypass: null, boost: false, gamma: null, crosshair: false, overlay: false })
  })

  it('a shared name that is NOT in the game folder is not a session at all', async () => {
    const t = setup({ weak: 'outside' })
    await t.ctl.init()
    await t.tick([t.roblox])
    expect(t.sessions.snapshot().active).toEqual([])
    t.advance(MIN)
    await t.tick([])
    expect(t.sessions.snapshot().sessions).toEqual([])
  })

  it('quitting the app ends the running game after the restore', async () => {
    const t = setup()
    await t.ctl.init()
    await t.tick([t.roblox])
    t.advance(4 * MIN)
    const problems = await t.ctl.shutdown()
    expect(problems).toEqual([])
    expect(t.sessions.snapshot().sessions[0]).toMatchObject({ endReason: 'app-quit', restore: 'clean', durationMs: 4 * MIN })
  })
})

describe('a crash and the next start', () => {
  it('a game left open in sessions.json is closed as recovered, and says what the start put back', async () => {
    const first = setup({ autoBoost: false })
    await first.ctl.init()
    await first.tick([first.roblox]) // gamma is now on for the game
    first.advance(20 * MIN)
    first.sessions.tick() // heartbeat; then the process dies
    // The next run: the gamma restore file and the open session are both still there.
    const dir = first.dir
    const second = setup({ dir, preGamma: true, startAt: Date.parse('2026-10-13T19:00:00.000Z') })
    await second.ctl.init()
    const snap = second.sessions.snapshot()
    expect(snap.active).toEqual([])
    expect(snap.sessions[0]).toMatchObject({ gameId: 'roblox', restore: 'recovered', endReason: 'recovered', durationMs: 20 * MIN })
    expect(snap.sessions[0]?.notes).toContain('The screen gamma was put back at the next start.')
  })
})
