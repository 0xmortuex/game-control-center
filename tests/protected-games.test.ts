/** The protected-game policy: which games it covers, the delayed ETW capture, and the bypass guard. */
import { describe, expect, it } from 'vitest'
import { BypassManager } from '../src/main/bypass/manager'
import type { BypassProfile } from '../src/shared/schemas'
import { captureWaitMs, isProtectedGame, PROTECTED_CAPTURE_DELAY_MS, protectedTexts } from '../src/shared/protected-games'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en').t

describe('isProtectedGame', () => {
  it('knows the games named in the Marvel Rivals report, by program name in any case', () => {
    expect(isProtectedGame({ exe: 'Marvel.exe' })).toBe(true)
    expect(isProtectedGame({ exe: 'Marvel-Win64-Shipping.exe' })).toBe(true)
    expect(isProtectedGame({ exe: 'PioneerGame.exe' })).toBe(true)
    expect(isProtectedGame({ exe: 'cs2.exe' })).toBe(true)
    expect(isProtectedGame({ exe: 'RobloxPlayerBeta.exe' })).toBe(true)
  })

  it('knows a game by its preset id, and any game the anti-cheat table calls kernel-level', () => {
    expect(isProtectedGame({ exe: 'Renamed.exe', presetId: 'marvel-rivals' })).toBe(true)
    expect(isProtectedGame({ exe: 'Other.exe', presetId: null, kernelAntiCheat: true })).toBe(true)
  })

  it('leaves a game with no anti-cheat alone', () => {
    expect(isProtectedGame({ exe: 'Among Us.exe', presetId: 'among-us', kernelAntiCheat: false })).toBe(false)
    expect(isProtectedGame({ exe: 'Among Us.exe', kernelAntiCheat: null })).toBe(false)
  })
})

describe('captureWaitMs', () => {
  it('does not delay an unprotected game', () => {
    expect(captureWaitMs(false, 0)).toBe(0)
  })

  it('makes a protected game wait the full delay at its start, less as it stays up, and nothing after', () => {
    expect(captureWaitMs(true, 0)).toBe(PROTECTED_CAPTURE_DELAY_MS)
    expect(captureWaitMs(true, 30_000)).toBe(PROTECTED_CAPTURE_DELAY_MS - 30_000)
    expect(captureWaitMs(true, PROTECTED_CAPTURE_DELAY_MS)).toBe(0)
    expect(captureWaitMs(true, PROTECTED_CAPTURE_DELAY_MS * 5)).toBe(0)
  })

  it('treats a clock that went backwards as the start', () => {
    expect(captureWaitMs(true, -5000)).toBe(PROTECTED_CAPTURE_DELAY_MS)
  })
})

const profile: BypassProfile = { id: 'roblox', name: 'Roblox', args: ['--wf-tcp=443', '--filter-tcp=443', '--dpi-desync=fake'], builtIn: true }

function manager(blockedBy?: (a: 'start' | 'stop') => string | null) {
  const calls: string[] = []
  const m = new BypassManager({
    request: (async (cmd: { type: string }) => {
      calls.push(cmd.type)
      return cmd.type === 'winws.start' ? { pid: 99 } : { stopped: true }
    }) as never,
    profiles: () => ({ profiles: [profile], zapretDir: 'C:/zapret' }),
    ...(blockedBy ? { blockedBy } : {})
  })
  return { m, calls }
}

describe('the bypass while a protected game runs', () => {
  it('start raises the reason and sends nothing to the helper', async () => {
    const { m, calls } = manager(() => protectedTexts(en).bypassBlocked('Marvel Rivals', 'start'))
    await expect(m.start('roblox')).rejects.toThrow(/Marvel Rivals is running.*does not start the bypass/)
    expect(calls).toEqual([])
    expect(m.status.state).toBe('stopped')
  })

  it('stop of a bypass the app started raises the reason and leaves it running', async () => {
    let blocked: string | null = null
    const { m, calls } = manager(() => blocked)
    await m.start('roblox')
    expect(m.status.state).toBe('running')
    blocked = protectedTexts(en).bypassBlocked('Marvel Rivals', 'stop')
    await expect(m.stop()).rejects.toThrow(/does not stop the bypass/)
    expect(calls).toEqual(['winws.start'])
    expect(m.status.state).toBe('running')
  })

  it('works as before when nothing blocks it, and a winws seen outside the app is still only reported', async () => {
    const { m, calls } = manager(() => null)
    m.onSnapshot([{ name: 'winws.exe', pid: 777 } as never])
    expect(m.status.state).toBe('external')
    expect(m.status.externalPids).toEqual([777])
    await expect(m.stop()).rejects.toThrow(/started outside the app/)
    m.onSnapshot([])
    await m.start('roblox')
    await m.stop()
    expect(calls).toEqual(['winws.start', 'winws.stop'])
  })
})
