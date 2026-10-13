import type { ReactNode } from 'react'
import type { AppData } from '../../shared/schemas'
import type { Metric, OverlayMetrics } from '../../shared/types'

type OverlaySettings = AppData['settings']['overlay']

interface Row {
  k: string
  /** The value, or the few-word reason when there is none. */
  v: string
  /** True when v is a reason (shown smaller). */
  why: boolean
  /** The full sentence (tooltip in the app; the overlay window itself is click-through). */
  title?: string
}

/** A value with its unit, or the short reason the value is missing (never a bare "n/a"). */
function metricRow(k: string, m: Metric | undefined, unit: string, whenUnknown: string): Row {
  if (!m) return { k, v: whenUnknown, why: true }
  if (m.value !== null) return { k, v: `${m.value}${unit}`, why: false, title: m.note }
  return { k, v: m.short ?? 'n/a', why: true, title: m.unavailable ?? undefined }
}

export function overlayRows(settings: OverlaySettings, metrics: OverlayMetrics | null, now: number): Row[] {
  const s = metrics?.sensors
  const waiting = 'waiting for data'
  const rows: Row[] = []
  if (settings.showFps) {
    rows.push(metricRow('FPS', metrics?.fps, '', waiting))
    // The lows only appear next to a live FPS number; with none, the one FPS row already says why.
    if (metrics?.fps.value != null) {
      rows.push(metricRow('1% low', metrics.fpsLow1, '', waiting))
      rows.push(metricRow('0.1% low', metrics.fpsLow01, '', waiting))
    }
  }
  if (settings.showPing) {
    const ping = metrics?.ping
    rows.push(
      ping == null
        ? { k: 'Ping', v: metrics ? 'no ping target' : waiting, why: true, title: metrics ? 'Add a ping target on the Network page.' : undefined }
        : ping.ms != null
          ? { k: 'Ping', v: `${ping.ms} ms`, why: false }
          : { k: 'Ping', v: 'lost', why: true, title: `No answer from ${ping.label}.` }
    )
  }
  if (settings.showCpu) {
    rows.push(metricRow('CPU', s?.cpuLoad, '%', waiting))
    rows.push(metricRow('CPU temp', s?.cpuTemp, ' C', waiting))
  }
  if (settings.showGpu) {
    rows.push(metricRow('GPU', s?.gpuLoad, '%', waiting))
    rows.push(metricRow('GPU temp', s?.gpuTemp, ' C', waiting))
  }
  if (settings.showClock) rows.push({ k: 'Time', v: new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), why: false })
  return rows
}

/**
 * Every reading that has no value, or has a caveat, as a full sentence (each one names what it is
 * about) for the Overlay page. The same sentence is shown once.
 */
export function overlayNotes(settings: OverlaySettings, metrics: OverlayMetrics | null): string[] {
  if (!metrics) return []
  const all: Metric[] = []
  if (settings.showFps) all.push(metrics.fps, metrics.fpsLow1, metrics.fpsLow01)
  if (settings.showCpu) all.push(metrics.sensors.cpuLoad, metrics.sensors.cpuTemp)
  if (settings.showGpu) all.push(metrics.sensors.gpuLoad, metrics.sensors.gpuTemp)
  const out: string[] = []
  for (const m of all) {
    const text = m.value === null ? m.unavailable : m.note
    if (text && !out.includes(text)) out.push(text)
  }
  if (settings.showPing && metrics.ping === null) out.push('Ping: no ping target is set. Add one on the Network page.')
  return out
}

/** The overlay card. Used by the overlay window and as the preview on the Overlay page. */
export function OverlayCard({ settings, metrics, now }: { settings: OverlaySettings; metrics: OverlayMetrics | null; now: number }): ReactNode {
  return (
    <div className="ov-card">
      {overlayRows(settings, metrics, now).map((r) => (
        <div className="ov-row" key={r.k} title={r.title}>
          <span className="ov-k">{r.k}</span>
          <span className={r.why ? 'ov-v ov-why' : 'ov-v'}>{r.v}</span>
        </div>
      ))}
    </div>
  )
}
