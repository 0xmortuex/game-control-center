import { describe, expect, it } from 'vitest'
import { blankGrid, DEFAULT_CROSSHAIR_SPEC, gridFromRows, resizeGrid, STOCK_CROSSHAIRS, stockCrosshair, toggleCell } from '../src/shared/crosshair-presets'
import { appDataSchema, crosshairSpecSchema, gameProfileSchema, userCrosshairSchema } from '../src/shared/schemas'
import { applySettingsPatch } from '../src/main/store'
import { legacyDefaultData } from './legacy-data'

describe('CrosshairSpec schema', () => {
  it('accepts the designer default and every stock preset', () => {
    expect(crosshairSpecSchema.safeParse(DEFAULT_CROSSHAIR_SPEC).success).toBe(true)
    for (const c of STOCK_CROSSHAIRS) {
      const r = crosshairSpecSchema.safeParse(c.spec)
      expect(r.success, `${c.id}: ${r.success ? '' : r.error.message}`).toBe(true)
    }
  })

  it('rejects out-of-range numbers, bad colours, unknown styles and extra keys', () => {
    const ok = (over: Record<string, unknown>): boolean => crosshairSpecSchema.safeParse({ ...DEFAULT_CROSSHAIR_SPEC, ...over }).success
    expect(ok({ armLength: 41 })).toBe(false)
    expect(ok({ thickness: 0 })).toBe(false)
    expect(ok({ thickness: 1.5 })).toBe(false)
    expect(ok({ opacity: 0.05 })).toBe(false)
    expect(ok({ scale: 5 })).toBe(false)
    expect(ok({ color: 'red' })).toBe(false)
    expect(ok({ color: '#FF0000' })).toBe(false)
    expect(ok({ style: 'star' })).toBe(false)
    expect(ok({ sneaky: 1 })).toBe(false)
    expect(ok({ grid: { size: 16, cells: '0'.repeat(256) } })).toBe(false)
    expect(ok({ grid: { size: 5, cells: '0'.repeat(24) } })).toBe(false)
    expect(ok({ grid: { size: 3, cells: '01x010101' } })).toBe(false)
    expect(ok({ grid: { size: 15, cells: '1'.repeat(225) } })).toBe(true)
  })
})

describe('crosshairs in the app data', () => {
  it('default data has the default hotkey, no default preset and no saved crosshairs', () => {
    const d = legacyDefaultData()
    expect(d.version).toBe(3)
    expect(d.crosshairs).toEqual([])
    expect(d.settings.crosshair).toEqual({ hotkey: 'CommandOrControl+Shift+X', defaultPresetId: null, displayId: null, offsetX: 0, offsetY: 0 })
  })

  it('refuses ids that start with stock- and duplicate ids', () => {
    const spec = DEFAULT_CROSSHAIR_SPEC
    expect(userCrosshairSchema.safeParse({ id: 'stock-mine', name: 'x', spec }).success).toBe(false)
    expect(userCrosshairSchema.safeParse({ id: 'user-a', name: '  ', spec }).success).toBe(false)
    const d = legacyDefaultData()
    const a = { id: 'user-a', name: 'A', spec }
    expect(appDataSchema.safeParse({ ...d, crosshairs: [a, a] }).success).toBe(false)
    expect(appDataSchema.safeParse({ ...d, crosshairs: [a, { ...a, id: 'user-b' }] }).success).toBe(true)
  })

  it('a game profile may carry a crosshair choice; it is optional and strict', () => {
    const g = legacyDefaultData().games[0]
    expect(gameProfileSchema.safeParse(g).success).toBe(true)
    expect(gameProfileSchema.safeParse({ ...g, crosshair: { presetId: 'stock-small-dot-green', show: false } }).success).toBe(true)
    expect(gameProfileSchema.safeParse({ ...g, crosshair: { presetId: 'stock-small-dot-green', show: true, auto: true } }).success).toBe(false)
    expect(gameProfileSchema.safeParse({ ...g, crosshair: { presetId: 'Bad Id', show: true } }).success).toBe(false)
  })

  it('the crosshair hotkey must be modifier(s) + one key', () => {
    const d = legacyDefaultData()
    const set = (hotkey: string): unknown => applySettingsPatch(d, { crosshair: { ...d.settings.crosshair, hotkey } })
    expect(() => set('CommandOrControl+Alt+C')).not.toThrow()
    expect(() => set('X')).toThrow()
    expect(() => set('CommandOrControl+Shift+Enter')).toThrow()
  })

  it('has 24 or more uniquely named stock presets, plainly named', () => {
    expect(STOCK_CROSSHAIRS.length).toBeGreaterThanOrEqual(24)
    expect(new Set(STOCK_CROSSHAIRS.map((c) => c.id)).size).toBe(STOCK_CROSSHAIRS.length)
    expect(new Set(STOCK_CROSSHAIRS.map((c) => c.name)).size).toBe(STOCK_CROSSHAIRS.length)
    for (const c of STOCK_CROSSHAIRS) expect(c.id.startsWith('stock-')).toBe(true)
    expect(stockCrosshair('stock-small-dot-green')?.name).toBe('Small dot, green')
    expect(stockCrosshair('nope')).toBeUndefined()
    const names = STOCK_CROSSHAIRS.map((c) => c.name).join(' | ')
    for (const word of ['Open cross', 'Classic cross', 'Ring', 'T-shape', 'Small dot', 'Chevron', 'Square']) expect(names).toContain(word)
    // every style is covered by at least one preset
    expect(new Set(STOCK_CROSSHAIRS.map((c) => c.spec.style)).size).toBe(8)
  })
})

describe('pixel grid helpers', () => {
  it('toggle flips one cell and refuses cells outside the grid', () => {
    const g = blankGrid(3)
    expect(toggleCell(g, 1, 1).cells).toBe('000010000')
    expect(toggleCell(toggleCell(g, 1, 1), 1, 1)).toEqual(g)
    expect(() => toggleCell(g, 3, 0)).toThrow(/outside/)
  })

  it('resize keeps the old picture centred, grows with empty cells and shrinks by cutting the edges', () => {
    const plus = gridFromRows(['010', '111', '010'])
    expect(resizeGrid(plus, 5)).toEqual({ size: 5, cells: '0000000100011100010000000' })
    expect(resizeGrid(resizeGrid(plus, 5), 3)).toEqual(plus)
    expect(resizeGrid(plus, 15).cells).toHaveLength(225)
    expect(() => resizeGrid(plus, 16)).toThrow()
    expect(() => resizeGrid(plus, 2)).toThrow()
  })

  it('gridFromRows refuses ragged or non 0/1 input', () => {
    expect(() => gridFromRows(['01', '10'])).toThrow()
    expect(() => gridFromRows(['010', '11', '010'])).toThrow()
    expect(() => gridFromRows(['010', '1x1', '010'])).toThrow()
  })
})
