import { useState, type ReactNode } from 'react'
import { Activity } from 'lucide-react'
import { windowStats } from '../../../shared/frame-stats'
import type { OverlayMetrics } from '../../../shared/types'
import { Card } from './ui'
import './frametime.css'

/** Frames kept for the numbers (enough for a 0.1% low), and how many of them are drawn. */
const KEEP = 1200
const DRAW = 300
const W = 600
const H = 150

function fmtFps(v: number | null): string {
  return v === null ? 'collecting' : `${Math.round(v)}`
}

/**
 * Live frame-time graph from the same PresentMon frames the overlay's FPS comes from. Each push
 * carries the frames since the previous one; this card keeps the last few seconds and works out
 * the lows from them. Nothing is stored.
 */
export function FrametimeCard({ metrics }: { metrics: OverlayMetrics | null }): ReactNode {
  // State from the previous push is adjusted while rendering (the documented way to derive state from a changing prop).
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
    <Card title="Frame times" icon={Activity}>
      {drawn.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>
          No frames yet. The graph fills while a game from your list runs with the overlay shown and the admin helper set up (PresentMon needs it). A launcher or a loading screen sends no frames.
        </p>
      ) : (
        <div className="stack tight">
          <svg
            className="ft-graph"
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`Frame times of the last ${drawn.length} frames. Average ${fmtFps(stats.avgFps)} FPS, longest frame ${stats.maxMs?.toFixed(1) ?? '0'} milliseconds.`}
          >
            {reference.map((v) => (
              <line key={v} className="ft-ref" x1={0} x2={W} y1={y(v)} y2={y(v)} />
            ))}
            <path className="ft-line" d={path} fill="none" />
          </svg>
          <div className="ft-axis muted small">
            <span>0 ms (top is {yMax} ms; slower frames are cut off at the top)</span>
            {reference.map((v) => (
              <span key={v}>
                {v} ms = {Math.round(1000 / v)} FPS
              </span>
            ))}
          </div>
          <dl className="ft-stats">
            <div>
              <dt>Average</dt>
              <dd>{fmtFps(stats.avgFps)} FPS</dd>
            </div>
            <div>
              <dt>1% low</dt>
              <dd>{fmtFps(stats.low1Fps)}</dd>
            </div>
            <div>
              <dt>0.1% low</dt>
              <dd>{fmtFps(stats.low01Fps)}</dd>
            </div>
            <div>
              <dt>Longest frame</dt>
              <dd>{stats.maxMs === null ? '-' : `${stats.maxMs.toFixed(1)} ms`}</dd>
            </div>
            <div>
              <dt>Spikes</dt>
              <dd>{stats.spikes}</dd>
            </div>
          </dl>
          <p className="faint small" style={{ margin: 0 }}>
            Numbers are from the last {stats.frames} frames. A spike is a frame that took over 3 times the recent average and over 20 ms. The same numbers are saved with each play session.
          </p>
        </div>
      )}
    </Card>
  )
}
