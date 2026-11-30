import { Fragment, type ReactNode } from 'react'
import type { AppData } from '../../shared/schemas'
import type { Metric, OverlayMetrics } from '../../shared/types'
import type { I18n } from '../../shared/i18n'
import { useI18n } from './i18n'

type OverlaySettings = AppData['settings']['overlay']

const MARK = '\u0001'

/** The value to pass for a {placeholder} that withNodes() later replaces with a React node. */
export function nodeMark(name: string): string {
  return `${MARK}${name}${MARK}`
}

/**
 * A translated sentence with React nodes (a <Term>, a link) where it has {placeholders}: translate with
 * `{ name: nodeMark('name') }`, then pass the text and the nodes here. The word order stays the translation's.
 */
export function withNodes(text: string, nodes: Readonly<Record<string, ReactNode>>): ReactNode {
  return text.split(MARK).map((part, i) => <Fragment key={i}>{i % 2 === 1 ? (nodes[part] ?? part) : part}</Fragment>)
}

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
function metricRow(k: string, m: Metric | undefined, show: (value: number) => string, whenUnknown: string, na: string): Row {
  if (!m) return { k, v: whenUnknown, why: true }
  if (m.value !== null) return { k, v: show(m.value), why: false, title: m.note }
  return { k, v: m.short ?? na, why: true, title: m.unavailable ?? undefined }
}

export function overlayRows(settings: OverlaySettings, metrics: OverlayMetrics | null, now: number, { t, fmt }: Pick<I18n, 't' | 'fmt'>): Row[] {
  const s = metrics?.sensors
  const waiting = t('overlay.row.waiting')
  const na = t('overlay.row.na')
  const plain = (v: number): string => fmt.number(v)
  const percent = (v: number): string => fmt.percent(v)
  const celsius = (v: number): string => t('overlay.row.celsius', { value: fmt.number(v) })
  const rows: Row[] = []
  if (settings.showFps) {
    rows.push(metricRow('FPS', metrics?.fps, plain, waiting, na))
    // The lows only appear next to a live FPS number; with none, the one FPS row already says why.
    if (metrics?.fps.value != null) {
      rows.push(metricRow(t('overlay.row.low1'), metrics.fpsLow1, plain, waiting, na))
      rows.push(metricRow(t('overlay.row.low01'), metrics.fpsLow01, plain, waiting, na))
    }
  }
  if (settings.showPing) {
    const ping = metrics?.ping
    rows.push(
      ping == null
        ? { k: 'Ping', v: metrics ? t('overlay.row.noPingTarget') : waiting, why: true, title: metrics ? t('overlay.row.addPingTarget') : undefined }
        : ping.ms != null
          ? { k: 'Ping', v: t('overlay.row.ms', { value: fmt.number(ping.ms) }), why: false }
          : { k: 'Ping', v: t('overlay.row.lost'), why: true, title: t('overlay.row.noAnswer', { target: ping.label }) }
    )
  }
  if (settings.showCpu) {
    rows.push(metricRow('CPU', s?.cpuLoad, percent, waiting, na))
    rows.push(metricRow(t('overlay.row.cpuTemp'), s?.cpuTemp, celsius, waiting, na))
  }
  if (settings.showGpu) {
    rows.push(metricRow('GPU', s?.gpuLoad, percent, waiting, na))
    rows.push(metricRow(t('overlay.row.gpuTemp'), s?.gpuTemp, celsius, waiting, na))
  }
  if (settings.showClock) rows.push({ k: t('overlay.row.time'), v: fmt.time(now, { hour: '2-digit', minute: '2-digit' }), why: false })
  return rows
}

/**
 * Every reading that has no value, or has a caveat, as a full sentence (each one names what it is
 * about) for the Overlay page. The same sentence is shown once.
 */
export function overlayNotes(settings: OverlaySettings, metrics: OverlayMetrics | null, t: I18n['t']): string[] {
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
  if (settings.showPing && metrics.ping === null) out.push(t('overlay.row.pingNotSet'))
  return out
}

/** The overlay card. Used by the overlay window and as the preview on the Overlay page. */
export function OverlayCard({ settings, metrics, now }: { settings: OverlaySettings; metrics: OverlayMetrics | null; now: number }): ReactNode {
  const i18n = useI18n()
  return (
    <div className="ov-card">
      {overlayRows(settings, metrics, now, i18n).map((r) => (
        <div className="ov-row" key={r.k} title={r.title}>
          <span className="ov-k">{r.k}</span>
          <span className={r.why ? 'ov-v ov-why' : 'ov-v'}>{r.v}</span>
        </div>
      ))}
    </div>
  )
}
