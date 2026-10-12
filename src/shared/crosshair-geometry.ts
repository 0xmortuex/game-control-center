/**
 * Pure crosshair maths: what to draw (shapes in whole physical pixels, relative to the
 * centre) and where the overlay window goes on a display. No Electron, no DOM, no zod.
 *
 * Pixel conventions
 *  - The origin is a pixel BOUNDARY at the middle of the window. A line of even thickness is
 *    symmetric about it; a line of odd thickness covers one pixel more on the right/bottom
 *    ([-floor(t/2), t - floor(t/2))). So odd lines sit half a pixel right/down of the exact
 *    display centre. That keeps every edge on a whole pixel (crisp) instead of blurring.
 *  - Lengths are physical pixels; `scale` multiplies them and results are rounded to whole pixels.
 */
import { CROSSHAIR_LIMITS, type CrosshairSpec } from './crosshair-schema'

export type Shape =
  | { kind: 'rect'; x: number; y: number; w: number; h: number }
  | { kind: 'ring'; r: number; stroke: number }
  | { kind: 'polyline'; points: [number, number][]; stroke: number }

export interface CrosshairLayout {
  /** Painted in the crosshair colour. */
  fill: Shape[]
  /** Painted first in the outline colour (empty when the outline is off). */
  outline: Shape[]
  /** Painted first, offset by shadowOffset, in black (empty when the shadow is off). */
  shadow: Shape[]
  shadowOffset: number
  /** Whole pixels from the centre to the farthest painted edge, outline and shadow included. */
  halfExtent: number
}

const rect = (x: number, y: number, w: number, h: number): Shape => ({ kind: 'rect', x, y, w, h })

function grow(s: Shape, o: number): Shape {
  switch (s.kind) {
    case 'rect':
      return rect(s.x - o, s.y - o, s.w + 2 * o, s.h + 2 * o)
    case 'ring':
      return { kind: 'ring', r: s.r, stroke: s.stroke + 2 * o }
    case 'polyline':
      return { kind: 'polyline', points: s.points, stroke: s.stroke + 2 * o }
  }
}

/** Farthest distance from the origin, in pixels, that a shape can paint. */
function reach(s: Shape): number {
  switch (s.kind) {
    case 'rect':
      return Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.x + s.w), Math.abs(s.y + s.h))
    case 'ring':
      return s.r + s.stroke / 2
    case 'polyline':
      // The stroke's miter at the apex can poke out farther than half the stroke width.
      return Math.max(...s.points.map(([x, y]) => Math.hypot(x, y))) + s.stroke
  }
}

export function buildLayout(spec: CrosshairSpec): CrosshairLayout {
  const sc = (n: number): number => (n === 0 ? 0 : Math.max(1, Math.round(n * spec.scale)))
  const t = sc(spec.thickness)
  const arm = sc(spec.armLength)
  const gap = sc(spec.gap)
  const lo = Math.floor(t / 2) // pixels the line covers before the origin
  const hi = t - lo // and after it
  const fill: Shape[] = []

  const dot = (size: number): Shape => {
    const d = sc(size)
    const a = Math.floor(d / 2)
    return rect(-a, -a, d, d)
  }
  const arms = (sides: { left: boolean; right: boolean; up: boolean; down: boolean }): void => {
    if (arm === 0) return
    if (sides.right) fill.push(rect(hi + gap, -lo, arm, t))
    if (sides.left) fill.push(rect(-lo - gap - arm, -lo, arm, t))
    if (sides.down) fill.push(rect(-lo, hi + gap, t, arm))
    if (sides.up) fill.push(rect(-lo, -lo - gap - arm, t, arm))
  }

  switch (spec.style) {
    case 'cross':
      if (arm > 0) {
        fill.push(rect(-lo - arm, -lo, t + 2 * arm, t))
        fill.push(rect(-lo, -lo - arm, t, t + 2 * arm))
      }
      break
    case 'gap-cross':
      arms({ left: true, right: true, up: true, down: true })
      break
    case 't-shape':
      arms({ left: true, right: true, up: false, down: true })
      break
    case 'dot': {
      const a = Math.floor(t / 2)
      fill.push(rect(-a, -a, t, t))
      break
    }
    case 'ring':
      fill.push({ kind: 'ring', r: Math.max(1, arm), stroke: t })
      break
    case 'chevron': {
      const a = Math.max(1, arm) * Math.SQRT1_2
      const rad = (spec.rotation * Math.PI) / 180
      const rot = ([x, y]: [number, number]): [number, number] => [
        Math.round((x * Math.cos(rad) - y * Math.sin(rad)) * 100) / 100,
        Math.round((x * Math.sin(rad) + y * Math.cos(rad)) * 100) / 100
      ]
      fill.push({ kind: 'polyline', points: [rot([-a, a - gap]), rot([0, -gap]), rot([a, a - gap])], stroke: t })
      break
    }
    case 'square': {
      const half = Math.max(t, arm)
      fill.push(rect(-half, -half, 2 * half, t))
      fill.push(rect(-half, half - t, 2 * half, t))
      fill.push(rect(-half, -half + t, t, 2 * half - 2 * t))
      fill.push(rect(half - t, -half + t, t, 2 * half - 2 * t))
      break
    }
    case 'grid': {
      const n = spec.grid.size
      const cell = Math.max(1, t)
      const origin = -Math.floor((n * cell) / 2)
      for (let i = 0; i < spec.grid.cells.length; i++) {
        if (spec.grid.cells[i] !== '1') continue
        fill.push(rect(origin + (i % n) * cell, origin + Math.floor(i / n) * cell, cell, cell))
      }
      break
    }
  }
  // The centre dot belongs to the line styles; the dot style is the dot, the grid is drawn by hand.
  if (spec.centerDot.enabled && spec.style !== 'dot' && spec.style !== 'grid') fill.push(dot(spec.centerDot.size))

  const o = spec.outline.enabled ? sc(spec.outline.thickness) : 0
  const outline = o > 0 ? fill.map((s) => grow(s, o)) : []
  const shadowOffset = spec.shadow ? Math.max(1, Math.round(spec.scale)) : 0
  const shadow = spec.shadow ? (outline.length > 0 ? outline : fill) : []
  const base = Math.max(0, ...(outline.length > 0 ? outline : fill).map(reach))
  return { fill, outline, shadow, shadowOffset, halfExtent: Math.ceil(base) + shadowOffset }
}

// ---- where the window goes ------------------------------------------------------------------

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface DisplayGeometry {
  /** Device-independent pixels (what Electron reports). */
  bounds: Rect
  scaleFactor: number
}

/** Margin, in physical pixels, kept around the drawing so nothing is cut at the window edge. */
export const WINDOW_PAD = 2

/**
 * Smallest window, in DIPs. Windows would not make this window smaller than about 32 x 39 (measured
 * with Electron 44: a 28 x 28 request came back 32 x 39), which would put the drawing off centre,
 * so the window is never asked to be smaller than this and the drawing sits in the middle of it.
 */
export const MIN_WINDOW_DIP = 48

/**
 * Window bounds (DIP) that put the drawing's centre at the display centre plus the offset.
 * The window's width and height get the same parity as the display's, so the centre is exact
 * for whole-number scale factors. Offsets are physical pixels, rounded to whole DIPs
 * (at 150% one DIP is 1.5 pixels, so an offset of 1 pixel moves 1 DIP).
 */
export function crosshairWindowBounds(display: DisplayGeometry, halfExtent: number, offsetX: number, offsetY: number): Rect {
  if (!(display.scaleFactor > 0)) throw new Error(`bad display scale factor ${display.scaleFactor}`)
  const { bounds, scaleFactor: s } = display
  const phys = 2 * (Math.max(0, Math.ceil(halfExtent)) + WINDOW_PAD)
  const fit = (total: number): number => {
    let size = Math.max(MIN_WINDOW_DIP, Math.ceil(phys / s))
    if ((total - size) % 2 !== 0) size += 1
    return size
  }
  const width = fit(bounds.width)
  const height = fit(bounds.height)
  const lim = CROSSHAIR_LIMITS.offset
  const ox = Math.max(lim.min, Math.min(lim.max, offsetX))
  const oy = Math.max(lim.min, Math.min(lim.max, offsetY))
  return {
    x: bounds.x + (bounds.width - width) / 2 + Math.round(ox / s),
    y: bounds.y + (bounds.height - height) / 2 + Math.round(oy / s),
    width,
    height
  }
}

export type DisplayChoice<D> = { display: D; how: 'chosen' | 'game-window' | 'primary' }

/**
 * Which display the crosshair goes on.
 *  - `choice` (a display id): exactly that one; if it is not connected this throws, it never
 *    quietly uses another.
 *  - null (automatic): the display that holds most of the game's window (given in DIPs), else
 *    the primary display.
 */
export function chooseDisplay<D extends { id: number; bounds: Rect }>(
  displays: readonly D[],
  primaryId: number | null,
  choice: number | null,
  gameWindow: Rect | null
): DisplayChoice<D> {
  if (displays.length === 0) throw new Error('No display was found, so there is nowhere to draw the crosshair.')
  if (choice !== null) {
    const d = displays.find((x) => x.id === choice)
    if (!d) throw new Error('The display chosen for the crosshair is not connected. Pick another one on the Crosshair page, or choose Automatic.')
    return { display: d, how: 'chosen' }
  }
  if (gameWindow) {
    let best: D | null = null
    let bestArea = 0
    for (const d of displays) {
      const w = Math.min(d.bounds.x + d.bounds.width, gameWindow.x + gameWindow.width) - Math.max(d.bounds.x, gameWindow.x)
      const h = Math.min(d.bounds.y + d.bounds.height, gameWindow.y + gameWindow.height) - Math.max(d.bounds.y, gameWindow.y)
      const area = w > 0 && h > 0 ? w * h : 0
      if (area > bestArea) {
        best = d
        bestArea = area
      }
    }
    if (best) return { display: best, how: 'game-window' }
  }
  const primary = displays.find((d) => d.id === primaryId) ?? displays[0]
  if (!primary) throw new Error('No display was found, so there is nowhere to draw the crosshair.')
  return { display: primary, how: 'primary' }
}
