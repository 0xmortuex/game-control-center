import { useState, type ReactNode } from 'react'
import { Gauge, HardDrive, Lightbulb, Network, Cpu, MemoryStick, Thermometer, CircleHelp, MonitorPlay } from 'lucide-react'
import type { LagIncident } from '../../../shared/lag'
import type { Translate } from '../../../shared/i18n'
import { useI18n } from '../i18n'
import { AsyncButton, Badge } from './ui'
import { invoke } from '../api' // flight
import { useApp } from '../state' // flight
import type { LagNeighbourhood } from '../../../shared/lag' // flight
import './lag.css'
import { CoachExplain } from './CoachExplain' // coach
import { flightCauseSubject, lagIncidentSubject } from '../../../shared/coach-subjects' // coach

const CAUSE_ICON = {
  disk: HardDrive,
  'cpu-process': Cpu,
  'cpu-bound': Cpu,
  'gpu-bound': MonitorPlay,
  memory: MemoryStick,
  network: Network,
  throttle: Thermometer
} as const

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

function primarySeries(t: Translate, inc: LagIncident): { values: (number | null)[]; unit: string; name: string } {
  if (inc.kind === 'ping') return { values: inc.timeline.pingMs, unit: 'ms', name: t('blackbox.inc.ping') }
  if (inc.kind === 'fps-drop') return { values: inc.timeline.fps, unit: 'FPS', name: t('blackbox.inc.fps') }
  return { values: inc.timeline.frametimeMs, unit: 'ms', name: t('blackbox.inc.longestFrame') }
}

/** Mini timeline: the main reading on top (10 s before to 5 s after), CPU / GPU / disk load below it. */
export function LagChart({ incident }: { incident: LagIncident }): ReactNode {
  const { t: tr } = useI18n()
  const p = primarySeries(tr, incident)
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
        aria-label={tr('blackbox.inc.chartAria', { name: p.name, before: -t.startOffset, after: n - 1 + t.startOffset, peak: Math.round(peak), unit: p.unit })}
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
          {tr('blackbox.inc.upTo', { name: p.name, max: Math.round(yMax), unit: p.unit })}
        </span>
        <span className="lag-key lag-key-cpu">CPU</span>
        <span className="lag-key lag-key-gpu">GPU</span>
        <span className="lag-key lag-key-disk">{tr('blackbox.inc.diskBusy')}</span>
        <span className="muted">{tr('blackbox.inc.chartNote')}</span>
      </figcaption>
    </figure>
  )
}

function whenIn(locale: string, iso: string): string {
  return new Date(iso).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function verdictBadge(t: Translate, inc: LagIncident): ReactNode {
  if (inc.verdict === 'dominant') return <Badge tone="warn">{t('blackbox.inc.clear')}</Badge>
  if (inc.verdict === 'probable') return <Badge tone="accent">{t('blackbox.inc.probable')}</Badge>
  return <Badge>{t('blackbox.inc.nothing')}</Badge>
}

// flight: begin (export and "what else happened")
function NeighbourhoodBlock({ sessionId, incident }: { sessionId: string; incident: LagIncident }): ReactNode {
  const { t, fmt, locale } = useI18n()
  const { run } = useApp()
  const [data, setData] = useState<LagNeighbourhood | null>(null)
  return (
    <div className="lag-near">
      <AsyncButton
        size="small"
        onRun={async () => {
          const r = await run(t('blackbox.inc.nearRun'), () => invoke('lag:neighbourhood', { sessionId, incidentId: incident.id }))
          if (r) setData(r)
        }}
      >
        {t('blackbox.inc.near')}
      </AsyncButton>
      {data && (
        <div className="small" aria-live="polite">
          {!data.blackBoxOn ? (
            <p className="muted">{t('blackbox.inc.bbOff')}</p>
          ) : data.events.length === 0 && !data.tabCause ? (
            <p className="muted">{t('blackbox.inc.nothingNear', { n: fmt.number(data.windowSeconds / 60) })}</p>
          ) : (
            <ul className="lag-near-list">
              {/* culprit: begin (a cause candidate from Vex's tab readings, worded as correlation) */}
              {data.tabCause ? (
                <li>
                  <strong>{t('blackbox.inc.possible')}</strong> {data.tabCause.text}.
                  <span className="muted small"> {t('blackbox.inc.aboutSure', { pct: fmt.percent(Math.round(data.tabCause.confidence * 100)) })}</span>
                  <ul className="lag-evidence muted small">
                    {data.tabCause.evidence.map((ev, j) => (
                      <li key={j}>{ev}</li>
                    ))}
                  </ul>
                </li>
              ) : null}
              {/* culprit: end */}
              {data.events.map((e, i) => (
                <li key={`${e.t}-${i}`}>
                  <span className="mono">{whenIn(locale, e.t)}</span> {e.title}
                  {e.detail ? <span className="muted"> ({e.detail})</span> : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

function ExportIncidentButton({ sessionId, incidentId }: { sessionId: string; incidentId?: string }): ReactNode {
  const { t } = useI18n()
  const { run } = useApp()
  const [saved, setSaved] = useState<string | null>(null)
  return (
    <span className="lag-export">
      <AsyncButton
        size="small"
        onRun={async () => {
          const r = await run(t('blackbox.inc.exportRun'), () => invoke('lag:export', incidentId === undefined ? { sessionId } : { sessionId, incidentId }))
          if (r?.saved) setSaved(r.path)
        }}
      >
        {incidentId === undefined ? t('blackbox.inc.exportSession') : t('blackbox.inc.exportOne')}
      </AsyncButton>
      {saved !== null && (
        <span className="muted small" role="status">
          {' '}
          {t('blackbox.inc.savedTo', { path: saved })}
        </span>
      )}
    </span>
  )
}
// flight: end

function IncidentRow({ incident, sessionId }: { incident: LagIncident; sessionId: string | null }): ReactNode {
  const { t, fmt, locale } = useI18n()
  const [open, setOpen] = useState(false)
  const Icon = incident.causes[0] ? CAUSE_ICON[incident.causes[0].kind] : CircleHelp
  return (
    <li className="lag-incident">
      <button type="button" className="lag-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon size={18} aria-hidden="true" />
        <span className="lag-headline">{incident.headline}</span>
        <span className="lag-meta muted small">
          {t('blackbox.inc.at', { kind: t(`blackbox.kindOf.${incident.kind}`), time: whenIn(locale, incident.at) })}
        </span>
        {verdictBadge(t, incident)}
      </button>
      {open && (
        <div className="lag-body">
          <LagChart incident={incident} />
          {incident.causes.length > 0 && (
            <ul className="lag-causes">
              {incident.causes.map((c) => (
                <li key={c.kind}>
                  <strong>{t(`blackbox.cause.${c.kind}`)}:</strong> {c.text}.
                  {c.confidence !== undefined && <span className="muted small"> {t('blackbox.inc.aboutSure', { pct: fmt.percent(Math.round(c.confidence * 100)) })}</span>}
                  {' '}<CoachExplain subject={flightCauseSubject(incident, c)} label={t('blackbox.inc.explainCause')} /> {/* coach */}
                  {c.evidence && c.evidence.length > 0 && (
                    <ul className="lag-evidence muted small">
                      {c.evidence.map((e, i) => (
                        <li key={i}>{e}</li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
          {incident.suspects.length > 0 && (
            <div>
              <h4 className="lag-sub">{t('blackbox.inc.busiest')}</h4>
              <ul className="lag-suspects">
                {incident.suspects.map((s) => (
                  <li key={`${s.name}-${s.what}`}>
                    <span className="mono">{s.name.toLowerCase().endsWith('.exe') ? s.name : `${s.name}.exe`}</span>
                    <span className="muted small">{` ${s.what === 'cpu' ? t('blackbox.inc.cpuShare', { pct: fmt.percent(s.share) }) : t('blackbox.inc.diskShare', { pct: fmt.percent(s.share) })}`}</span>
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
          <div className="lag-actions"><CoachExplain subject={lagIncidentSubject(incident)} /></div> {/* coach */}
          {sessionId !== null && (
            <div className="lag-actions">
              <ExportIncidentButton sessionId={sessionId} incidentId={incident.id} />
              <NeighbourhoodBlock sessionId={sessionId} incident={incident} />
            </div>
          )}
          <p className="faint small lag-foot">
            {t('blackbox.inc.foot', { s: incident.seconds })}
          </p>
        </div>
      )}
    </li>
  )
}

/** The Incidents list in a session's detail. */
export function LagIncidentList({ incidents, sessionId = null }: { incidents: readonly LagIncident[] | undefined; sessionId?: string | null }): ReactNode {
  const { t } = useI18n()
  if (!incidents || incidents.length === 0) {
    return (
      <p className="muted small" style={{ margin: '8px 0' }}>
        {t('blackbox.inc.none')}
      </p>
    )
  }
  return (
    <section aria-label={t('blackbox.inc.listAria')} className="lag-section">
      <h3 className="lag-title">
        <Gauge size={16} aria-hidden="true" /> {t('blackbox.inc.listTitle', { n: incidents.length })}
      </h3>
      {sessionId !== null && (
        <div className="lag-actions">
          <ExportIncidentButton sessionId={sessionId} />
        </div>
      )}
      <ul className="lag-list">
        {incidents.map((inc) => (
          <IncidentRow key={inc.id} incident={inc} sessionId={sessionId} />
        ))}
      </ul>
    </section>
  )
}
