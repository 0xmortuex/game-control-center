import { describe, expect, it } from 'vitest'
import { DEFAULT_CROSSHAIR_SPEC, STOCK_CROSSHAIRS } from '../src/shared/crosshair-presets'
import { crosshairSpecSchema, type CrosshairSpec } from '../src/shared/schemas'
import {
  crosshairGameNote,
  cs2Commands,
  crosshairRulesNote,
  inGameEditorHints,
  nativeHelperFor,
  parseValorantCode,
  ValorantCodeError
} from '../src/shared/crosshair-native'
import { gamePresetSchema, type GamePreset } from '../src/shared/preset-schema'
import { i18nFor } from '../src/shared/i18n'
import fs from 'node:fs'
import path from 'node:path'

const spec = (over: Partial<CrosshairSpec>): CrosshairSpec => ({ ...DEFAULT_CROSSHAIR_SPEC, ...over })
const en = i18nFor('en')

describe('Counter-Strike 2 commands', () => {
  const value = (r: ReturnType<typeof cs2Commands>, cmd: string): string | undefined => r.lines.find((l) => l.command === cmd)?.value

  it('maps the default design onto the cl_crosshair commands, in a fixed order', () => {
    const r = cs2Commands(DEFAULT_CROSSHAIR_SPEC, en)
    expect(r.lines.map((l) => `${l.command} ${l.value}`)).toEqual([
      'cl_crosshairstyle 4',
      'cl_crosshairsize 6',
      'cl_crosshairthickness 2',
      'cl_crosshairgap 4',
      'cl_crosshair_drawoutline 1',
      'cl_crosshair_outlinethickness 1',
      'cl_crosshaircolor 5',
      'cl_crosshaircolor_r 0',
      'cl_crosshaircolor_g 255',
      'cl_crosshaircolor_b 102',
      'cl_crosshairalpha 255',
      'cl_crosshairdot 0',
      'cl_crosshair_t 0'
    ])
    expect(r.exact).toBe(true)
  })

  it('gives a block to paste: one command per line, and a single console line joined with semicolons', () => {
    const r = cs2Commands(DEFAULT_CROSSHAIR_SPEC, en)
    expect(r.cfg.split('\n').filter((l) => !l.startsWith('//'))).toContain('cl_crosshaircolor 5')
    expect(r.consoleLine).toBe(r.lines.map((l) => `${l.command} ${l.value}`).join('; '))
    expect(r.consoleLine).not.toContain('\n')
    expect(r.cfg.startsWith('//')).toBe(true)
  })

  it('uses opacity, colour, outline off, dot and scale', () => {
    const r = cs2Commands(
      spec({ color: '#ff8000', opacity: 0.5, outline: { enabled: false, color: '#000000', thickness: 2 }, centerDot: { enabled: true, size: 2 }, scale: 2, armLength: 5, gap: 3 })
    , en)
    expect(value(r, 'cl_crosshair_drawoutline')).toBe('0')
    expect(value(r, 'cl_crosshaircolor_r')).toBe('255')
    expect(value(r, 'cl_crosshaircolor_g')).toBe('128')
    expect(value(r, 'cl_crosshaircolor_b')).toBe('0')
    expect(value(r, 'cl_crosshairalpha')).toBe('128')
    expect(value(r, 'cl_crosshairdot')).toBe('1')
    expect(value(r, 'cl_crosshairsize')).toBe('10')
    expect(value(r, 'cl_crosshairgap')).toBe('6')
  })

  it('the T-shape turns cl_crosshair_t on; the dot style is a dot with no arms', () => {
    expect(value(cs2Commands(spec({ style: 't-shape' }), en), 'cl_crosshair_t')).toBe('1')
    const dot = cs2Commands(spec({ style: 'dot', thickness: 3 }), en)
    expect(value(dot, 'cl_crosshairdot')).toBe('1')
    expect(value(dot, 'cl_crosshairsize')).toBe('0')
  })

  it('says honestly what it approximates', () => {
    const exact = cs2Commands(DEFAULT_CROSSHAIR_SPEC, en)
    expect(exact.notes.join(' ')).toMatch(/style 4/i)
    expect(exact.notes.join(' ')).toMatch(/game units|1080p/i)
    for (const style of ['ring', 'square', 'chevron', 'grid'] as const) {
      const r = cs2Commands(spec({ style }), en)
      expect(r.exact, style).toBe(false)
      expect(r.notes.join(' ').toLowerCase(), style).toContain(style === 'grid' ? 'pixel grid' : style)
    }
    // outline thickness above what the game takes is clamped and said
    const r = cs2Commands(spec({ outline: { enabled: true, color: '#000000', thickness: 4 } }), en)
    expect(value(r, 'cl_crosshair_outlinethickness')).toBe('3')
    expect(r.notes.join(' ')).toMatch(/outline thickness/i)
  })

  it('every stock preset produces a block of valid-looking commands', () => {
    for (const c of STOCK_CROSSHAIRS) {
      const r = cs2Commands(c.spec, en)
      for (const l of r.lines) expect(`${l.command} ${l.value}`, c.id).toMatch(/^cl_crosshair[a-z_]* -?\d+(\.\d)?$/)
    }
  })
})

describe('VALORANT crosshair code import', () => {
  it('reads a plain code: white, outlines off, inner lines 4 long with offset 2, outer lines off', () => {
    const r = parseValorantCode('0;P;h;0;f;0;0l;4;0o;2;0a;1;0f;0;1b;0', en)
    expect(r.approximate).toBe(true)
    expect(r.spec.style).toBe('gap-cross')
    expect(r.spec.color).toBe('#ffffff')
    expect(r.spec.outline.enabled).toBe(false)
    expect(r.spec.armLength).toBe(4)
    expect(r.spec.gap).toBe(2)
    expect(r.spec.opacity).toBe(1)
    expect(r.spec.centerDot.enabled).toBe(false)
    expect(crosshairSpecSchema.safeParse(r.spec).success).toBe(true)
  })

  it('reads a colour preset and skips the leading s;1 field', () => {
    const r = parseValorantCode('0;s;1;P;c;5;h;0;m;1;0l;3;0o;0;0a;1;0f;0;1b;0', en)
    expect(r.spec.color).toBe('#00ffff')
    expect(r.spec.armLength).toBe(3)
    expect(r.spec.gap).toBe(0)
    expect(r.ignored.join(' ')).toMatch(/s/)
  })

  it('reads a custom hex colour, outline thickness, centre dot and line thickness', () => {
    const r = parseValorantCode('0;P;c;8;u;FF3366FF;h;1;t;2;d;1;z;3;0l;5;0t;2;0o;4;0a;0.8;0f;0;1b;0', en)
    expect(r.spec.color).toBe('#ff3366')
    expect(r.spec.outline).toMatchObject({ enabled: true, thickness: 2 })
    expect(r.spec.centerDot).toEqual({ enabled: true, size: 3 })
    expect(r.spec.thickness).toBe(2)
    expect(r.spec.armLength).toBe(5)
    expect(r.spec.gap).toBe(4)
    expect(r.spec.opacity).toBeCloseTo(0.8)
  })

  it('a dot only code becomes the dot style', () => {
    const r = parseValorantCode('0;P;c;1;d;1;z;2;0b;0;1b;0', en)
    expect(r.spec.style).toBe('dot')
    expect(r.spec.thickness).toBe(2)
    expect(r.spec.color).toBe('#00ff00')
  })

  it('uses the outer lines when the inner lines are off, and says it ignored them when both are on', () => {
    const outer = parseValorantCode('0;P;c;4;0b;0;1b;1;1l;5;1t;2;1o;8;1a;0.9', en)
    expect(outer.spec.style).toBe('gap-cross')
    expect(outer.spec.armLength).toBe(5)
    expect(outer.spec.gap).toBe(8)
    expect(outer.spec.color).toBe('#ffff00')
    expect(outer.notes.join(' ')).toMatch(/outer lines/i)
    const both = parseValorantCode('0;P;c;7;0l;4;0o;2;1b;1;1l;2;1o;9', en)
    expect(both.spec.armLength).toBe(4)
    expect(both.notes.join(' ')).toMatch(/outer lines.*not used|outer lines were left out/i)
  })

  it('reads only the primary crosshair; the ADS and sniper sections are named as skipped', () => {
    const r = parseValorantCode('0;P;c;7;0l;4;0o;2;A;c;0;0l;1;S;c;2', en)
    expect(r.spec.color).toBe('#ff0000')
    expect(r.spec.armLength).toBe(4)
    expect(r.notes.join(' ')).toMatch(/ADS/)
    expect(r.notes.join(' ')).toMatch(/sniper/i)
  })

  it('lists fade, movement and firing error settings as ignored, and unknown fields as unknown', () => {
    const r = parseValorantCode('0;P;c;0;0l;4;0m;1;0f;0;1b;0;zz;9', en)
    expect(r.ignored.join(' ')).toMatch(/error|fade|movement|firing/i)
    expect(r.ignored.join(' ')).toMatch(/zz/)
  })

  it('clamps values to what a design can hold and says so', () => {
    const r = parseValorantCode('0;P;0l;60;0t;40;0o;99', en)
    expect(r.spec.armLength).toBe(40)
    expect(r.spec.thickness).toBe(12)
    expect(r.spec.gap).toBe(30)
    expect(r.notes.join(' ')).toMatch(/shortened|clamped|limit/i)
  })

  it('tolerates spaces, line breaks and a trailing semicolon', () => {
    const r = parseValorantCode('  0;P;c;1;\n0l;4;0o;2;  ', en)
    expect(r.spec.color).toBe('#00ff00')
    expect(r.spec.armLength).toBe(4)
  })

  it('refuses text that is not a code, with a sentence', () => {
    for (const bad of ['', '   ', 'hello', 'GCC-XH1-AAAA', '0;P', '1;2;3', '0;P;c;99999999999;;;']) {
      expect(() => parseValorantCode(bad, en), JSON.stringify(bad)).toThrow(ValorantCodeError)
    }
    expect(() => parseValorantCode('GCC-XH1-AAAA', en)).toThrow(/Game Control Center/)
    expect(() => parseValorantCode('', en)).toThrow(/empty/i)
  })
})

describe('where a native crosshair can be set', () => {
  it('names the helper for each game', () => {
    expect(nativeHelperFor('counter-strike-2')).toBe('cs2')
    expect(nativeHelperFor('valorant')).toBe('valorant')
    for (const id of ['overwatch-2', 'apex-legends', 'marvel-rivals', 'the-finals', 'deadlock', 'destiny-2', 'halo-infinite']) {
      expect(nativeHelperFor(id), id).toBe('in-game')
    }
    expect(nativeHelperFor('roblox')).toBe('none')
    expect(nativeHelperFor(null)).toBe('none')
  })

  it('in-game hints give the numbers to copy by eye and mark the setting names as unverified', () => {
    const h = inGameEditorHints(spec({ armLength: 7, thickness: 2, gap: 5, color: '#00ff66', opacity: 0.9 }), en)
    const text = h.values.map((v) => `${v.label}: ${v.value}`).join('\n')
    expect(text).toMatch(/Colour: #00ff66/)
    expect(text).toMatch(/Thickness: 2 px/)
    expect(text).toMatch(/Length: 7 px/)
    expect(text).toMatch(/Gap: 5 px/)
    expect(text).toMatch(/Opacity: 90%/)
    expect(h.verified).toBe(false)
    expect(h.caveat).toMatch(/not verified|unverified/i)
  })
})

describe('the honest note per game', () => {
  const dataDir = path.join(__dirname, '..', 'resources', 'game-presets')
  const load = (id: string): GamePreset => gamePresetSchema.parse(JSON.parse(fs.readFileSync(path.join(dataDir, `${id}.json`), 'utf8')))

  it('always carries the rules sentence', () => {
    expect(crosshairRulesNote(en.t)).toBe(
      'A crosshair overlay is a separate window, nothing is injected. Some games, anti-cheats and tournaments forbid crosshair overlays: check the game\'s rules; you use it at your own risk.'
    )
  })

  it('names the anti-cheat and says "not documented" when the data does', () => {
    const note = crosshairGameNote(load('counter-strike-2'), en.t)
    expect(note.antiCheat).toMatch(/Valve Anti-Cheat/)
    expect(note.overlayConcern).toBe('not-documented')
    expect(note.overlayLine).toBe('Overlay concerns: not documented.')
    expect(note.dataNote).toMatch(/separate click-through window/)
    const valorant = crosshairGameNote(load('valorant'), en.t)
    expect(valorant.antiCheat).toMatch(/Riot Vanguard/)
    expect(valorant.antiCheat).toMatch(/kernel/i)
  })

  it('lists an overlay concern when the data has one', () => {
    const p = load('counter-strike-2')
    const withConcern: GamePreset = { ...p, antiCheat: { ...(p.antiCheat as NonNullable<GamePreset['antiCheat']>), gccConcerns: ['overlay', 'gamma'] } }
    const note = crosshairGameNote(withConcern, en.t)
    expect(note.overlayConcern).toBe('listed')
    expect(note.overlayLine).toMatch(/listed/i)
  })

  it('says not documented when the game has no entry or no anti-cheat information', () => {
    expect(crosshairGameNote(null, en.t).overlayLine).toBe('Overlay concerns: not documented.')
    expect(crosshairGameNote(null, en.t).antiCheat).toMatch(/no library entry/i)
    const ow = crosshairGameNote(load('overwatch-2'), en.t)
    expect(ow.antiCheat).toMatch(/not documented/i)
    expect(ow.overlayLine).toBe('Overlay concerns: not documented.')
  })

  it('every shipped preset gets a note without throwing', () => {
    for (const f of fs.readdirSync(dataDir)) {
      if (f === 'index.json') continue
      const note = crosshairGameNote(load(f.replace(/\.json$/, '')), en.t)
      expect(note.antiCheat.length).toBeGreaterThan(0)
      expect(['listed', 'not-documented', 'none-listed']).toContain(note.overlayConcern)
    }
  })
})
