import type { ReactNode } from 'react'
import type { SessionSummary } from '../../../shared/sessions'

function fps(v: number | null): string {
  return v === null ? 'not enough frames' : `${Math.round(v)} FPS`
}

/** The frame and load summary of one finished session (sessions.json version 2). Nothing when there is none. */
export function SummaryBlock({ summary }: { summary: SessionSummary | null }): ReactNode {
  if (!summary) {
    return (
      <p className="muted small" style={{ margin: '8px 0' }}>
        No frame data for this session. It is recorded when the overlay was shown and the admin helper captured frames.
      </p>
    )
  }
  return (
    <dl className="kv" aria-label="Frame summary">
      <dt>Average FPS</dt>
      <dd>{fps(summary.avgFps)}</dd>
      <dt>1% low</dt>
      <dd>{fps(summary.low1Fps)}</dd>
      <dt>0.1% low</dt>
      <dd>{fps(summary.low01Fps)}</dd>
      <dt>Frame spikes</dt>
      <dd>
        {summary.spikes}
        {summary.maxFrametimeMs !== null && <span className="muted"> (longest frame {summary.maxFrametimeMs.toFixed(1)} ms)</span>}
      </dd>
      <dt>Average load</dt>
      <dd>
        CPU {summary.avgCpuLoad === null ? 'not read' : `${Math.round(summary.avgCpuLoad)}%`}, GPU {summary.avgGpuLoad === null ? 'not read' : `${Math.round(summary.avgGpuLoad)}%`}
      </dd>
      <dt>Based on</dt>
      <dd>{summary.frames.toLocaleString()} frames</dd>
    </dl>
  )
}
