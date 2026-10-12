import { describe, expect, it } from 'vitest'
import { buildBoostPlan, isEmptyPlan } from '../src/main/boost/plan'
import { executeBoost, restoreBoost, type BoostOps, type BoostSession, type PriorityLevel } from '../src/main/boost/executor'
import { choosePlan, parsePowercfgList, HIGH_PERFORMANCE_GUID, type PowerPlan } from '../src/main/power/powercfg'
import type { GameProfile } from '../src/shared/schemas'

const POWERCFG = `Existing Power Schemes (* Active)
-----------------------------------
Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced) *
Power Scheme GUID: 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c  (High performance)
Power Scheme GUID: a1841308-3541-4fab-bc81-f71556f20b4a  (Power saver)
`

describe('powercfg', () => {
  it('parses plans and the active marker', () => {
    const plans = parsePowercfgList(POWERCFG)
    expect(plans).toHaveLength(3)
    expect(plans.find((p) => p.active)?.name).toBe('Balanced')
  })

  it('throws when nothing parses', () => {
    expect(() => parsePowercfgList('garbage')).toThrow(/no power plans/)
  })

  it('chooses High, falls back from Ultimate with a warning, and finds Ultimate by name', () => {
    const plans = parsePowercfgList(POWERCFG)
    expect(choosePlan(plans, 'high').plan?.guid).toBe(HIGH_PERFORMANCE_GUID)
    const u = choosePlan(plans, 'ultimate')
    expect(u.plan?.guid).toBe(HIGH_PERFORMANCE_GUID)
    expect(u.warning).toMatch(/Ultimate Performance is not installed/)
    const withUltimate: PowerPlan[] = [...plans, { guid: '11111111-2222-3333-4444-555555555555', name: 'Ultimate Performance', active: false }]
    expect(choosePlan(withUltimate, 'ultimate').plan?.name).toBe('Ultimate Performance')
    expect(choosePlan(plans, 'none')).toEqual({ plan: null, warning: null })
  })
})

const roblox: GameProfile = {
  id: 'roblox',
  name: 'Roblox',
  exe: 'RobloxPlayerBeta.exe',
  bypassProfileId: null,
  boost: {
    enabled: true,
    auto: false,
    closeApps: ['Discord.exe', 'OneDrive.exe', 'explorer.exe', 'RobloxPlayerBeta.exe'],
    suspendApps: ['Steam.exe', 'discord.exe'],
    raisePriority: true,
    powerPlan: 'high',
    relaunchClosed: true
  },
  gammaPreset: 'off',
  overlay: false
}

const procs = [
  { name: 'RobloxPlayerBeta.exe', pid: 100 },
  { name: 'Discord.exe', pid: 200 },
  { name: 'Discord.exe', pid: 201 },
  { name: 'Steam.exe', pid: 300 },
  { name: 'explorer.exe', pid: 4000 },
  { name: 'electron.exe', pid: 999 }
]

describe('buildBoostPlan (preview)', () => {
  const plans = parsePowercfgList(POWERCFG)

  it('lists exactly what will happen', () => {
    const plan = buildBoostPlan(roblox, procs, plans, new Set([999]))
    expect(plan.close).toEqual([{ name: 'Discord.exe', pids: [200, 201] }])
    expect(plan.suspend).toEqual([{ name: 'Steam.exe', pids: [300] }])
    expect(plan.notRunning).toEqual(['OneDrive.exe'])
    expect(plan.priority).toEqual({ pids: [100], to: 'high' })
    expect(plan.powerPlan?.toGuid).toBe(HIGH_PERFORMANCE_GUID)
    expect(plan.powerPlan?.fromName).toBe('Balanced')
  })

  it('never closes protected processes or the game itself, and warns about them', () => {
    const plan = buildBoostPlan(roblox, procs, plans, new Set())
    expect(plan.close.map((a) => a.name)).not.toContain('explorer.exe')
    expect(plan.warnings.join('\n')).toMatch(/explorer\.exe is a protected/)
    expect(plan.warnings.join('\n')).toMatch(/RobloxPlayerBeta\.exe is the game itself/)
    expect(plan.warnings.join('\n')).toMatch(/discord\.exe is listed twice/)
  })

  it('warns when the game is not running and when boost is off', () => {
    const plan = buildBoostPlan({ ...roblox, boost: { ...roblox.boost, enabled: false } }, [], plans, new Set())
    expect(isEmptyPlan(plan)).toBe(true)
    expect(plan.warnings).toContain('Boost is turned off for this game.')
    const notRunning = buildBoostPlan(roblox, [], plans, new Set())
    expect(notRunning.priority).toBeNull()
    expect(notRunning.warnings.join('\n')).toMatch(/not running/)
  })

  it('warns before swapping an existing performance plan for a different one', () => {
    const owner: PowerPlan[] = [
      { guid: '0e7fd6ac-0a22-412e-aaa8-8633019a3f84', name: 'Bitsum Highest Performance', active: true },
      { guid: HIGH_PERFORMANCE_GUID, name: 'High performance', active: false }
    ]
    const plan = buildBoostPlan(roblox, procs, owner, new Set())
    expect(plan.powerPlan?.toName).toBe('High performance')
    expect(plan.warnings.join('\n')).toMatch(/already looks like a performance plan/)
  })

  it('does not switch when the target plan is already active', () => {
    const active = plans.map((p) => ({ ...p, active: p.guid === HIGH_PERFORMANCE_GUID }))
    const plan = buildBoostPlan(roblox, procs, active, new Set())
    expect(plan.powerPlan).toBeNull()
    expect(plan.warnings.join('\n')).toMatch(/already the active power plan/)
  })
})

class FakeOps implements BoostOps {
  log: string[] = []
  alive = new Set<number>([100, 200, 201, 300])
  priorities = new Map<number, PriorityLevel>([[100, 'normal']])
  failClose = new Set<number>()
  async getProcessPaths(pids: readonly number[]): Promise<Map<number, string | null>> {
    return new Map(pids.map((p) => [p, p === 200 ? 'C:\\Users\\x\\Discord\\Discord.exe' : null]))
  }
  getPriority(pid: number): PriorityLevel {
    return this.priorities.get(pid) ?? 'normal'
  }
  async setPriority(pid: number, level: PriorityLevel): Promise<void> {
    this.log.push(`priority ${pid} ${level}`)
    this.priorities.set(pid, level)
  }
  async setPowerPlan(guid: string): Promise<void> {
    this.log.push(`plan ${guid}`)
  }
  async closeProcess(pid: number): Promise<void> {
    if (this.failClose.has(pid)) throw new Error('access denied')
    this.log.push(`close ${pid}`)
    this.alive.delete(pid)
  }
  suspendProcess(pid: number): void {
    this.log.push(`suspend ${pid}`)
  }
  resumeProcess(pid: number): void {
    this.log.push(`resume ${pid}`)
  }
  isAlive(pid: number): boolean {
    return this.alive.has(pid)
  }
  async launch(p: string): Promise<void> {
    this.log.push(`launch ${p}`)
  }
}

describe('executeBoost / restoreBoost', () => {
  const plans = parsePowercfgList(POWERCFG)

  it('applies the plan, records everything, and restores it all', async () => {
    const ops = new FakeOps()
    const persisted: BoostSession[] = []
    const plan = buildBoostPlan(roblox, procs, plans, new Set([999]))
    const session = await executeBoost(plan, ops, (s) => persisted.push(structuredClone(s)), () => new Date('2026-01-01T00:00:00Z'))
    expect(ops.log).toEqual([`plan ${HIGH_PERFORMANCE_GUID}`, 'priority 100 high', 'suspend 300', 'close 200', 'close 201'])
    expect(session.errors).toEqual([])
    expect(session.previousPowerPlan?.name).toBe('Balanced')
    expect(session.closed).toEqual([{ name: 'Discord.exe', path: 'C:\\Users\\x\\Discord\\Discord.exe' }])
    expect(persisted.length).toBeGreaterThan(3)
    expect(persisted.at(-1)).toEqual(session)

    ops.log = []
    const result = await restoreBoost(session, ops)
    expect(result.errors).toEqual([])
    expect(ops.log).toEqual(['resume 300', 'priority 100 normal', 'plan 381b4222-f694-41f0-9685-ff5bb260df2e', 'launch C:\\Users\\x\\Discord\\Discord.exe'])
  })

  it('collects failures instead of stopping half way, and reports them', async () => {
    const ops = new FakeOps()
    ops.failClose.add(201)
    const plan = buildBoostPlan(roblox, procs, plans, new Set())
    const session = await executeBoost(plan, ops, () => undefined)
    expect(session.errors).toEqual(['Close Discord.exe: PID 201: access denied'])
    expect(session.closed).toHaveLength(1) // 200 was closed, so it counts as closed
  })

  it('restore skips processes that are gone and reports unknown relaunch paths', async () => {
    const ops = new FakeOps()
    const session: BoostSession = {
      gameId: 'roblox',
      gameName: 'Roblox',
      startedAt: '',
      closed: [{ name: 'Mystery.exe', path: null }],
      suspended: [{ name: 'Steam.exe', pid: 555 }],
      priorities: [{ pid: 556, previous: 'normal' }],
      previousPowerPlan: null,
      relaunchClosed: true,
      errors: []
    }
    const r = await restoreBoost(session, ops)
    expect(ops.log).toEqual([])
    expect(r.notes[0]).toMatch(/no longer running/)
    expect(r.errors[0]).toMatch(/Cannot relaunch Mystery\.exe/)
  })

  it('restore attempts every step even when one fails', async () => {
    const ops = new FakeOps()
    ops.setPowerPlan = async () => {
      throw new Error('helper not running')
    }
    const session: BoostSession = {
      gameId: 'g',
      gameName: 'G',
      startedAt: '',
      closed: [{ name: 'Discord.exe', path: 'C:\\D.exe' }],
      suspended: [{ name: 'Steam.exe', pid: 300 }],
      priorities: [],
      previousPowerPlan: { guid: '381b4222-f694-41f0-9685-ff5bb260df2e', name: 'Balanced' },
      relaunchClosed: true,
      errors: []
    }
    const r = await restoreBoost(session, ops)
    expect(r.errors).toEqual(['Power plan back to Balanced: helper not running'])
    expect(ops.log).toEqual(['resume 300', 'launch C:\\D.exe'])
  })
})
