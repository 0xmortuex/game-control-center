import type { ReactNode } from 'react'
import { buildLayout, type Shape } from '../../../shared/crosshair-geometry'
import type { CrosshairSpec } from '../../../shared/schemas'

function paint(shape: Shape, color: string, key: string): ReactNode {
  switch (shape.kind) {
    case 'rect':
      return <rect key={key} x={shape.x} y={shape.y} width={shape.w} height={shape.h} fill={color} shapeRendering="crispEdges" />
    case 'ring':
      return <circle key={key} cx={0} cy={0} r={shape.r} fill="none" stroke={color} strokeWidth={shape.stroke} />
    case 'polyline':
      return (
        <polyline
          key={key}
          points={shape.points.map(([x, y]) => `${x},${y}`).join(' ')}
          fill="none"
          stroke={color}
          strokeWidth={shape.stroke}
          strokeLinejoin="miter"
          strokeLinecap="butt"
        />
      )
  }
}

/**
 * Draws a crosshair. `viewW` x `viewH` are PHYSICAL pixels around the centre; each physical pixel
 * is `unit` CSS pixels wide (1 / devicePixelRatio in the overlay window, the zoom in the designer),
 * so the drawing stays on whole device pixels.
 */
export function CrosshairSvg({ spec, viewW, viewH, unit, label }: { spec: CrosshairSpec; viewW: number; viewH: number; unit: number; label?: string }): ReactNode {
  const layout = buildLayout(spec)
  return (
    <svg
      width={viewW * unit}
      height={viewH * unit}
      viewBox={`${-viewW / 2} ${-viewH / 2} ${viewW} ${viewH}`}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      style={{ display: 'block' }}
    >
      <g opacity={spec.opacity}>
        {layout.shadow.length > 0 && (
          <g transform={`translate(${layout.shadowOffset} ${layout.shadowOffset})`} opacity={0.55}>
            {layout.shadow.map((s, i) => paint(s, '#000000', `s${i}`))}
          </g>
        )}
        {layout.outline.map((s, i) => paint(s, spec.outline.color, `o${i}`))}
        {layout.fill.map((s, i) => paint(s, spec.color, `f${i}`))}
      </g>
    </svg>
  )
}
