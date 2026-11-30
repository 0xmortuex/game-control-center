/** Honest labels: how a source is shown, the data-quality line, and search by Steam app id. */
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadPresets } from '../src/main/library/presets'
import { dataQualityLine, exeQuality, filterPresets, presentGenres, sourceLabel, GENRE_LABELS, presetMatchesQuery } from '../src/shared/library'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en').t

const presets = loadPresets(path.join(__dirname, '..', 'resources', 'game-presets')).presets
const get = (id: string) => {
  const p = presets.find((x) => x.id === id)
  if (!p) throw new Error(`preset ${id} missing`)
  return p
}

describe('source labels', () => {
  it('a site root (empty path or "/") is a publisher home page that was not read', () => {
    for (const url of ['https://example.com', 'https://example.com/', 'https://www.publisher.net/?utm=1', 'https://example.com/#top']) {
      expect(sourceLabel({ url, title: 'Official site' }, en), url).toEqual({ kind: 'publisher-home', text: 'Publisher site (home page, not read)', detail: 'Official site' })
    }
  })

  it('Steam endpoints are "Steam data"', () => {
    for (const url of ['https://api.steampowered.com/ISteamApps/GetAppList/v2/', 'https://api.steamcmd.net/v1/info/1808500', 'https://store.steampowered.com/api/appdetails?appids=1808500', 'https://store.steampowered.com/']) {
      const l = sourceLabel({ url, title: 'Some title' }, en)
      expect(l.kind, url).toBe('steam-data')
      expect(l.text).toBe('Steam data')
    }
  })

  it('everything else shows its own title', () => {
    expect(sourceLabel({ url: 'https://support.microsoft.com/en-us/windows/game-mode', title: 'Game Mode in Windows' }, en)).toEqual({ kind: 'titled', text: 'Game Mode in Windows', detail: null })
    expect(sourceLabel({ url: 'https://steamcommunity.com/app/570/discussions/', title: 'Dota 2 forum' }, en).text).toBe('Dota 2 forum')
  })

  it('every shipped source maps to one of the three labels without throwing', () => {
    let roots = 0
    for (const p of presets) {
      for (const s of p.sources) {
        const l = sourceLabel(s, en)
        expect(['steam-data', 'publisher-home', 'titled']).toContain(l.kind)
        if (l.kind === 'publisher-home') roots++
      }
    }
    expect(roots).toBeGreaterThan(0)
  })
})

describe('data-quality line', () => {
  it('counts verified program names out of all listed, and names the confidence', () => {
    const arc = get('arc-raiders')
    expect(exeQuality(arc)).toEqual({ verified: arc.exes.filter((e) => e.verified).length, total: arc.exes.length })
    expect(dataQualityLine(arc, en)).toBe(`Program names: ${arc.exes.filter((e) => e.verified).length} of ${arc.exes.length} verified. Confidence: ${arc.confidence === 'medium' ? 'Medium' : 'Low'}.`)
    expect(dataQualityLine({ exes: [], confidence: 'low' }, en)).toBe('Program names: 0 of 0 verified. Confidence: Low.')
  })

  it('adds up to the figure in the merge report: 197 of 336 program names verified', () => {
    const all = presets.flatMap((p) => p.exes)
    // Two entries lost a non-.exe launcher name when the data was loaded; exes are unchanged.
    expect(all.filter((e) => e.verified)).toHaveLength(197)
    expect(all).toHaveLength(336)
  })
})

describe('searching the 253 entries', () => {
  const ids = (q: string): string[] => filterPresets(presets, { query: q, genres: new Set() }).map((p) => p.id)

  it('finds ARC Raiders, Helldivers and Elden Ring by name', () => {
    expect(ids('arc raiders')).toEqual(['arc-raiders'])
    expect(ids('helldivers')).toContain('helldivers-2')
    expect(ids('elden')).toEqual(expect.arrayContaining(['elden-ring', 'elden-ring-nightreign']))
  })

  it('finds a game by its Steam app id, as a whole number only', () => {
    const arc = get('arc-raiders')
    expect(arc.steamAppId).toBe(1808500)
    expect(ids('1808500')).toEqual(['arc-raiders'])
    expect(presetMatchesQuery(arc, '180850')).toBe(false)
    expect(presetMatchesQuery(arc, '808500')).toBe(false)
  })

  it('finds a game by a program name', () => {
    expect(ids('PioneerGame.exe')).toContain('arc-raiders')
  })

  it('has a genre chip for every genre that occurs in the data', () => {
    const present = new Set(presets.map((p) => p.genre))
    expect(new Set(presentGenres(presets))).toEqual(present)
    for (const g of present) expect(GENRE_LABELS[g]).toBeTruthy()
  })
})
