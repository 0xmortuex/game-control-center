/**
 * Stock crosshairs that ship with the app. They are plain shapes with plain names; none of
 * them is any player's or any game's settings. Ids start with "stock-" and are never stored in
 * data.json (only the owner's own presets are).
 */
import type { CrosshairSpec } from './crosshair-schema'
import type { Translate } from './i18n'
import { crosshair as enCrosshair } from './i18n/en/crosshair'

export interface StockCrosshair {
  id: string
  name: string
  spec: CrosshairSpec
}

export const STOCK_ID_PREFIX = 'stock-'

export function blankGrid(size: number): { size: number; cells: string } {
  return { size, cells: '0'.repeat(size * size) }
}

/** A grid from rows of "0"/"1" text, e.g. ["010", "111", "010"]. */
export function gridFromRows(rows: readonly string[]): { size: number; cells: string } {
  const size = rows.length
  const cells = rows.join('')
  if (size < 3 || size > 15 || rows.some((r) => r.length !== size) || !/^[01]+$/.test(cells)) {
    throw new Error('a crosshair grid is 3x3 to 15x15 with only 0 and 1')
  }
  return { size, cells }
}

const PLUS_5 = gridFromRows(['00100', '00100', '11111', '00100', '00100'])

/** The designer starts from this. */
export const DEFAULT_CROSSHAIR_SPEC: CrosshairSpec = {
  style: 'gap-cross',
  armLength: 6,
  thickness: 2,
  gap: 4,
  outline: { enabled: true, color: '#000000', thickness: 1 },
  centerDot: { enabled: false, size: 2 },
  opacity: 1,
  color: '#00ff66',
  scale: 1,
  rotation: 0,
  shadow: false,
  grid: PLUS_5
}

function make(over: Partial<Omit<CrosshairSpec, 'outline' | 'centerDot'>> & { outline?: Partial<CrosshairSpec['outline']>; centerDot?: Partial<CrosshairSpec['centerDot']> }): CrosshairSpec {
  const { outline, centerDot, ...rest } = over
  return {
    ...DEFAULT_CROSSHAIR_SPEC,
    ...rest,
    outline: { ...DEFAULT_CROSSHAIR_SPEC.outline, ...outline },
    centerDot: { ...DEFAULT_CROSSHAIR_SPEC.centerDot, ...centerDot }
  }
}

const WHITE = '#ffffff'
const GREEN = '#00ff66'
const CYAN = '#00e5ff'
const YELLOW = '#ffe600'
const RED = '#ff3b3b'
const PINK = '#ff4fd8'

const DIAMOND_7 = gridFromRows(['0001000', '0010100', '0100010', '1000001', '0100010', '0010100', '0001000'])
const X_7 = gridFromRows(['1000001', '0100010', '0010100', '0001000', '0010100', '0100010', '1000001'])
const BRACKETS_9 = gridFromRows(['111000111', '100000001', '100000001', '000000000', '000010000', '000000000', '100000001', '100000001', '111000111'])

export const STOCK_CROSSHAIRS: readonly StockCrosshair[] = [
  { id: 'stock-small-dot-green', name: 'Small dot, green', spec: make({ style: 'dot', thickness: 2, color: GREEN }) },
  { id: 'stock-small-dot-white', name: 'Small dot, white', spec: make({ style: 'dot', thickness: 2, color: WHITE }) },
  { id: 'stock-large-dot-red', name: 'Large dot, red', spec: make({ style: 'dot', thickness: 4, color: RED }) },
  { id: 'stock-classic-cross-white', name: 'Classic cross, white', spec: make({ style: 'cross', armLength: 8, thickness: 2, color: WHITE }) },
  { id: 'stock-classic-cross-green', name: 'Classic cross, green', spec: make({ style: 'cross', armLength: 8, thickness: 2, color: GREEN }) },
  { id: 'stock-thin-cross-cyan', name: 'Thin cross, cyan', spec: make({ style: 'cross', armLength: 10, thickness: 1, color: CYAN }) },
  { id: 'stock-open-cross-green', name: 'Open cross, green', spec: make({ style: 'gap-cross', armLength: 6, thickness: 2, gap: 4, color: GREEN }) },
  { id: 'stock-open-cross-white', name: 'Open cross, white', spec: make({ style: 'gap-cross', armLength: 6, thickness: 2, gap: 4, color: WHITE }) },
  { id: 'stock-open-cross-cyan', name: 'Open cross, cyan', spec: make({ style: 'gap-cross', armLength: 5, thickness: 2, gap: 3, color: CYAN }) },
  { id: 'stock-open-cross-large-yellow', name: 'Open cross, large, yellow', spec: make({ style: 'gap-cross', armLength: 10, thickness: 3, gap: 6, color: YELLOW }) },
  { id: 'stock-open-cross-dot-green', name: 'Open cross with dot, green', spec: make({ style: 'gap-cross', armLength: 6, thickness: 2, gap: 5, color: GREEN, centerDot: { enabled: true, size: 2 } }) },
  { id: 'stock-open-cross-pink', name: 'Open cross, pink', spec: make({ style: 'gap-cross', armLength: 7, thickness: 2, gap: 4, color: PINK }) },
  { id: 'stock-tiny-cross-white', name: 'Tiny cross, white', spec: make({ style: 'gap-cross', armLength: 3, thickness: 1, gap: 2, color: WHITE, outline: { enabled: false } }) },
  { id: 'stock-ring-white', name: 'Ring, white', spec: make({ style: 'ring', armLength: 8, thickness: 1, color: WHITE }) },
  { id: 'stock-ring-small-cyan', name: 'Ring, small, cyan', spec: make({ style: 'ring', armLength: 5, thickness: 1, color: CYAN }) },
  { id: 'stock-ring-dot-red', name: 'Ring with dot, red', spec: make({ style: 'ring', armLength: 10, thickness: 2, color: RED, centerDot: { enabled: true, size: 2 } }) },
  { id: 'stock-t-shape-green', name: 'T-shape, green', spec: make({ style: 't-shape', armLength: 6, thickness: 2, gap: 3, color: GREEN }) },
  { id: 'stock-t-shape-white', name: 'T-shape, white', spec: make({ style: 't-shape', armLength: 7, thickness: 2, gap: 4, color: WHITE }) },
  { id: 'stock-t-shape-dot-yellow', name: 'T-shape with dot, yellow', spec: make({ style: 't-shape', armLength: 6, thickness: 2, gap: 4, color: YELLOW, centerDot: { enabled: true, size: 2 } }) },
  { id: 'stock-chevron-red', name: 'Chevron, red', spec: make({ style: 'chevron', armLength: 10, thickness: 2, gap: 0, rotation: 0, color: RED }) },
  { id: 'stock-chevron-white', name: 'Chevron, white', spec: make({ style: 'chevron', armLength: 12, thickness: 2, gap: 0, rotation: 0, color: WHITE }) },
  { id: 'stock-chevron-down-cyan', name: 'Chevron pointing down, cyan', spec: make({ style: 'chevron', armLength: 10, thickness: 2, gap: 0, rotation: 180, color: CYAN }) },
  { id: 'stock-square-white', name: 'Square, white', spec: make({ style: 'square', armLength: 8, thickness: 1, color: WHITE }) },
  { id: 'stock-square-dot-green', name: 'Square with dot, green', spec: make({ style: 'square', armLength: 12, thickness: 2, color: GREEN, centerDot: { enabled: true, size: 2 } }) },
  { id: 'stock-plus-grid-white', name: 'Plus (pixel grid), white', spec: make({ style: 'grid', thickness: 1, color: WHITE, grid: PLUS_5 }) },
  { id: 'stock-diamond-grid-cyan', name: 'Diamond (pixel grid), cyan', spec: make({ style: 'grid', thickness: 1, color: CYAN, grid: DIAMOND_7 }) },
  { id: 'stock-x-grid-yellow', name: 'X (pixel grid), yellow', spec: make({ style: 'grid', thickness: 1, color: YELLOW, grid: X_7 }) },
  { id: 'stock-corners-grid-green', name: 'Corners with dot (pixel grid), green', spec: make({ style: 'grid', thickness: 1, color: GREEN, grid: BRACKETS_9 }) },
  { id: 'stock-cross-shadow-white', name: 'Cross with shadow, white', spec: make({ style: 'gap-cross', armLength: 6, thickness: 2, gap: 4, color: WHITE, outline: { enabled: false }, shadow: true }) },
  { id: 'stock-high-visibility-yellow', name: 'High visibility cross, yellow', spec: make({ style: 'gap-cross', armLength: 8, thickness: 3, gap: 5, color: YELLOW, outline: { enabled: true, color: '#000000', thickness: 2 } }) }
]

export function stockCrosshair(id: string): StockCrosshair | undefined {
  return STOCK_CROSSHAIRS.find((c) => c.id === id)
}

type StockSuffix<K> = K extends `stock.${infer S}` ? S : never
/** The part after "stock-" of every stock crosshair that has a translated name ("small-dot-green"). */
type StockNameId = StockSuffix<keyof typeof enCrosshair>

function isStockNameId(s: string): s is StockNameId {
  return Object.hasOwn(enCrosshair, `stock.${s}`)
}

/**
 * The name to show for a crosshair: a stock one's name in the app's language (the data keeps the English
 * name), the owner's own crosshairs exactly as they named them.
 */
export function crosshairName(c: { id: string; name: string }, t: Translate): string {
  if (!c.id.startsWith(STOCK_ID_PREFIX) || !stockCrosshair(c.id)) return c.name
  const suffix = c.id.slice(STOCK_ID_PREFIX.length)
  return isStockNameId(suffix) ? t(`crosshair.stock.${suffix}`) : c.name
}

/** The colour swatches offered in the designer (the hex box takes any colour). Each has a name `crosshair.color.<id>`. */
export const COLOR_PALETTE = [
  { id: 'white', hex: '#ffffff' },
  { id: 'green', hex: '#00ff66' },
  { id: 'cyan', hex: '#00e5ff' },
  { id: 'yellow', hex: '#ffe600' },
  { id: 'orange', hex: '#ff9f1a' },
  { id: 'red', hex: '#ff3b3b' },
  { id: 'pink', hex: '#ff4fd8' },
  { id: 'purple', hex: '#a78bfa' },
  { id: 'blue', hex: '#3b82f6' },
  { id: 'black', hex: '#000000' }
] as const

/** A crosshair by id: a stock one, or one of the owner's saved ones. */
export function findCrosshair(saved: readonly { id: string; name: string; spec: CrosshairSpec }[], id: string): { id: string; name: string; spec: CrosshairSpec } | null {
  return stockCrosshair(id) ?? saved.find((c) => c.id === id) ?? null
}

/** A grid resized to `size` x `size`; the old cells stay centred and anything that no longer fits is dropped. */
export function resizeGrid(grid: { size: number; cells: string }, size: number): { size: number; cells: string } {
  if (size < 3 || size > 15 || !Number.isInteger(size)) throw new Error('a crosshair grid is 3x3 to 15x15')
  const out: string[] = Array.from({ length: size * size }, () => '0')
  const shift = Math.floor((size - grid.size) / 2)
  for (let r = 0; r < grid.size; r++) {
    for (let c = 0; c < grid.size; c++) {
      const rr = r + shift
      const cc = c + shift
      if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue
      out[rr * size + cc] = grid.cells[r * grid.size + c] ?? '0'
    }
  }
  return { size, cells: out.join('') }
}

/** Flip one cell. */
export function toggleCell(grid: { size: number; cells: string }, row: number, col: number): { size: number; cells: string } {
  if (row < 0 || col < 0 || row >= grid.size || col >= grid.size) throw new Error('that cell is outside the grid')
  const i = row * grid.size + col
  return { size: grid.size, cells: `${grid.cells.slice(0, i)}${grid.cells[i] === '1' ? '0' : '1'}${grid.cells.slice(i + 1)}` }
}

/** Plain name of a style, for lists and menus. */
export function crosshairStyleLabel(style: CrosshairSpec['style'], t: Translate): string {
  return t(`crosshair.style.${style}`)
}
