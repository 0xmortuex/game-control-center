import { useState, type ReactNode } from 'react'
import { Gauge, HardDrive, Lightbulb, Network, Cpu, MemoryStick, Thermometer, CircleHelp, MonitorPlay } from 'lucide-react'
import type { LagCauseKind, LagIncident, LagKind } from '../../../shared/lag'
import { Badge } from './ui'
import './lag.css'

const CAUSE_ICON = {
  disk: HardDrive,
  'cpu-process': Cpu,
  'cpu-bound': Cpu,
  'gpu-bound': MonitorPlay,
  memory: MemoryStick,
  network: Network,
  throttle: Thermometer
} as const

const CAUSE_LABEL: Record<LagCauseKind, string> = {
  disk: 'Disk',
  'cpu-process': 'A program used the CPU',
  'cpu-bound': 'CPU limit',
  'gpu-bound': 'Graphics card limit',
  memory: 'Memory',
  network: 'Network',
  throttle: 'Heat or power limit'
}

const KIND_LABEL: Record<LagKind, string> = { frametime: 'Long frame', 'fps-drop': 'FPS drop', ping: 'Ping spike' }

const W = 360
const PANEL_H = 64
const GAP = 6

function pathFor(values: readonly (number | null)[], yMax: number, h: number): string {
  const n = values.length
  let d = ''
  let pen = false
  values.forEach((v, i) => {
    if (v === null) {
      pen = false
      return
    }
    const x = n <= 1 ? 0 : (i / (n - 1)) * W
    const y = h - (Math.min(Math.max(v, 0), yMax) / yMax) * h
    d += `${pen ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)} `
    pen = true
  })
  return d.trim()
}

function primarySeries(inc: LagIncident): { values: (number | null)[]; unit: string; name: string } {
  if (inc.kind === 'ping') return { values: inc.timeline.pingMs, unit: 'ms', name: 'Ping' }
  if (inc.kind === 'fps-drop') return { values: inc.timeline.fps, unit: 'FPS', name: 'FPS' }
  return { values: inc.timeline.frametimeMs, unit: 'ms', name: 'Longest frame' }
}

/** Mini timeline: the main reading on top (10 s before to 5 s after), CPU / GPU / disk load below it. */
export function LagChart({ incident }: { incident: LagIncident }): ReactNode {
  const p = primarySeries(incident)
  const peak = p.values.reduce<number>((m, v) => (v === null ? m : Math.max(m, v)), 0)
  const yMax = Math.max(1, peak * 1.15)
  const t = incident.timeline
  const eventIndex = -t.startOffset
  const n = p.values.length
  const ex = n <= 1 ? 0 : (eventIndex / (n - 1)) * W
  const total = PANEL_H * 2 + GAP
  return (
    <figure className="lag-chart">
      <svg
        viewBox={`0 0 ${W} ${total}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`${p.name} from ${-t.startOffset} seconds before to ${n - 1 + t.startOffset} seconds after the event, peaking at ${Math.round(peak)} ${p.unit}, with CPU, graphics card and disk load underneath.`}
      >
        <rect className="lag-panel" x={0} y={0} width={W} height={PANEL_H} />
        <rect className="lag-panel" x={0} y={PANEL_H + GAP} width={W} height={PANEL_H} />
        <line className="lag-event" x1={ex} x2={ex} y1={0} y2={total} />
        <path className="lag-main" d={pathFor(p.values, yMax, PANEL_H)} fill="none" />
        <g transform={`translate(0 ${PANEL_H + GAP})`}>
          <path className="lag-cpu" d={pathFor(t.cpu, 100, PANEL_H)} fill="none" />
          <path className="lag-gpu" d={pathFor(t.gpu, 100, PANEL_H)} fill="none" />
          <path className="lag-disk" d={pathFor(t.disk, 100, PANEL_H)} fill="none" />
        </g>
      </svg>
      <figcaption className="lag-legend small">
        <span className="lag-key lag-key-main">
          {p.name} (up to {Math.round(yMax)} {p.unit})
        </span>
        <span className="lag-key lag-key-cpu">CPU</span>
        <span className="lag-key lag-key-gpu">GPU</span>
        <span className="lag-key lag-key-disk">Disk busy</span>
        <span className="muted">Dashed line: the moment it happened. 10 s before, 5 s after.</span>
      </figcaption>
    </figure>
  )
}

function when(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function verdictBadge(inc: LagIncident): ReactNode {
  if (inc.verdict === 'dominant') return <Badge tone="warn">Clear cause</Badge>
  if (inc.verdict === 'probable') return <Badge tone="accent">Probable cause</Badge>
  return <Badge>Nothing obvious</Badge>
}

function IncidentRow({ incident }: { incident: LagIncident }): ReactNode {
  const [open, setOpen] = useState(false)
  const Icon = incident.causes[0] ? CAUSE_ICON[incident.causes[0].kind] : CircleHelp
  return (
    <li className="lag-incident">
      <button type="button" className="lag-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon size={18} aria-hidden="true" />
        <span className="lag-headline">{incident.headline}</span>
        <span className="lag-meta muted small">
          {KIND_LABEL[incident.kind]} at {when(incident.at)}
        </span>
        {verdictBadge(incident)}
      </button>
      {open && (
        <div className="lag-body">
          <LagChart incident={incident} />
          {incident.causes.length > 0 && (
            <ul className="lag-causes">
              {incident.causes.map((c) => (
                <li key={c.kind}>
                  <strong>{CAUSE_LABEL[c.kind]}:</strong> {c.text}.
                </li>
              ))}
            </ul>
          )}
          {incident.suspects.length > 0 && (
            <div>
              <h4 className="lag-sub">Busiest programs at that moment</h4>
              <ul className="lag-suspects">
                {incident.suspects.map((s) => (
                  <li key={`${s.name}-${s.what}`}>
                    <span className="mono">{s.name.toLowerCase().endsWith('.exe') ? s.name : `${s.name}.exe`}</span>
                    <span className="muted small">{s.what === 'cpu' ? ` using about ${s.share}% of the CPU` : ` about ${s.share}% of the disk traffic`}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {incident.details.length > 0 && (
            <ul className="lag-details muted small">
              {incident.details.map((d, i) => (
                <li key={i}>{d}</li>
              ))}
            </ul>
          )}
          {incident.suggestion && (
            <p className="lag-suggestion">
              <Lightbulb size={16} aria-hidden="true" /> <span>{incident.suggestion}</span>
            </p>
          )}
          <p className="faint small lag-foot">
            Based on once-a-second readings. It shows what coincided, not proof. The app never changes anything because of it. Lasted {incident.seconds} s.
          </p>
        </div>
      )}
    </li>
  )
}

/** The Incidents list in a session's detail. */
export function LagIncidentList({ incidents }: { incidents: readonly LagIncident[] | undefined }): ReactNode {
  if (!incidents || incidents.length === 0) {
    return (
      <p className="muted small" style={{ margin: '8px 0' }}>
        No lag events were explained for this session. Events are looked for while a game runs and the Lag detective is on; they are listed here when a long frame, an FPS drop or a ping spike happens.
      </p>
    )
  }
  return (
    <section aria-label="Lag incidents" className="lag-section">
      <h3 className="lag-title">
        <Gauge size={16} aria-hidden="true" /> Lag incidents ({incidents.length})
      </h3>
      <ul className="lag-list">
        {incidents.map((inc) => (
          <IncidentRow key={inc.id} incident={inc} />
        ))}
      </ul>
    </section>
  )
}
