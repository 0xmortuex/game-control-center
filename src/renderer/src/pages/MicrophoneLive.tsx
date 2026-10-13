import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Activity } from 'lucide-react'
import { dbToFraction, EMPTY_METERS, type MicMeters } from '../../../shared/mic'
import { on } from '../api'
import { Badge, Card } from '../components/ui'

function Meter({ label, db, peakDb, unit = 'dB', floorDb = -60, ceilDb = 0, tone }: { label: string; db: number; peakDb?: number; unit?: string; floorDb?: number; ceilDb?: number; tone?: 'warn' }): ReactNode {
  const fill = dbToFraction(db, floorDb, ceilDb)
  const peak = peakDb === undefined ? null : dbToFraction(peakDb, floorDb, ceilDb)
  const shown = db <= -119 ? 'silent' : `${db.toFixed(1)} ${unit}`
  return (
    <div className="mic-meter">
      <span className="mic-meter-label">{label}</span>
      <div className="mic-bar" role="meter" aria-label={label} aria-valuemin={floorDb} aria-valuemax={ceilDb} aria-valuenow={Math.max(floorDb, Math.min(ceilDb, db))} aria-valuetext={shown}>
        <div className={`mic-bar-fill${tone === 'warn' ? ' warn' : ''}`} style={{ width: `${fill * 100}%` }} />
        {peak !== null && peak > 0 && <div className="mic-bar-peak" style={{ left: `${peak * 100}%` }} />}
      </div>
      <span className="mic-meter-value">{shown}</span>
    </div>
  )
}

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return v === '' ? fallback : v
}

/** Backing-store size that matches what is on screen: CSS size times the display scale (125%, 150%, 200%), so lines stay sharp and evenly thick. */
function fitCanvas(canvas: HTMLCanvasElement): number {
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr))
  const h = Math.max(1, Math.round(canvas.clientHeight * dpr))
  if (canvas.width !== w) canvas.width = w
  if (canvas.height !== h) canvas.height = h
  return dpr
}

function drawWave(canvas: HTMLCanvasElement, wave: number[] | null): void {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = fitCanvas(canvas)
  const w = canvas.width
  const h = canvas.height
  ctx.clearRect(0, 0, w, h)
  ctx.strokeStyle = cssVar('--panel-border-strong', '#555')
  ctx.lineWidth = dpr
  ctx.beginPath()
  ctx.moveTo(0, h / 2)
  ctx.lineTo(w, h / 2)
  ctx.stroke()
  if (!wave || wave.length === 0) return
  ctx.strokeStyle = cssVar('--accent', '#a99dff')
  ctx.lineWidth = 2 * dpr
  ctx.beginPath()
  wave.forEach((v, i) => {
    const x = (i / (wave.length - 1 || 1)) * w
    const y = h / 2 - v * (h / 2 - 3 * dpr)
    if (i === 0) ctx.moveTo(x, y)
    else ctx.lineTo(x, y)
  })
  ctx.stroke()
}

/** Live meters, the clipping counter and the waveform. Owns its own subscription so the page does not re-render at 20 Hz. */
export function MicLive({ running }: { running: boolean }): ReactNode {
  const [m, setM] = useState<MicMeters>(EMPTY_METERS)
  const canvas = useRef<HTMLCanvasElement>(null)
  const lastWave = useRef<number[] | null>(null)

  useEffect(() => {
    return on('mic:meters', (next) => {
      setM(next)
      if (next.wave) {
        lastWave.current = next.wave
        if (canvas.current) drawWave(canvas.current, next.wave)
      }
    })
  }, [])

  // Redraw when the card changes width (window resize, another display scale) so the backing store follows it.
  useEffect(() => {
    const el = canvas.current
    if (!el) return undefined
    const redraw = (): void => drawWave(el, lastWave.current)
    const ro = new ResizeObserver(redraw)
    ro.observe(el)
    // A change of display scale (window dragged to another monitor) fires resize without changing the CSS size.
    window.addEventListener('resize', redraw)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', redraw)
    }
  }, [])

  useEffect(() => {
    if (!running) {
      setM(EMPTY_METERS)
      lastWave.current = null
    }
    if (canvas.current) drawWave(canvas.current, running ? lastWave.current : null)
  }, [running])

  const noise = m.noise_clean === 'learning' ? 'Learning the room' : m.noise_clean === 'on' ? 'Noise clean on' : 'Noise clean off'
  return (
    <Card
      title="Live"
      icon={Activity}
      actions={
        <>
          <Badge tone={running ? 'ok' : 'default'} live={running}>
            {running ? 'Processing' : 'Stopped'}
          </Badge>
          {running && m.talking && <Badge tone="accent">Talking</Badge>}
        </>
      }
    >
      <div className="stack">
        <canvas ref={canvas} className="mic-wave" role="img" aria-label={running ? 'Waveform of the processed microphone' : 'Waveform (stopped)'} />
        <div className="mic-meters">
          <Meter label="Mic" db={m.mic_db} peakDb={m.mic_peak_db} />
          <Meter label="Output" db={m.out_db} peakDb={m.out_peak_db} />
          <Meter label="Squeeze" db={Math.abs(m.squeeze_db)} unit="dB" floorDb={0} ceilDb={20} />
          <Meter label="Boost" db={m.boost_db} unit="dB" floorDb={0} ceilDb={60} />
          <Meter label="Room floor" db={m.room_floor_db} />
        </div>
        <div className="row between">
          <span className="small muted">{running ? noise : 'Start the microphone to see levels.'}</span>
          <span className={m.clipped > 0 ? 'mic-clip warn' : 'mic-clip small muted'} role="status">
            {m.clipped > 0 ? `Clipped ${m.clipped} time${m.clipped === 1 ? '' : 's'}: lower Extra loud or Loudness` : 'No clipping'}
          </span>
        </div>
      </div>
    </Card>
  )
}
