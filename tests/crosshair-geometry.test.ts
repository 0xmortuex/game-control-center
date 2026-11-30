import { describe, expect, it } from 'vitest'
import { buildLayout, chooseDisplay, crosshairWindowBounds, MIN_WINDOW_DIP, WINDOW_PAD, type DisplayGeometry, type Shape } from '../src/shared/crosshair-geometry'
import { DEFAULT_CROSSHAIR_SPEC, STOCK_CROSSHAIRS } from '../src/shared/crosshair-presets'
import type { CrosshairSpec } from '../src/shared/schemas'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

const spec = (over: Partial<CrosshairSpec>): CrosshairSpec => ({ ...DEFAULT_CROSSHAIR_SPEC, outline: { ...DEFAULT_CROSSHAIR_SPEC.outline, enabled: false }, ...over })
const rects = (shapes: Shape[]): { x: number; y: number; w: number; h: number }[] =>
  shapes.flatMap((s) => (s.kind === 'rect' ? [{ x: s.x, y: s.y, w: s.w, h: s.h }] : []))

describe('crosshair layout', () => {
  it('draws four arms around a gap, in whole pixels, symmetric about the centre for even thickness', () => {
    const l = buildLayout(spec({ style: 'gap-cross', armLength: 6, thickness: 2, gap: 4 }))
    expect(rects(l.fill)).toEqual([
      { x: 5, y: -1, w: 6, h: 2 },
      { x: -11, y: -1, w: 6, h: 2 },
      { x: -1, y: 5, w: 2, h: 6 },
      { x: -1, y: -11, w: 2, h: 6 }
    ])
    expect(l.halfExtent).toBe(11)
  })

  it('a plain cross is two continuous bars', () => {
    const l = buildLayout(spec({ style: 'cross', armLength: 8, thickness: 2, gap: 9 }))
    expect(rects(l.fill)).toEqual([
      { x: -9, y: -1, w: 18, h: 2 },
      { x: -1, y: -9, w: 2, h: 18 }
    ])
  })

  it('a T has no upward arm', () => {
    const l = buildLayout(spec({ style: 't-shape', armLength: 6, thickness: 2, gap: 3 }))
    expect(rects(l.fill)).toHaveLength(3)
    expect(Math.min(...rects(l.fill).map((r) => r.y))).toBe(-1)
  })

  it('the dot style is a square of the thickness; the centre dot is added to line styles only', () => {
    expect(rects(buildLayout(spec({ style: 'dot', thickness: 4 })).fill)).toEqual([{ x: -2, y: -2, w: 4, h: 4 }])
    const withDot = buildLayout(spec({ style: 'gap-cross', centerDot: { enabled: true, size: 3 } }))
    expect(rects(withDot.fill)).toContainEqual({ x: -1, y: -1, w: 3, h: 3 })
    const dotStyle = buildLayout(spec({ style: 'dot', thickness: 2, centerDot: { enabled: true, size: 6 } }))
    expect(rects(dotStyle.fill)).toHaveLength(1)
  })

  it('scale multiplies and rounds to whole pixels, never below one pixel', () => {
    const l = buildLayout(spec({ style: 'gap-cross', armLength: 5, thickness: 1, gap: 2, scale: 0.5 }))
    for (const r of rects(l.fill)) {
      for (const v of [r.x, r.y, r.w, r.h]) expect(Number.isInteger(v)).toBe(true)
      expect(Math.min(r.w, r.h)).toBeGreaterThanOrEqual(1)
    }
    const big = buildLayout(spec({ style: 'gap-cross', armLength: 6, thickness: 2, gap: 4, scale: 2 }))
    expect(rects(big.fill)[0]).toEqual({ x: 10, y: -2, w: 12, h: 4 })
  })

  it('the outline grows every rectangle by its thickness and counts in the extent', () => {
    const plain = buildLayout(spec({ style: 'cross', armLength: 4, thickness: 2 }))
    const outlined = buildLayout(spec({ style: 'cross', armLength: 4, thickness: 2, outline: { enabled: true, color: '#000000', thickness: 2 } }))
    expect(outlined.outline).toHaveLength(plain.fill.length)
    expect(rects(outlined.outline)[0]).toEqual({ x: -7, y: -3, w: 14, h: 6 })
    expect(outlined.halfExtent).toBe(plain.halfExtent + 2)
    expect(plain.outline).toEqual([])
  })

  it('the shadow offsets by one pixel (more at larger scale) and widens the extent', () => {
    const none = buildLayout(spec({ style: 'dot', thickness: 4 }))
    const sh = buildLayout(spec({ style: 'dot', thickness: 4, shadow: true }))
    expect(sh.shadowOffset).toBe(1)
    expect(sh.halfExtent).toBe(none.halfExtent + 1)
    expect(buildLayout(spec({ style: 'dot', thickness: 4, shadow: true, scale: 3 })).shadowOffset).toBe(3)
    expect(none.shadowOffset).toBe(0)
  })

  it('a pixel grid becomes one cell per "1", centred', () => {
    const l = buildLayout(spec({ style: 'grid', thickness: 2, grid: { size: 3, cells: '010111010' } }))
    const r = rects(l.fill)
    expect(r).toHaveLength(5)
    expect(r[0]).toEqual({ x: -3 + 2, y: -3, w: 2, h: 2 })
    expect(Math.min(...r.map((q) => q.x))).toBe(-3)
    expect(l.halfExtent).toBe(3)
  })

  it('chevron rotation turns the points; ring and square size follow the arm length', () => {
    const up = buildLayout(spec({ style: 'chevron', armLength: 10, rotation: 0 }))
    const down = buildLayout(spec({ style: 'chevron', armLength: 10, rotation: 180 }))
    const pts = (l: ReturnType<typeof buildLayout>): [number, number][] => {
      const s = l.fill[0]
      if (s?.kind !== 'polyline') throw new Error('expected a polyline')
      return s.points
    }
    expect(pts(up)[0]?.[1] ?? 0).toBeGreaterThan(0)
    expect(pts(down)[0]?.[1] ?? 0).toBeLessThan(0)
    const ring = buildLayout(spec({ style: 'ring', armLength: 8, thickness: 2 }))
    expect(ring.fill[0]).toEqual({ kind: 'ring', r: 8, stroke: 2 })
    expect(ring.halfExtent).toBe(9)
    const sq = buildLayout(spec({ style: 'square', armLength: 8, thickness: 2 }))
    expect(Math.max(...rects(sq.fill).map((r) => Math.max(Math.abs(r.x), Math.abs(r.x + r.w))))).toBe(8)
  })

  it('every stock preset has something to draw and a finite extent', () => {
    for (const c of STOCK_CROSSHAIRS) {
      const l = buildLayout(c.spec)
      expect(l.fill.length, c.id).toBeGreaterThan(0)
      expect(l.halfExtent, c.id).toBeGreaterThan(0)
      expect(Number.isFinite(l.halfExtent)).toBe(true)
    }
  })
})

describe('overlay window bounds', () => {
  const display = (w: number, h: number, scaleFactor: number, x = 0, y = 0): DisplayGeometry => ({ bounds: { x, y, width: w, height: h }, scaleFactor })
  const centre = (b: { x: number; y: number; width: number; height: number }): { x: number; y: number } => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 })

  it.each([
    ['1080p at 100%', display(1920, 1080, 1)],
    ['1440p at 100%', display(2560, 1440, 1)],
    ['4K at 200%', display(1920, 1080, 2)],
    ['1440p at 125%', display(2048, 1152, 1.25)],
    ['ultrawide at 100%', display(3440, 1440, 1)],
    ['laptop 1366x768', display(1366, 768, 1)],
    ['odd size 1281x721', display(1281, 721, 1)]
  ])('centres exactly on %s', (_name, d) => {
    const b = crosshairWindowBounds(d, 11, 0, 0)
    const c = centre(b)
    expect(c.x).toBe(d.bounds.x + d.bounds.width / 2)
    expect(c.y).toBe(d.bounds.y + d.bounds.height / 2)
    expect(Number.isInteger(b.x)).toBe(true)
    expect(Number.isInteger(b.width)).toBe(true)
    // big enough for the drawing plus the margin
    expect(b.width * d.scaleFactor).toBeGreaterThanOrEqual(2 * (11 + WINDOW_PAD))
  })

  it('never asks for a window smaller than Windows will give, and the centre stays exact', () => {
    for (const d of [display(1920, 1080, 1), display(1920, 1080, 2), display(1281, 721, 1), display(1536, 864, 1.25)]) {
      const b = crosshairWindowBounds(d, 3, 0, 0)
      expect(b.width).toBeGreaterThanOrEqual(MIN_WINDOW_DIP)
      expect(b.height).toBeGreaterThanOrEqual(MIN_WINDOW_DIP)
      expect(b.x + b.width / 2).toBe(d.bounds.x + d.bounds.width / 2)
      expect(b.y + b.height / 2).toBe(d.bounds.y + d.bounds.height / 2)
    }
  })

  it('works on a second monitor that is left of or below the primary', () => {
    const left = display(1920, 1080, 1, -1920, 0)
    expect(centre(crosshairWindowBounds(left, 8, 0, 0))).toEqual({ x: -960, y: 540 })
    const below = display(1920, 1080, 1.5, 100, 1080)
    const c = centre(crosshairWindowBounds(below, 8, 0, 0))
    expect(c.x).toBe(100 + 960)
    expect(c.y).toBe(1080 + 540)
  })

  it('applies pixel offsets in physical pixels, converted to DIPs and rounded', () => {
    const d = display(1920, 1080, 1)
    const base = crosshairWindowBounds(d, 8, 0, 0)
    const moved = crosshairWindowBounds(d, 8, 10, -4)
    expect(moved.x - base.x).toBe(10)
    expect(moved.y - base.y).toBe(-4)
    const hi = display(1920, 1080, 2)
    const b2 = crosshairWindowBounds(hi, 8, 0, 0)
    const m2 = crosshairWindowBounds(hi, 8, 10, -4)
    expect(m2.x - b2.x).toBe(5)
    expect(m2.y - b2.y).toBe(-2)
  })

  it('clamps absurd offsets to the allowed range', () => {
    const d = display(1920, 1080, 1)
    const base = crosshairWindowBounds(d, 8, 0, 0)
    expect(crosshairWindowBounds(d, 8, 99999, 0).x - base.x).toBe(600)
  })

  it('rejects a display with no scale factor', () => {
    expect(() => crosshairWindowBounds(display(1920, 1080, 0), 8, 0, 0)).toThrow(/scale factor/)
  })
})

describe('choosing the display', () => {
  const a = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }
  const b = { id: 2, bounds: { x: 1920, y: 0, width: 2560, height: 1440 } }

  it('uses the display the owner chose, and raises when it is gone instead of picking another', () => {
    expect(chooseDisplay([a, b], 1, 2, null, en.t)).toEqual({ display: b, how: 'chosen' })
    expect(() => chooseDisplay([a], 1, 2, null, en.t)).toThrow(/not connected/)
  })

  it('automatic: the display holding most of the game window, else the primary', () => {
    expect(chooseDisplay([a, b], 1, null, { x: 2000, y: 100, width: 1000, height: 800 }, en.t)).toEqual({ display: b, how: 'game-window' })
    expect(chooseDisplay([a, b], 1, null, { x: 1800, y: 0, width: 400, height: 400 }, en.t).display).toBe(b)
    expect(chooseDisplay([a, b], 1, null, { x: 1700, y: 0, width: 400, height: 400 }, en.t).display).toBe(a)
    expect(chooseDisplay([a, b], 1, null, null, en.t)).toEqual({ display: a, how: 'primary' })
    expect(chooseDisplay([a, b], 1, null, { x: 9000, y: 9000, width: 10, height: 10 }, en.t)).toEqual({ display: a, how: 'primary' })
  })

  it('says so when there is no display at all', () => {
    expect(() => chooseDisplay([], null, null, null, en.t)).toThrow(/No display was found/)
  })
})
