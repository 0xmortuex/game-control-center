/**
 * Game start/exit orchestration with every system call faked:
 * bypass auto-start/stop, gamma per game, boost prompt/auto + restore,
 * crash leftovers restored at startup, and full undo on shutdown.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppController, type ControllerUi, type SessionHooks, type WeakGuard } from '../src/main/controller'
import { CrosshairService } from '../src/main/crosshair/service'
import { BypassManager } from '../src/main/bypass/manager'
import { GammaController, type GammaRestoreFile } from '../src/main/gamma/controller'
import { HelperConnection } from '../src/main/helper/connection'
import { PingMonitor } from '../src/main/network/monitor'
import { DataStore, removeGame, upsertGame } from '../src/main/store'
import { identityRamp, buildRamp, GAMMA_PRESETS, rampToArray } from '../src/shared/gamma-curve'
import { BOOST_SESSION_FILE } from '../src/shared/app'
import type { BoostOps, BoostSession, PriorityLevel } from '../src/main/boost/executor'
import type { HelperCommand, HelperResults } from '../src/main/helper/protocol'
import type { ProcessInfo } from '../src/main/processes/list'
import type { Scheduler } from '../src/main/processes/watcher'
import type { WeakReason } from '../src/shared/weak-names'
import { legacyDefaultData } from './legacy-data'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const noopScheduler: Scheduler = { setInterval: () => 1, clearInterval: () => undefined }

function setup(opts: { autoBoost?: boolean; preSession?: BoostSession; preGamma?: boolean; weakGuard?: WeakGuard; crosshair?: { show: boolean; failWith?: string }; sessions?: SessionHooks } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-ctl-'))
  dirs.push(dir)
  const store = DataStore.open(path.join(dir, 'data.json'), () => legacyDefaultData())
  const base = store.get().games[0]
  if (!base) throw new Error('no default game')
  store.update((d) =>
    upsertGame(d, {
      ...base,
      gammaPreset: 'light',
      overlay: false,
      ...(opts.crosshair ? { crosshair: { presetId: 'stock-ring-white', show: opts.crosshair.show } } : {}),
      boost: { ...base.boost, enabled: true, auto: opts.autoBoost ?? false, closeApps: ['Discord.exe'], powerPlan: 'none', raisePriority: false }
    })
  )
  if (opts.preSession) fs.writeFileSync(path.join(dir, BOOST_SESSION_FILE), JSON.stringify(opts.preSession))

  const log: string[] = []
  let processes: ProcessInfo[] = [{ name: 'Discord.exe', pid: 200 }]
  const helperCalls: HelperCommand[] = []
  const request = (async (cmd: HelperCommand) => {
    helperCalls.push(cmd)
    if (cmd.type === 'winws.start') return { pid: 5000 }
    return { stopped: true }
  }) as <C extends HelperCommand>(c: C) => Promise<HelperResults[C['type']]>

  let ramp = opts.preGamma ? buildRamp(GAMMA_PRESETS.strong) : identityRamp()
  let gammaFile: GammaRestoreFile | null = opts.preGamma ? { ramp: rampToArray(identityRamp()), savedAt: '' } : null
  const gamma = new GammaController(
    { read: () => ramp, write: (r) => void (ramp = Uint16Array.from(r)) },
    { load: () => gammaFile, save: (d) => void (gammaFile = d), clear: () => void (gammaFile = null) }
  )
  const boostOps: BoostOps = {
    getProcessPaths: async (pids) => new Map(pids.map((p) => [p, 'C:\\Discord\\Discord.exe'])),
    getPriority: (): PriorityLevel => 'normal',
    setPriority: async (pid, l) => void log.push(`priority ${pid} ${l}`),
    setPowerPlan: async (g) => void log.push(`plan ${g}`),
    closeProcess: async (pid) => void log.push(`close ${pid}`),
    suspendProcess: (pid) => void log.push(`suspend ${pid}`),
    resumeProcess: (pid) => void log.push(`resume ${pid}`),
    isAlive: () => true,
    launch: async (p) => void log.push(`launch ${p}`)
  }
  const ui: ControllerUi & { notes: string[]; overlay: boolean[] } = {
    notes: [],
    overlay: [],
    notify(title) {
      this.notes.push(title)
    },
    setOverlayVisible(v) {
      this.overlay.push(v)
    },
    statusChanged: () => undefined,
    navigate: () => undefined
  }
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
  const crosshairLog: string[] = []
  const crosshairService = new CrosshairService({
    data: () => store.get(),
    driver: {
      show: (spec) => {
        if (opts.crosshair?.failWith) throw new Error(opts.crosshair.failWith)
        crosshairLog.push(`show ${spec.style}`)
      },
      hide: () => void crosshairLog.push('hide'),
      destroy: () => void crosshairLog.push('destroy')
    },
    displays: {
      list: () => [{ id: 1, label: 'Display 1', primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }],
      gameWindowDip: () => null
    },
    scheduler: noopScheduler,
    reportError: (m) => void crosshairLog.push(`error ${m}`),
    changed: () => undefined,
    runningPids: () => []
  })
  const ctl = new AppController({
    crosshair: opts.crosshair ? crosshairService : undefined,
    store,
    dataDir: dir,
    safeMode: true,
    helper,
    bypass,
    gamma,
    boostOps,
    ping: new PingMonitor({ ping: async () => 5, scheduler: noopScheduler }),
    listProcesses: async () => processes,
    weakGuard: opts.weakGuard,
    sessions: opts.sessions,
    listPowerPlans: async () => [{ guid: '381b4222-f694-41f0-9685-ff5bb260df2e', name: 'Balanced', active: true }],
    readDns: async () => [],
    scheduler: noopScheduler,
    ownPids: new Set(),
    ui
  })
  return {
    ctl,
    store,
    crosshairLog,
    log,
    ui,
    helperCalls,
    dir,
    gammaRamp: () => ramp,
    setProcesses: (p: ProcessInfo[]) => {
      processes = p
    }
  }
}

describe('weak (shared or generic) program names', () => {
  const sharedReason: WeakReason = { kind: 'shared', presetIds: ['a', 'b'] }
  const guard = (inside: boolean | Error): WeakGuard => ({
    weakReason: () => sharedReason,
    insideOwnFolder: async () => {
      if (inside instanceof Error) throw inside
      return inside
    }
  })
  const start = async (t: ReturnType<typeof setup>): Promise<void> => {
    await t.ctl.init()
    t.setProcesses([{ name: 'Discord.exe', pid: 200 }, { name: 'RobloxPlayerBeta.exe', pid: 100 }])
    await t.ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
  }

  it('outside the game folder the name is not the game: nothing starts, nothing is shown as running', async () => {
    const t = setup({ autoBoost: true, weakGuard: guard(false) })
    await start(t)
    expect(t.helperCalls).toEqual([])
    expect(t.ctl.getStatus().gamma.active).toBe('off')
    expect(t.ctl.getStatus().boost).toMatchObject({ active: null, pendingGameId: null })
    expect(t.ctl.getStatus().runningGames).toEqual([])
    expect(t.ui.notes).toEqual([])
    expect(t.log).toEqual([])
    t.setProcesses([{ name: 'Discord.exe', pid: 200 }])
    await t.ctl.watcher.tick()
    expect(t.log).toEqual([])
  })

  it('inside the game folder it is recognised, flagged weak, and still applies nothing by itself', async () => {
    const t = setup({ autoBoost: true, weakGuard: guard(true) })
    await start(t)
    expect(t.helperCalls).toEqual([])
    expect(t.ctl.getStatus().gamma.active).toBe('off')
    expect(t.ctl.getStatus().boost).toMatchObject({ active: null, pendingGameId: null })
    expect(t.ctl.getStatus().runningGames).toEqual([{ gameId: 'roblox', name: 'Roblox', exe: 'RobloxPlayerBeta.exe', pids: [100], weak: true }])
    expect(t.ui.notes).toEqual(['Roblox was recognised'])
    expect(t.log).toEqual([])
  })

  it('when the process path cannot be read the game is not recognised and the problem is reported', async () => {
    const t = setup({ weakGuard: guard(new Error('access denied')) })
    await start(t)
    expect(t.helperCalls).toEqual([])
    expect(t.ctl.getStatus().runningGames).toEqual([])
    expect(t.ctl.getStatus().lastError).toMatch(/access denied/)
  })

  it('a strong name behaves exactly as before', async () => {
    const t = setup({ weakGuard: { weakReason: () => null, insideOwnFolder: async () => false } })
    await start(t)
    expect(t.helperCalls[0]).toMatchObject({ type: 'winws.start' })
    expect(t.ctl.getStatus().runningGames).toEqual([{ gameId: 'roblox', name: 'Roblox', exe: 'RobloxPlayerBeta.exe', pids: [100] }])
  })
})

describe('crosshair with a game profile', () => {
  const run = async (t: ReturnType<typeof setup>, procs: { name: string; pid: number }[]): Promise<void> => {
    t.setProcesses(procs)
    await t.ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
  }

  it('shows when the game starts, hides when it exits, and the status says so', async () => {
    const t = setup({ crosshair: { show: true } })
    await t.ctl.init()
    await run(t, [{ name: 'RobloxPlayerBeta.exe', pid: 100 }])
    expect(t.crosshairLog).toEqual(['show ring'])
    expect(t.ctl.getStatus().crosshair).toMatchObject({ visible: true, source: 'game', gameName: 'Roblox', presetName: 'Ring, white' })
    await run(t, [])
    expect(t.crosshairLog).toEqual(['show ring', 'hide'])
    expect(t.ctl.getStatus().crosshair.visible).toBe(false)
  })

  it('does nothing when "show when this game runs" is off', async () => {
    const t = setup({ crosshair: { show: false } })
    await t.ctl.init()
    await run(t, [{ name: 'RobloxPlayerBeta.exe', pid: 100 }])
    expect(t.crosshairLog).toEqual([])
    expect(t.ctl.getStatus().crosshair.visible).toBe(false)
  })

  it('never shows for a weak program-name match, even inside the game folder, and says nothing was applied', async () => {
    for (const inside of [true, false]) {
      const t = setup({ crosshair: { show: true }, weakGuard: { weakReason: () => ({ kind: 'generic' }), insideOwnFolder: async () => inside } })
      await t.ctl.init()
      await run(t, [{ name: 'RobloxPlayerBeta.exe', pid: 100 }])
      expect(t.crosshairLog, `inside=${inside}`).toEqual([])
      expect(t.ctl.getStatus().crosshair.visible).toBe(false)
      await run(t, [])
      expect(t.crosshairLog).toEqual([])
    }
  })

  it('a crosshair that cannot be shown is reported in words and the other automatic things still happen', async () => {
    const t = setup({ crosshair: { show: true, failWith: 'GPU process crashed' } })
    await t.ctl.init()
    await run(t, [{ name: 'RobloxPlayerBeta.exe', pid: 100 }])
    expect(t.ctl.getStatus().lastError).toMatch(/Crosshair for Roblox.*GPU process crashed/)
    expect(t.ui.notes).toContain('The crosshair did not show for Roblox')
    expect(t.ctl.getStatus().crosshair).toMatchObject({ visible: false })
    expect(t.ctl.getStatus().crosshair.error).toMatch(/GPU process crashed/)
    expect(t.ctl.getStatus().gamma.active).toBe('light')
    expect(t.helperCalls[0]).toMatchObject({ type: 'winws.start' })
  })

  it('quitting hides and destroys the crosshair window', async () => {
    const t = setup({ crosshair: { show: true } })
    await t.ctl.init()
    await run(t, [{ name: 'RobloxPlayerBeta.exe', pid: 100 }])
    await t.ctl.shutdown()
    expect(t.crosshairLog).toContain('destroy')
    expect(t.ctl.getStatus().crosshair.visible).toBe(false)
  })
})

describe('AppController game start/exit', () => {
  it('on start: auto-starts the bypass, applies gamma, offers the boost; on exit: undoes it all', async () => {
    const t = setup()
    await t.ctl.init()
    t.setProcesses([{ name: 'Discord.exe', pid: 200 }, { name: 'RobloxPlayerBeta.exe', pid: 100 }])
    await t.ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(t.helperCalls[0]).toMatchObject({ type: 'winws.start' })
    expect(t.ctl.getStatus().bypass).toMatchObject({ state: 'running', autoStartedFor: 'RobloxPlayerBeta.exe' })
    expect(t.ctl.getStatus().gamma.active).toBe('light')
    expect(t.ctl.getStatus().boost.pendingGameId).toBe('roblox')
    expect(t.ui.notes).toContain('Roblox started')
    expect(t.log).toEqual([]) // nothing closed without the owner's OK

    await t.ctl.applyBoost('roblox')
    expect(t.log).toEqual(['close 200'])
    expect(fs.existsSync(path.join(t.dir, BOOST_SESSION_FILE))).toBe(true)

    t.setProcesses([{ name: 'Discord.exe', pid: 201 }])
    await t.ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(t.helperCalls.map((c) => c.type)).toEqual(['winws.start', 'winws.stop'])
    expect(t.ctl.getStatus().gamma.active).toBe('off')
    expect(t.gammaRamp()).toEqual(identityRamp())
    expect(t.log).toEqual(['close 200', 'launch C:\\Discord\\Discord.exe'])
    expect(t.ctl.getStatus().boost.active).toBeNull()
    expect(fs.existsSync(path.join(t.dir, BOOST_SESSION_FILE))).toBe(false)
  })

  it('forgets the boost that was waiting for review when its game is deleted or its boost is switched off', async () => {
    const t = setup()
    await t.ctl.init()
    t.setProcesses([{ name: 'Discord.exe', pid: 200 }, { name: 'RobloxPlayerBeta.exe', pid: 100 }])
    await t.ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(t.ctl.getStatus().boost.pendingGameId).toBe('roblox')

    // switching the boost off for that game: nothing is waiting any more
    const roblox = t.store.get().games.find((g) => g.id === 'roblox')
    if (!roblox) throw new Error('the default data has a roblox game')
    t.store.update((d) => upsertGame(d, { ...roblox, boost: { ...roblox.boost, enabled: false } }))
    t.ctl.dataChanged()
    expect(t.ctl.getStatus().boost.pendingGameId).toBeNull()
  })

  it('also forgets it when the game profile is deleted while the game runs', async () => {
    const t = setup()
    await t.ctl.init()
    t.setProcesses([{ name: 'Discord.exe', pid: 200 }, { name: 'RobloxPlayerBeta.exe', pid: 100 }])
    await t.ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(t.ctl.getStatus().boost.pendingGameId).toBe('roblox')
    t.store.update((d) => removeGame(d, 'roblox'))
    t.ctl.dataChanged()
    expect(t.ctl.getStatus().boost.pendingGameId).toBeNull()
  })

  it('applies the boost straight away when the game is set to auto', async () => {
    const t = setup({ autoBoost: true })
    await t.ctl.init()
    t.setProcesses([{ name: 'Discord.exe', pid: 200 }, { name: 'RobloxPlayerBeta.exe', pid: 100 }])
    await t.ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(t.log).toEqual(['close 200'])
    expect(t.ctl.getStatus().boost.active?.gameName).toBe('Roblox')
  })

  it('restores a boost and gamma left over from a crash at startup', async () => {
    const leftover: BoostSession = {
      gameId: 'roblox',
      gameName: 'Roblox',
      startedAt: '',
      closed: [],
      suspended: [{ name: 'Steam.exe', pid: 300 }],
      priorities: [],
      previousPowerPlan: { guid: '381b4222-f694-41f0-9685-ff5bb260df2e', name: 'Balanced' },
      relaunchClosed: false,
      errors: []
    }
    const t = setup({ preSession: leftover, preGamma: true })
    await t.ctl.init()
    expect(t.log).toEqual(['resume 300', 'plan 381b4222-f694-41f0-9685-ff5bb260df2e'])
    expect(t.gammaRamp()).toEqual(identityRamp())
    const s = t.ctl.getStatus()
    expect(s.gamma.restoredOnStartup).toBe(true)
    expect(s.boost.last?.gameName).toMatch(/left over/)
    expect(fs.existsSync(path.join(t.dir, BOOST_SESSION_FILE))).toBe(false)
  })

  it('refuses a second boost and an empty boost', async () => {
    const t = setup()
    await t.ctl.init()
    t.setProcesses([])
    await expect(t.ctl.applyBoost('roblox')).rejects.toThrow(/Nothing to do/)
    t.setProcesses([{ name: 'Discord.exe', pid: 200 }])
    await t.ctl.applyBoost('roblox')
    await expect(t.ctl.applyBoost('roblox')).rejects.toThrow(/already active/)
  })

  it('shutdown undoes gamma, boost and the bypass', async () => {
    const t = setup()
    await t.ctl.init()
    t.setProcesses([{ name: 'Discord.exe', pid: 200 }, { name: 'RobloxPlayerBeta.exe', pid: 100 }])
    await t.ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
    await t.ctl.applyBoost('roblox')
    const problems = await t.ctl.shutdown()
    expect(problems).toEqual([])
    expect(t.ctl.getStatus().gamma.active).toBe('off')
    expect(t.ctl.getStatus().bypass.state).toBe('stopped')
    expect(t.log.at(-1)).toBe('launch C:\\Discord\\Discord.exe')
  })

  describe('quitting while a game session is open', () => {
    const hooks = (calls: string[][]): SessionHooks => ({
      recoverOnStartup: () => undefined,
      gameStarted: () => undefined,
      gameApplied: () => undefined,
      gameExited: () => undefined,
      shutdown: (problems) => void calls.push([...problems])
    })

    it('an ordinary quit closes the sessions once, after the restore', async () => {
      const calls: string[][] = []
      const t = setup({ sessions: hooks(calls) })
      await t.ctl.init()
      await t.ctl.shutdown()
      expect(calls).toEqual([[]])
    })

    it('a restore step that raises still ends the sessions as a quit (never left to look like a crash)', async () => {
      const calls: string[][] = []
      const t = setup({ sessions: hooks(calls) })
      await t.ctl.init()
      ;(t.ctl as unknown as { undoEverything: () => Promise<void> }).undoEverything = () => Promise.reject(new Error('helper hung'))
      const problems = await t.ctl.shutdown()
      expect(problems).toEqual(['shutdown: helper hung'])
      expect(calls).toEqual([['shutdown: helper hung']])
    })

    it('Windows logoff ends the sessions at once without waiting for the restore', async () => {
      const calls: string[][] = []
      const t = setup({ sessions: hooks(calls) })
      await t.ctl.init()
      t.ctl.endSessionsForWindowsExit()
      expect(calls).toEqual([[]])
    })
  })

  it('a technical background error is shown as what happened and what to do, with the original behind Details', async () => {
    const t = setup()
    await t.ctl.init()
    t.ctl.reportError('Boost for Arc Raiders: SetProcessInformation(16504) failed (Win32 error 5)')
    const shown = t.ctl.getStatus().lastError ?? ''
    expect(shown).toMatch(/Boost for Arc Raiders did not work\. Windows does not allow changing that program/)
    expect(shown).toMatch(/Details: SetProcessInformation\(16504\) failed \(Win32 error 5\)/)
    t.ctl.reportError('Could not check the game folder, so the game was not recognised.')
    expect(t.ctl.getStatus().lastError).toMatch(/Could not check the game folder, so the game was not recognised\.$/)
  })

  it('gamma hotkey toggles the configured preset', async () => {
    const t = setup()
    await t.ctl.init()
    t.ctl.toggleGamma()
    expect(t.ctl.getStatus().gamma.active).toBe('light')
    t.ctl.toggleGamma()
    expect(t.ctl.getStatus().gamma.active).toBe('off')
  })

  it('DNS restore without a snapshot explains itself', async () => {
    const t = setup()
    await t.ctl.init()
    await expect(t.ctl.restoreDns()).rejects.toThrow(/no saved DNS state/)
  })
})
