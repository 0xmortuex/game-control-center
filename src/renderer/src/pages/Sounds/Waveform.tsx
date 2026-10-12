import { useRef, type PointerEvent, type ReactNode } from 'react'
import { fractionToMs, msToFraction } from '../../../../shared/sound-trim'

/** The waveform of a sound with two draggable trim handles (and number fields for keyboard use, in the editor). */
export function Waveform({
  peaks,
  durationMs,
  startMs,
  endMs,
  onChange,
  label
}: {
  peaks: number[]
  durationMs: number
  /** null = from the start. */
  startMs: number | null
  /** null = to the end. */
  endMs: number | null
  onChange: (startMs: number | null, endMs: number | null) => void
  label: string
}): ReactNode {
  const box = useRef<HTMLDivElement>(null)
  const start = startMs ?? 0
  const end = endMs ?? durationMs
  const from = msToFraction(start, durationMs)
  const to = msToFraction(end, durationMs)

  const fractionAt = (e: PointerEvent): number => {
    const r = box.current?.getBoundingClientRect()
    if (!r || r.width === 0) return 0
    return (e.clientX - r.left) / r.width
  }
  const drag = (which: 'start' | 'end') => ({
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      e.currentTarget.setPointerCapture(e.pointerId)
    },
    onPointerMove: (e: PointerEvent<HTMLDivElement>) => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
      const ms = fractionToMs(fractionAt(e), durationMs)
      if (which === 'start') onChange(ms <= 0 ? null : Math.min(ms, end - 50), endMs)
      else onChange(startMs, ms >= durationMs ? null : Math.max(ms, start + 50))
    }
  })

  const w = peaks.length
  return (
    <div className="wave" ref={box} role="img" aria-label={label}>
      <svg viewBox={`0 0 ${w} 100`} preserveAspectRatio="none" aria-hidden="true">
        {peaks.map((p, i) => {
          const h = Math.max(1.5, p * 96)
          return <rect key={i} x={i + 0.1} y={50 - h / 2} width={0.8} height={h} className={i / w >= from && i / w <= to ? 'on' : 'off'} />
        })}
      </svg>
      <div className="wave-handle" style={{ left: `${from * 100}%` }} {...drag('start')} aria-hidden="true" />
      <div className="wave-handle" style={{ left: `${to * 100}%` }} {...drag('end')} aria-hidden="true" />
    </div>
  )
}
