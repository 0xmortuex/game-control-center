import { describe, expect, it } from 'vitest'
import { resolveBoostGameId } from '../src/renderer/src/pages/boost-logic'

const games = [{ id: 'roblox' }, { id: 'valorant' }]

describe('resolveBoostGameId', () => {
  it('keeps a picked game that exists', () => {
    expect(resolveBoostGameId('valorant', games)).toBe('valorant')
  })

  it('falls back to the first game when the picked one is gone (a stale waiting boost, a deleted game)', () => {
    expect(resolveBoostGameId('deleted-game', games)).toBe('roblox')
    expect(resolveBoostGameId('', games)).toBe('roblox')
  })

  it('is empty only when there are no games', () => {
    expect(resolveBoostGameId('roblox', [])).toBe('')
  })
})
