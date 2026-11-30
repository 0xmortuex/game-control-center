import { describe, expect, it } from 'vitest'
import {
  CrosshairCodeError,
  crosshairToFileText,
  decodeShareCode,
  encodeShareCode,
  parseCrosshairFileText,
  parseCrosshairText,
  SHARE_CODE_PREFIX
} from '../src/shared/crosshair-codes'
import { DEFAULT_CROSSHAIR_SPEC, gridFromRows, STOCK_CROSSHAIRS } from '../src/shared/crosshair-presets'
import type { CrosshairSpec } from '../src/shared/schemas'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

const spec = (over: Partial<CrosshairSpec>): CrosshairSpec => ({ ...DEFAULT_CROSSHAIR_SPEC, ...over })

describe('share codes', () => {
  it('start with GCC-XH1- and round trip every stock preset exactly', () => {
    for (const c of STOCK_CROSSHAIRS) {
      const code = encodeShareCode(c.spec)
      expect(code.startsWith('GCC-XH1-')).toBe(true)
      expect(code).toMatch(/^GCC-XH1-[A-Za-z0-9_-]+$/)
      expect(decodeShareCode(code, en.t)).toEqual(c.spec)
    }
  })

  it('round trips awkward values: 15x15 grid, scale 1.35, opacity 0.35, rotation 359, colours', () => {
    const cells = Array.from({ length: 225 }, (_, i) => (i % 3 === 0 || i % 7 === 0 ? '1' : '0')).join('')
    const s = spec({
      style: 'grid',
      scale: 1.35,
      opacity: 0.35,
      rotation: 359,
      color: '#123abc',
      thickness: 12,
      armLength: 40,
      gap: 30,
      shadow: true,
      outline: { enabled: true, color: '#fedcba', thickness: 4 },
      centerDot: { enabled: true, size: 12 },
      grid: { size: 15, cells }
    })
    expect(decodeShareCode(encodeShareCode(s), en.t)).toEqual(s)
    const small = spec({ grid: gridFromRows(['010', '111', '010']) })
    expect(decodeShareCode(encodeShareCode(small), en.t)).toEqual(small)
  })

  it('is compact', () => {
    expect(encodeShareCode(DEFAULT_CROSSHAIR_SPEC).length).toBeLessThan(70)
  })

  it('ignores surrounding space and line breaks that a chat app adds', () => {
    const code = encodeShareCode(DEFAULT_CROSSHAIR_SPEC)
    expect(decodeShareCode(`  ${code.slice(0, 20)}\n${code.slice(20)}  `, en.t)).toEqual(DEFAULT_CROSSHAIR_SPEC)
  })

  const failure = (text: string): string => {
    try {
      decodeShareCode(text, en.t)
    } catch (err) {
      expect(err).toBeInstanceOf(CrosshairCodeError)
      return (err as Error).message
    }
    throw new Error('expected the code to be refused')
  }

  it('says what is wrong with bad input', () => {
    const good = encodeShareCode(DEFAULT_CROSSHAIR_SPEC)
    expect(failure('')).toMatch(/empty/)
    expect(failure('hello world')).toMatch(/not a Game Control Center crosshair code/)
    expect(failure('GCC-XH1-')).toMatch(/not a Game Control Center crosshair code|characters that cannot/)
    expect(failure('GCC-XH1-%%%')).toMatch(/characters that cannot/)
    expect(failure('GCC-XH2-AAAA')).toMatch(/version 2/)
    expect(failure('GCC-QQ1-AAAA')).toMatch(/not a crosshair code/)
    expect(failure('GCC-XH1-AAAA')).toMatch(/too short/)
    expect(failure(good.slice(0, good.length - 10))).toMatch(/does not check out|too short|wrong length|character/)
    // flip one character in the middle: the checksum must catch it
    const mid = SHARE_CODE_PREFIX.length + 10
    const flipped = `${good.slice(0, mid)}${good[mid] === 'A' ? 'B' : 'A'}${good.slice(mid + 1)}`
    expect(failure(flipped)).toMatch(/does not check out/)
  })
})

describe('crosshair files', () => {
  it('round trip a name and a spec', () => {
    const first = STOCK_CROSSHAIRS[0]
    if (!first) throw new Error('no stock presets')
    const text = crosshairToFileText('My dot', first.spec)
    const f = parseCrosshairFileText(text, en.t)
    expect(f).toEqual({ format: 'gcc-crosshair', version: 1, name: 'My dot', spec: first.spec })
  })

  it('gives clear errors for bad files', () => {
    expect(() => parseCrosshairFileText('{nope', en.t)).toThrow(/not valid JSON/)
    expect(() => parseCrosshairFileText('{"format":"something-else"}', en.t)).toThrow(/not a Game Control Center crosshair file/)
    expect(() => parseCrosshairFileText(JSON.stringify({ format: 'gcc-crosshair', version: 1, name: 'x', spec: { style: 'cross' } }), en.t)).toThrow(/not valid/)
    expect(() => parseCrosshairFileText(JSON.stringify({ format: 'gcc-crosshair', version: 2, name: 'x', spec: DEFAULT_CROSSHAIR_SPEC }), en.t)).toThrow(/not valid/)
  })

  it('parseCrosshairText takes a code or a file and refuses anything else with a sentence', () => {
    const code = encodeShareCode(DEFAULT_CROSSHAIR_SPEC)
    expect(parseCrosshairText(code, en.t, 'Pasted').spec).toEqual(DEFAULT_CROSSHAIR_SPEC)
    expect(parseCrosshairText(code, en.t, 'Pasted').name).toBe('Pasted')
    const file = crosshairToFileText('From file', DEFAULT_CROSSHAIR_SPEC)
    expect(parseCrosshairText(file, en.t).name).toBe('From file')
    expect(() => parseCrosshairText('0;P;c;5', en.t)).toThrow(CrosshairCodeError)
  })
})
