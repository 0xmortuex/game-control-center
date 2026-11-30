import { useState, type ReactNode } from 'react'
import { Activity } from 'lucide-react'
import { windowStats } from '../../../shared/frame-stats'
import type { OverlayMetrics } from '../../../shared/types'
import { useI18n } from '../i18n'
import { Card } from './ui'
import './frametime.css'

/** Frames kept for the numbers (enough for a 0.1% low), and how many of them are drawn. */
const KEEP = 1200
const DRAW = 300
const W = 600
const H = 150

/**
 * Live frame-time graph from the same PresentMon frames the overlay's FPS comes from. Each push
 * carries the frames since the previous one; this card keeps the last few seconds and works out
 * the lows from them. Nothing is stored.
 */
export function FrametimeCard({ metrics }: { metrics: OverlayMetrics | null }): ReactNode {
  // State from the previous push is adjusted while rendering (the documented way to derive state from a changing prop).
  const { t, fmt } = useI18n()
  const fmtFps = (v: number | null): string => (v === null ? t('overlay.ft.collecting') : fmt.number(Math.round(v)))
  const oneDecimal = (v: number): string => fmt.number(v, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
  const [frames, setFrames] = useState<number[]>([])
  const [seenAt, setSeenAt] = useState(0)
  if (metrics && metrics.at !== seenAt) {
    setSeenAt(metrics.at)
    if (metrics.frametimesMs && metrics.frametimesMs.length > 0) setFrames([...frames, ...metrics.frametimesMs].slice(-KEEP))
    // No frames now (game closed, capture stopped): the graph starts again with the next ones.
    else if (metrics.fps.value === null && frames.length > 0) setFrames([])
  }
  const stats = windowStats(frames)
  const drawn = frames.slice(-DRAW)
  const peak = drawn.reduce((m, v) => Math.max(m, v), 0)
  const yMax = Math.max(40, Math.min(120, Math.ceil((peak * 1.1) / 10) * 10))
  const x = (i: number): number => (drawn.length <= 1 ? 0 : (i / (drawn.length - 1)) * W)
  const y = (ms: number): number => H - (Math.min(ms, yMax) / yMax) * H
  const path = drawn.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(' ')
  const reference = [16.7, 33.3].filter((v) => v < yMax)

  return (
    <Card title={t('overlay.ft.title')} icon={Activity}>
      {drawn.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>
          {t('overlay.ft.empty')}
        </p>
      ) : (
        <div className="stack tight">
          <svg
            className="ft-graph"
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={t('overlay.ft.graphLabel', { count: drawn.length, fps: fmtFps(stats.avgFps), ms: stats.maxMs === null ? '0' : oneDecimal(stats.maxMs) })}
          >
            {reference.map((v) => (
              <line key={v} className="ft-ref" x1={0} x2={W} y1={y(v)} y2={y(v)} />
            ))}
            <path className="ft-line" d={path} fill="none" />
          </svg>
          <div className="ft-axis muted small">
            <span>{t('overlay.ft.axisTop', { max: fmt.number(yMax) })}</span>
            {reference.map((v) => (
              <span key={v}>{t('overlay.ft.reference', { ms: fmt.number(v), fps: fmt.number(Math.round(1000 / v)) })}</span>
            ))}
          </div>
          <dl className="ft-stats">
            <div>
              <dt>{t('overlay.ft.average')}</dt>
              <dd>{t('overlay.ft.fps', { fps: fmtFps(stats.avgFps) })}</dd>
            </div>
            <div>
              <dt>{t('overlay.ft.low1')}</dt>
              <dd>{fmtFps(stats.low1Fps)}</dd>
            </div>
            <div>
              <dt>{t('overlay.ft.low01')}</dt>
              <dd>{fmtFps(stats.low01Fps)}</dd>
            </div>
            <div>
              <dt>{t('overlay.ft.longest')}</dt>
              <dd>{stats.maxMs === null ? '-' : t('overlay.ft.ms', { ms: oneDecimal(stats.maxMs) })}</dd>
            </div>
            <div>
              <dt>{t('overlay.ft.spikes')}</dt>
              <dd>{fmt.number(stats.spikes)}</dd>
            </div>
          </dl>
          <p className="faint small" style={{ margin: 0 }}>
            {t('overlay.ft.footer', { count: stats.frames })}
          </p>
        </div>
      )}
    </Card>
  )
}
