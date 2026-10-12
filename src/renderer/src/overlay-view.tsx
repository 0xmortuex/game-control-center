import type { ReactNode } from 'react'
import type { AppData } from '../../shared/schemas'
import type { Metric, OverlayMetrics } from '../../shared/types'

type OverlaySettings = AppData['settings']['overlay']

function metricText(m: Metric, unit: string): string {
  return m.value === null ? 'n/a' : `${m.value}${unit}`
}

/** The overlay card. Used by the overlay window and as the preview on the Overlay page. */
export function OverlayCard({ settings, metrics, now }: { settings: OverlaySettings; metrics: OverlayMetrics | null; now: number }): ReactNode {
  const s = metrics?.sensors
  const rows: { k: string; v: string; title?: string }[] = []
  if (settings.showFps) rows.push({ k: 'FPS', v: metrics?.fps != null ? Math.round(metrics.fps).toString() : 'n/a', title: metrics?.fpsNote })
  if (settings.showPing) rows.push({ k: 'Ping', v: metrics?.ping?.ms != null ? `${metrics.ping.ms} ms` : metrics?.ping ? 'lost' : 'n/a' })
  if (settings.showCpu) rows.push({ k: 'CPU', v: s ? `${metricText(s.cpuLoad, '%')}  ${metricText(s.cpuTemp, ' C')}` : 'n/a', title: s?.cpuTemp.unavailable ?? undefined })
  if (settings.showGpu) rows.push({ k: 'GPU', v: s ? `${metricText(s.gpuLoad, '%')}  ${metricText(s.gpuTemp, ' C')}` : 'n/a', title: s?.gpuLoad.unavailable ?? undefined })
  if (settings.showClock) rows.push({ k: 'Time', v: new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })
  return (
    <div className="ov-card">
      {rows.map((r) => (
        <div className="ov-row" key={r.k} title={r.title}>
          <span className="ov-k">{r.k}</span>
          <span className="ov-v">{r.v}</span>
        </div>
      ))}
    </div>
  )
}
