import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadPresets } from '../src/main/library/presets'
import { MS_SETTINGS_URI_PATTERN } from '../src/shared/library'
import { gamePresetSchema, MS_SETTINGS_URI_RE, presetIndexSchema, type GamePreset } from '../src/shared/preset-schema'

const SHIPPED = path.join(__dirname, '..', 'resources', 'game-presets')

const tmpDirs: string[] = []
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-presets-'))
  tmpDirs.push(d)
  return d
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** A small but complete preset, the shape SPEC.md describes. */
function preset(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'sample-game',
    name: 'Sample Game',
    genre: 'fps',
    platforms: ['steam'],
    steamAppId: 12345,
    exes: [{ name: 'Sample.exe', role: 'game', verified: true }],
    launcherExes: [],
    antiCheat: { name: 'Sample AC', kernel: true, notes: 'Not documented.', gccConcerns: ['gamma'] },
    network: {
      pingTargets: [{ label: 'Sample web', host: 'www.example.com', why: 'Publisher site.', verified: false }],
      ports: null,
      tips: [],
      turkey: { status: 'unknown', evidence: 'No evidence found.', bypassHint: null }
    },
    bypass: { recommended: false, profile: null, reason: 'No evidence.' },
    boost: { closeSuggestions: [{ exe: 'OneDrive.exe', why: 'Sync traffic.' }], suspendSuggestions: [], raisePriority: false, powerPlan: 'keep', notes: null },
    gamma: { recommended: 'off', why: 'Bright game.', concern: null },
    overlay: { ok: true, notes: null },
    windowsSettings: [{ title: 'Game Mode', advice: 'Leave on.', settingsUri: 'ms-settings:gaming-gamemode', impact: 'low', risk: 'none', source: 0 }],
    inGameTips: [],
    knownIssues: [],
    whatPlayersNeed: ['Stable ping'],
    sources: [{ url: 'https://example.com/guide', title: 'Guide', retrieved: '2026-10-12' }],
    confidence: 'low',
    lastVerified: '2026-10-12',
    ...over
  }
}

function writePreset(dir: string, file: string, body: unknown): void {
  fs.writeFileSync(path.join(dir, file), typeof body === 'string' ? body : JSON.stringify(body))
}

describe('game preset schema', () => {
  it('accepts a complete preset', () => {
    expect(gamePresetSchema.safeParse(preset()).success).toBe(true)
  })

  it('tolerates the extra "notes" key some research files carry and drops unknown keys', () => {
    const r = gamePresetSchema.safeParse(preset({ notes: 'Exe name from a forum thread.', somethingNew: 1 }))
    expect(r.success).toBe(true)
    if (r.success) {
      expect(r.data.notes).toBe('Exe name from a forum thread.')
      expect('somethingNew' in r.data).toBe(false)
    }
  })

  it('accepts a null anti-cheat name and a null kernel flag (the research says "not documented")', () => {
    const r = gamePresetSchema.safeParse(preset({ antiCheat: { name: null, kernel: null, notes: 'No kernel anti-cheat documented.', gccConcerns: [] } }))
    expect(r.success).toBe(true)
  })

  it('accepts bare IPv4 hosts but rejects an empty host', () => {
    const net = (host: string): unknown => ({
      pingTargets: [{ label: 'x', host, why: 'y', verified: false }],
      ports: null,
      tips: [],
      turkey: { status: 'unknown', evidence: null, bypassHint: null }
    })
    expect(gamePresetSchema.safeParse(preset({ network: net('1.1.1.1') })).success).toBe(true)
    expect(gamePresetSchema.safeParse(preset({ network: net('') })).success).toBe(false)
    expect(gamePresetSchema.safeParse(preset({ network: net('not a host') })).success).toBe(false)
  })

  it('refuses anything but ms-settings:<page> as a Windows settings address', () => {
    const win = (settingsUri: string | null): unknown => [{ title: 'x', advice: 'y', settingsUri, impact: 'low', risk: 'none', source: null }]
    expect(gamePresetSchema.safeParse(preset({ windowsSettings: win('ms-settings:display-advanced-graphics') })).success).toBe(true)
    expect(gamePresetSchema.safeParse(preset({ windowsSettings: win(null) })).success).toBe(true)
    for (const bad of ['https://example.com', 'ms-settings:', 'ms-settings:a b', 'ms-settings:Gaming', 'ms-settings:x?y=1', 'file:///c:/windows/system32/cmd.exe', 'cmd.exe', 'ms-settings:a/../b']) {
      expect(gamePresetSchema.safeParse(preset({ windowsSettings: win(bad) })).success, bad).toBe(false)
    }
  })

  it('keeps the two copies of the ms-settings pattern identical', () => {
    expect(MS_SETTINGS_URI_PATTERN.source).toBe(MS_SETTINGS_URI_RE.source)
  })

  it('rejects source links that are not https and source indexes out of range', () => {
    expect(gamePresetSchema.safeParse(preset({ sources: [{ url: 'http://example.com', title: 't', retrieved: '2026-10-12' }] })).success).toBe(false)
    expect(gamePresetSchema.safeParse(preset({ sources: [{ url: 'javascript:alert(1)', title: 't', retrieved: '2026-10-12' }] })).success).toBe(false)
    const r = gamePresetSchema.safeParse(
      preset({ inGameTips: [{ title: 't', detail: 'd', impact: 'low', risk: 'none', source: 4 }] })
    )
    expect(r.success).toBe(false)
  })

  it('refuses "bypass recommended" without a named profile', () => {
    expect(gamePresetSchema.safeParse(preset({ bypass: { recommended: true, profile: null, reason: 'x' } })).success).toBe(false)
    expect(gamePresetSchema.safeParse(preset({ bypass: { recommended: true, profile: 'roblox', reason: 'x' } })).success).toBe(true)
  })

  it('rejects an exe name that carries a folder', () => {
    expect(gamePresetSchema.safeParse(preset({ exes: [{ name: 'C:\\Games\\a.exe', role: 'game', verified: true }] })).success).toBe(false)
  })
})

describe('loadPresets', () => {
  it('loads every shipped preset with no skipped file and an index that matches', () => {
    const log: string[] = []
    const snap = loadPresets(SHIPPED, (l) => log.push(l))
    expect(snap.skipped).toEqual([])
    expect(snap.indexNote).toBeNull()
    expect(snap.presets).toHaveLength(253)
    expect(snap.presets.filter((p) => p.id.startsWith('generic-'))).toHaveLength(8)
    expect(log).toEqual([])
    // Honest data: nothing claims "high" confidence, and no anti-cheat note says "safe".
    expect(new Set(snap.presets.map((p) => p.confidence))).toEqual(new Set(['medium', 'low']))
    const index = presetIndexSchema.parse(JSON.parse(fs.readFileSync(path.join(SHIPPED, 'index.json'), 'utf8')))
    expect(index.count).toBe(253)
  })

  it('only the Roblox presets are marked blocked in Turkey, and only those recommend a bypass', () => {
    const { presets } = loadPresets(SHIPPED)
    expect(presets.filter((p) => p.network.turkey.status === 'blocked').map((p) => p.id).sort()).toEqual(['roblox', 'roblox-microsoft-store'])
    expect(presets.filter((p) => p.bypass.recommended).map((p) => p.id).sort()).toEqual(['roblox', 'roblox-microsoft-store'])
  })

  it('has no empty hosts, only https sources and only ms-settings addresses', () => {
    for (const p of loadPresets(SHIPPED).presets) {
      for (const t of p.network.pingTargets) expect(t.host, p.id).not.toBe('')
      for (const s of p.sources) expect(s.url.startsWith('https://'), `${p.id} ${s.url}`).toBe(true)
      for (const w of p.windowsSettings) if (w.settingsUri) expect(MS_SETTINGS_URI_PATTERN.test(w.settingsUri), `${p.id} ${w.settingsUri}`).toBe(true)
    }
  })

  it('skips an invalid file, says why, and still loads the others', () => {
    const dir = tmp()
    writePreset(dir, 'sample-game.json', preset())
    writePreset(dir, 'broken.json', '{ not json')
    writePreset(dir, 'wrong-shape.json', preset({ id: 'wrong-shape', genre: 'not-a-genre' }))
    writePreset(dir, 'other-name.json', preset({ id: 'something-else' }))
    const log: string[] = []
    const snap = loadPresets(dir, (l) => log.push(l))
    expect(snap.presets.map((p) => p.id)).toEqual(['sample-game'])
    expect(snap.skipped.map((s) => s.file).sort()).toEqual(['broken.json', 'other-name.json', 'wrong-shape.json'])
    expect(snap.skipped.find((s) => s.file === 'wrong-shape.json')?.reason).toMatch(/genre/)
    expect(snap.skipped.find((s) => s.file === 'other-name.json')?.reason).toMatch(/does not match the file name/)
    expect(log).toHaveLength(3)
    expect(log.every((l) => l.startsWith('game presets: skipped '))).toBe(true)
  })

  it('reports a missing folder instead of throwing', () => {
    const snap = loadPresets(path.join(tmp(), 'nope'))
    expect(snap.presets).toEqual([])
    expect(snap.skipped).toHaveLength(1)
    expect(snap.skipped[0]?.reason).toMatch(/could not be read/)
  })

  it('notes when index.json and the files disagree', () => {
    const dir = tmp()
    writePreset(dir, 'sample-game.json', preset())
    expect(loadPresets(dir).indexNote).toMatch(/missing/)
    writePreset(dir, 'index.json', { version: 1, count: 1, presets: [{ id: 'ghost', file: 'ghost.json', name: 'Ghost', genre: 'fps', confidence: 'low', generic: false, exesVerified: 0, exesTotal: 0 }] })
    const note = loadPresets(dir).indexNote
    expect(note).toMatch(/ghost/)
    expect(note).toMatch(/sample-game/)
  })

  it('returns presets typed as GamePreset', () => {
    const p: GamePreset | undefined = loadPresets(SHIPPED).presets.find((x) => x.id === 'roblox')
    expect(p?.exes[0]?.name).toBe('RobloxPlayerBeta.exe')
  })
})

describe('the shipped set of 253', () => {
  const files = fs.readdirSync(SHIPPED).filter((f) => f.endsWith('.json') && f !== 'index.json')

  it('has 253 files: 245 games and launchers and 8 general entries', () => {
    expect(files).toHaveLength(253)
    expect(files.filter((f) => f.startsWith('generic-'))).toHaveLength(8)
  })

  it('every file is valid, and a bad one is named in the failure', () => {
    const bad: string[] = []
    for (const f of files) {
      const raw: unknown = JSON.parse(fs.readFileSync(path.join(SHIPPED, f), 'utf8'))
      const r = gamePresetSchema.safeParse(raw)
      if (!r.success) {
        const i = r.error.issues[0]
        bad.push(`${f}: ${i ? `${i.path.join('.')} ${i.message}` : 'invalid'}`)
      } else if (`${r.data.id}.json` !== f) {
        bad.push(`${f}: id ${r.data.id} does not match the file name`)
      }
    }
    expect(bad).toEqual([])
  })

  it('keeps the ids that were already shipped, so existing profiles keep their entry', () => {
    const ids = new Set(files.map((f) => f.replace(/\.json$/, '')))
    for (const id of ['roblox', 'roblox-microsoft-store', 'valorant', 'rust', 'counter-strike-2', 'league-of-legends', 'fortnite', 'minecraft-java', 'generic-any-game', 'generic-fps']) {
      expect(ids.has(id), id).toBe(true)
    }
  })

  it('keeps the research extras instead of dropping them (program-name source, tip guidance, notes)', () => {
    const arc = loadPresets(SHIPPED).presets.find((p) => p.id === 'arc-raiders')
    expect(arc?.notes).toMatch(/Steam launch config/)
    expect(arc?.inGameTips.some((t) => t.gcc === 'guidance')).toBe(true)
    const apex = loadPresets(SHIPPED).presets.find((p) => p.id === 'apex-legends')
    expect(apex?.exes.some((e) => e.source === 6)).toBe(true)
  })

  it('refuses a program-name source index that is out of range', () => {
    const base = JSON.parse(fs.readFileSync(path.join(SHIPPED, 'roblox.json'), 'utf8')) as Record<string, unknown>
    const bad = { ...base, exes: [{ name: 'a.exe', role: 'game', verified: true, source: 99 }] }
    expect(gamePresetSchema.safeParse(bad).success).toBe(false)
  })
})
