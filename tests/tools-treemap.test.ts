import { describe, expect, it } from 'vitest'
import { squarify } from '../src/shared/treemap'

const need = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error('expected a value')
  return v
}
const W = 400
const H = 250

describe('squarify', () => {
  it('fills the rectangle exactly, with areas proportional to values', () => {
    const items = [
      { id: 1, value: 600 },
      { id: 2, value: 300 },
      { id: 3, value: 100 },
      { id: 4, value: 80 },
      { id: 5, value: 20 }
    ]
    const rects = squarify(items, W, H)
    expect(rects).toHaveLength(5)
    const total = items.reduce((s, i) => s + i.value, 0)
    let area = 0
    for (const r of rects) {
      const v = items.find((i) => i.id === r.id)?.value ?? 0
      expect(r.w * r.h).toBeCloseTo((v / total) * W * H, 3)
      expect(r.x).toBeGreaterThanOrEqual(-1e-9)
      expect(r.y).toBeGreaterThanOrEqual(-1e-9)
      expect(r.x + r.w).toBeLessThanOrEqual(W + 1e-6)
      expect(r.y + r.h).toBeLessThanOrEqual(H + 1e-6)
      area += r.w * r.h
    }
    expect(area).toBeCloseTo(W * H, 3)
  })

  it('never overlaps tiles', () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ id: i, value: (i % 7) + 1 + i }))
    const rects = squarify(items, W, H)
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = need(rects[i])
        const b = need(rects[j])
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        expect(ox > 1e-6 && oy > 1e-6).toBe(false)
      }
    }
  })

  it('keeps tiles reasonably square for even input', () => {
    const rects = squarify(Array.from({ length: 16 }, (_, i) => ({ id: i, value: 10 })), 400, 400)
    for (const r of rects) expect(Math.max(r.w / r.h, r.h / r.w)).toBeLessThan(1.01)
  })

  it('ignores zero and negative values and handles an empty list', () => {
    expect(squarify([], W, H)).toEqual([])
    expect(squarify([{ id: 1, value: 0 }], W, H)).toEqual([])
    expect(squarify([{ id: 1, value: -5 }, { id: 2, value: 10 }], W, H).map((r) => r.id)).toEqual([2])
  })

  it('one item takes the whole area', () => {
    expect(squarify([{ id: 9, value: 5 }], W, H)).toEqual([{ id: 9, x: 0, y: 0, w: W, h: H }])
  })

  it('refuses an area without size', () => {
    expect(() => squarify([{ id: 1, value: 1 }], 0, 10)).toThrow(/positive/)
  })
})
