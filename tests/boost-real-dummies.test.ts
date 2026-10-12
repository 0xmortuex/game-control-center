/**
 * Drives the REAL boost operations, but only against dummy processes this
 * test spawns itself (ping.exe and a node ticker). The process list given to
 * the plan contains only those dummy PIDs, so nothing else on the PC can be
 * touched. Every dummy is killed by its PID afterwards.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import os from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { closeProcessByPid, createRealBoostOps, isAlive, priorityLevelFromValue } from '../src/main/boost/real-ops'
import { resumeProcess, suspendProcess } from '../src/main/native/win32'
import { buildBoostPlan } from '../src/main/boost/plan'
import { executeBoost, restoreBoost, type PriorityLevel } from '../src/main/boost/executor'
import { PRIORITY_VALUES } from '../src/helper/handlers'
import type { GameProfile } from '../src/shared/schemas'

const PING = 'C:\\Windows\\System32\\PING.EXE'
const dummies: ChildProcess[] = []

function spawnPing(): ChildProcess {
  const c = spawn(PING, ['-n', '120', '127.0.0.1'], { windowsHide: true, stdio: 'ignore' })
  dummies.push(c)
  return c
}

function spawnTicker(): ChildProcess {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => process.stdout.write("t"), 50)'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  dummies.push(c)
  return c
}

async function waitSpawn(c: ChildProcess): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    c.once('spawn', () => resolve())
    c.once('error', reject)
  })
  if (c.pid === undefined) throw new Error('no pid')
  return c.pid
}

afterEach(() => {
  for (const c of dummies.splice(0)) {
    if (c.pid !== undefined && isAlive(c.pid)) {
      try {
        resumeProcess(c.pid)
      } catch {
        // not suspended: fine, we are about to kill it
      }
      process.kill(c.pid)
    }
  }
})

describe('real boost operations on dummy processes', () => {
  it('closeProcessByPid closes a console process (graceful close refused, then forced)', async () => {
    const pid = await waitSpawn(spawnPing())
    expect(isAlive(pid)).toBe(true)
    await closeProcessByPid(pid, 300)
    expect(isAlive(pid)).toBe(false)
  })

  it('suspend stops a process from running and resume lets it continue', async () => {
    const c = spawnTicker()
    const pid = await waitSpawn(c)
    let ticks = 0
    c.stdout?.on('data', (d: Buffer) => {
      ticks += d.length
    })
    await new Promise((r) => setTimeout(r, 400))
    expect(ticks).toBeGreaterThan(0)
    suspendProcess(pid)
    await new Promise((r) => setTimeout(r, 150)) // let buffered output drain
    const frozen = ticks
    await new Promise((r) => setTimeout(r, 500))
    expect(ticks).toBe(frozen)
    resumeProcess(pid)
    await new Promise((r) => setTimeout(r, 400))
    expect(ticks).toBeGreaterThan(frozen)
  })

  it('refuses system PIDs', () => {
    expect(() => suspendProcess(4)).toThrow(/refusing/)
    return expect(closeProcessByPid(0)).rejects.toThrow(/refusing/)
  })

  it('maps priority values to levels', () => {
    for (const level of Object.keys(PRIORITY_VALUES) as PriorityLevel[]) {
      expect(priorityLevelFromValue(PRIORITY_VALUES[level])).toBe(level)
    }
  })

  it('full boost + restore cycle on dummies: priority up and back, suspend/resume, close', async () => {
    const game = spawnPing()
    const gamePid = await waitSpawn(game)
    const toSuspend = spawnTicker()
    const suspendPid = await waitSpawn(toSuspend)
    const toClose = spawnPing()
    const closePid = await waitSpawn(toClose)

    // Fake names so the plan can only ever match these three PIDs.
    const processes = [
      { name: 'DummyGame.exe', pid: gamePid },
      { name: 'DummySuspend.exe', pid: suspendPid },
      { name: 'DummyClose.exe', pid: closePid }
    ]
    const profile: GameProfile = {
      id: 'dummy',
      name: 'Dummy',
      exe: 'DummyGame.exe',
      bypassProfileId: null,
      boost: {
        enabled: true,
        auto: false,
        closeApps: ['DummyClose.exe'],
        suspendApps: ['DummySuspend.exe'],
        raisePriority: true,
        powerPlan: 'none',
        relaunchClosed: false
      },
      gammaPreset: 'off',
      overlay: false
    }
    const plan = buildBoostPlan(profile, processes, [{ guid: '381b4222-f694-41f0-9685-ff5bb260df2e', name: 'Balanced', active: true }], new Set())
    const powerCalls: string[] = []
    const ops = createRealBoostOps({
      // The helper would do this elevated; for our own child no elevation is needed.
      setPriority: async (pid, level) => {
        if (![gamePid, suspendPid, closePid].includes(pid)) throw new Error(`test tried to touch PID ${pid}`)
        os.setPriority(pid, PRIORITY_VALUES[level])
      },
      setPowerPlan: async (guid) => {
        powerCalls.push(guid)
      }
    })
    ops.closeProcess = (pid) => closeProcessByPid(pid, 300)

    const session = await executeBoost(plan, ops, () => undefined)
    expect(session.errors).toEqual([])
    expect(priorityLevelFromValue(os.getPriority(gamePid))).toBe('high')
    expect(isAlive(closePid)).toBe(false)
    expect(session.suspended).toEqual([{ name: 'DummySuspend.exe', pid: suspendPid }])

    const result = await restoreBoost(session, ops)
    expect(result.errors).toEqual([])
    expect(priorityLevelFromValue(os.getPriority(gamePid))).toBe('normal')
    expect(powerCalls).toEqual([])
  })
})
