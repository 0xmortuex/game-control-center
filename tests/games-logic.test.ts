import { describe, expect, it } from 'vitest'
import { checkNewGame, MAX_GAME_NAME, MAX_GAMES } from '../src/renderer/src/pages/games-logic'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en').t

const games = [
  { id: 'valorant', name: 'Valorant', exe: 'VALORANT-Win64-Shipping.exe' },
  { id: 'roblox', name: 'Roblox', exe: 'RobloxPlayerBeta.exe' }
]

describe('checkNewGame', () => {
  it('accepts a new name and a new exe', () => {
    expect(checkNewGame('Apex Legends', 'r5apex.exe', games, en)).toEqual({ ok: true, nameProblem: null, exeProblem: null, listProblem: null })
  })

  it('keeps the button off for empty fields without scolding', () => {
    expect(checkNewGame('', '', games, en)).toEqual({ ok: false, nameProblem: null, exeProblem: null, listProblem: null })
    expect(checkNewGame('  ', 'a.exe', games, en).ok).toBe(false)
  })

  it('refuses a name that would replace an existing game (same name, different exe)', () => {
    const r = checkNewGame('valorant', 'other-launcher.exe', games, en)
    expect(r.ok).toBe(false)
    expect(r.nameProblem).toContain('"Valorant" is already in the list')
    // "Valorant!" gets the same id, so it would replace it as well
    expect(checkNewGame('Valorant!', 'other.exe', games, en).ok).toBe(false)
  })

  it('refuses an exe another game already uses, in any letter case', () => {
    const r = checkNewGame('Second', 'robloxplayerbeta.EXE', games, en)
    expect(r.ok).toBe(false)
    expect(r.exeProblem).toContain('already used by "Roblox"')
  })

  it('explains an over-long name instead of letting the main process reject it', () => {
    const r = checkNewGame('x'.repeat(MAX_GAME_NAME + 1), 'a.exe', games, en)
    expect(r.ok).toBe(false)
    expect(r.nameProblem).toContain('61 characters')
  })

  it('refuses folders, wrong extensions and shell characters in the exe', () => {
    for (const bad of ['C:\\Games\\a.exe', 'folder/a.exe', 'a.bat', 'a', 'a<b>.exe', '.exe']) {
      const r = checkNewGame('Some game', bad, games, en)
      expect(r.ok, bad).toBe(false)
      expect(r.exeProblem, bad).not.toBeNull()
    }
  })

  it('allows non-Latin names and spaces in the exe', () => {
    expect(checkNewGame('Тест игра', 'My Game.exe', games, en).ok).toBe(true)
  })

  it('says so when the list is full', () => {
    const full = Array.from({ length: MAX_GAMES }, (_, i) => ({ id: `g${i}`, name: `G${i}`, exe: `g${i}.exe` }))
    const r = checkNewGame('One more', 'more.exe', full, en)
    expect(r.ok).toBe(false)
    expect(r.listProblem).toContain('list is full')
  })
})
