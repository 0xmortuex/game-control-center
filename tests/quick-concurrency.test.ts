/**
 * Quick actions fired at once: a hotkey pressed twice quickly, a hotkey and a button, and two
 * different actions together. A repeat press of an action that is still working is dropped (it is
 * not an error); different actions do not wait for or break each other; a failing one is reported
 * by itself.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { QuickService, type QuickDeps } from '../src/main/quick/service'
import { createDefaultData } from '../src/main/store'
import type { QuickState } from '../src/shared/quick-actions'
import type { AppStatus } from '../src/shared/types'

const data = createDefaultData()

const baseStatus = (bypass: Partial<AppStatus['bypass']> = {}, boostActive = false): AppStatus => ({
  safeMode: false,
  helper: { state: 'connected', message: null, elevated: true, presentMon: null },
  bypass: { state: 'stopped', profileId: null, pid: null, startedAt: null, externalPids: [], autoStartedFor: null, message: null, ...bypass },
  boost: { active: boostActive ? { gameId: 'roblox', gameName: 'Roblox', startedAt: '', errors: [] } : null, last: null, pendingGameId: null },
  gamma: { active: 'off', restoredOnStartup: false, error: null },
  overlay: { visible: false, fps: 'unavailable', fpsNote: '' },
  hotkeys: { overlay: null, gamma: null, crosshair: null },
  crosshair: { visible: false, source: null, presetName: null, gameName: null, displayLabel: null, displayHow: null, error: null },
  runningGames: [],
  dnsSnapshotAt: null,
  lastError: null
})

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-quickc-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

/** A bypass and a microphone whose state changes the way the real ones do: at once on the first call, finished later. */
function make() {
  const calls: string[] = []
  const errors: string[] = []
  let status = baseStatus()
  let mic: QuickState['mic'] = { phase: 'idle', running: false, engineFound: true, blocked: false }
  const release: Record<string, () => void> = {}
  const slow = (name: string): Promise<void> =>
    new Promise<void>((resolve) => {
      release[name] = resolve
    })
  const deps: QuickDeps = {
    filePath: path.join(dir, 'quick.json'),
    hotkeysOff: null,
    registrar: { register: () => true, unregister: () => undefined },
    data: () => data,
    status: () => status,
    sounds: () => ({ stopAllHotkey: null, stopAllProblem: null, playing: 0 }),
    soundHotkeys: () => [],
    mic: () => mic,
    startBypass: async (id) => {
      calls.push(`startBypass ${id}`)
      status = baseStatus({ state: 'starting', profileId: id })
      await slow('bypass')
      status = baseStatus({ state: 'running', profileId: id, pid: 9 })
    },
    stopBypass: async () => void calls.push('stopBypass'),
    restoreBoost: async () => {
      calls.push('restoreBoost')
      await slow('boost')
      status = baseStatus()
      return []
    },
    toggleGamma: () => void calls.push('gamma'),
    toggleCrosshair: () => void calls.push('crosshair'),
    toggleOverlay: () => void calls.push('overlay'),
    stopSounds: async () => void calls.push('stopSounds'),
    startMic: async () => {
      calls.push('startMic')
      mic = { phase: 'starting', running: false, engineFound: true, blocked: false }
      await slow('mic')
      mic = { phase: 'ready', running: true, engineFound: true, blocked: false }
    },
    stopMic: async () => void calls.push('stopMic'),
    reportError: (m) => void errors.push(m),
    changed: () => undefined
  }
  const service = new QuickService(deps)
  return { service, calls, errors, release, setStatus: (s: AppStatus) => void (status = s) }
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe('quick actions fired together', () => {
  it('a bypass hotkey pressed twice quickly starts it once and raises no error', async () => {
    const t = make()
    const first = t.service.run('bypass')
    const second = t.service.run('bypass') // the second press while the first is still working
    await expect(second).resolves.toBeUndefined()
    t.release['bypass']?.()
    await first
    expect(t.calls).toEqual(['startBypass roblox'])
    expect(t.errors).toEqual([])
  })

  it('the same press as a hotkey and as a button also counts once', async () => {
    const t = make()
    t.setStatus(baseStatus({ state: 'running', profileId: 'roblox', pid: 1 }))
    const results = await Promise.allSettled([t.service.run('bypass'), t.service.run('bypass')])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(t.calls).toEqual(['stopBypass'])
  })

  it('different actions at once do not wait for or disturb each other', async () => {
    const t = make()
    t.setStatus({ ...baseStatus({}, true) })
    const all = [t.service.run('boost-restore'), t.service.run('gamma'), t.service.run('overlay'), t.service.run('mic')]
    await settle()
    expect(t.calls).toEqual(['restoreBoost', 'gamma', 'overlay', 'startMic'])
    t.release['boost']?.()
    t.release['mic']?.()
    await Promise.all(all)
    expect(t.errors).toEqual([])
  })

  it('an action that failed can be pressed again (the guard does not stick)', async () => {
    const t = make()
    const failing = t.service.run('boost-restore') // no boost is active: raises
    await expect(failing).rejects.toThrow('No boost is active.')
    t.setStatus(baseStatus({}, true))
    const again = t.service.run('boost-restore')
    await settle()
    t.release['boost']?.()
    await expect(again).resolves.toBeUndefined()
    expect(t.calls).toEqual(['restoreBoost'])
  })

  it('a failing action is reported alone while the others complete', async () => {
    const t = make()
    const results = await Promise.allSettled([t.service.run('boost-restore'), t.service.run('gamma'), t.service.run('sounds-stop')])
    expect(results[0]?.status).toBe('rejected')
    expect(results[1]?.status).toBe('fulfilled')
    expect(results[2]?.status).toBe('fulfilled')
    expect(t.calls).toEqual(['gamma', 'stopSounds'])
  })
})
