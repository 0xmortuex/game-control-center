/**
 * Squarified treemap (Bruls, Huizing, van Wijk). Pure geometry: items with a
 * positive value are laid out inside a rectangle so that the tiles are as
 * close to squares as possible, and their areas are proportional to the values.
 */
import type { TreemapInput, TreemapRect } from './tools'

interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** The worst (largest) aspect ratio of a row of areas laid along a side of length `side`. */
function worst(areas: readonly number[], sum: number, side: number): number {
  let min = Infinity
  let max = 0
  for (const a of areas) {
    if (a < min) min = a
    if (a > max) max = a
  }
  const s2 = side * side
  return Math.max((s2 * max) / (sum * sum), (sum * sum) / (s2 * min))
}

export function squarify(items: readonly TreemapInput[], width: number, height: number): TreemapRect[] {
  if (!(width > 0) || !(height > 0)) throw new Error('treemap area must have a positive width and height')
  const positive = items.filter((i) => i.value > 0).sort((a, b) => b.value - a.value)
  const total = positive.reduce((s, i) => s + i.value, 0)
  if (positive.length === 0 || total <= 0) return []
  const scale = (width * height) / total
  const sized = positive.map((i) => ({ id: i.id, area: i.value * scale }))

  const out: TreemapRect[] = []
  let box: Box = { x: 0, y: 0, w: width, h: height }
  let row: { id: number; area: number }[] = []

  const layoutRow = (): void => {
    if (row.length === 0) return
    const sum = row.reduce((s, r) => s + r.area, 0)
    if (box.w >= box.h) {
      // The row is a column on the left edge, as tall as the box.
      const colW = sum / box.h
      let y = box.y
      for (const r of row) {
        const h = r.area / colW
        out.push({ id: r.id, x: box.x, y, w: colW, h })
        y += h
      }
      box = { x: box.x + colW, y: box.y, w: Math.max(0, box.w - colW), h: box.h }
    } else {
      const rowH = sum / box.w
      let x = box.x
      for (const r of row) {
        const w = r.area / rowH
        out.push({ id: r.id, x, y: box.y, w, h: rowH })
        x += w
      }
      box = { x: box.x, y: box.y + rowH, w: box.w, h: Math.max(0, box.h - rowH) }
    }
    row = []
  }

  for (const item of sized) {
    const side = Math.min(box.w, box.h)
    const areas = row.map((r) => r.area)
    const sum = areas.reduce((s, a) => s + a, 0)
    if (row.length === 0 || worst([...areas, item.area], sum + item.area, side) <= worst(areas, sum, side)) {
      row.push(item)
    } else {
      layoutRow()
      row.push(item)
    }
  }
  layoutRow()
  return out
}
