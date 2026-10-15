import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Thermometer } from 'lucide-react'
import type { SessionRecord } from '../../../shared/sessions'
import type { OverlayMetrics } from '../../../shared/types'
import {
  adviceFor,
  classifyThrottle,
  decodeGpuReasons,
  evidenceText,
  GPU_REASON_IDS,
  KIND_TITLE,
  MISSING_TEXT,
  REASON_LABEL,
  summaryLine,
  verdictSentence,
  type ThCore,
  type ThrottleKind,
  type ThrottleSummary
} from '../../../shared/throttle'
import { Badge, Card, Notice } from './ui'
import { CoachExplain } from './CoachExplain' // coach
import { throttleSubject } from '../../../shared/coach-subjects' // coach
import './throttle.css'

// throttle: begin

const CHAR_KIND: Record<string, ThrottleKind | 'nodata'> = { t: 'thermal', p: 'power-limit', b: 'power-mode', u: 'unknown', d: 'driver-managed', s: 'power-saving', n: 'none', '-': 'nodata' }
const KIND_CLASS: Record<ThrottleKind | 'nodata', string> = {
  thermal: 'th-hot',
  'power-limit': 'th-power',
  'power-mode': 'th-mode',
  unknown: 'th-unknown',
  'driver-managed': 'th-driver',
  'power-saving': 'th-saving',
  none: 'th-fine',
  nodata: 'th-nodata'
}
const KIND_SHORT: Record<ThrottleKind | 'nodata', string> = {
  thermal: 'heat',
  'power-limit': 'power limit',
  'power-mode': 'battery or power mode',
  unknown: 'no reason given',
  'driver-managed': 'set by an app',
  'power-saving': 'power saving',
  none: 'fine',
  nodata: 'no play'
}

const mmss = (sec: number): string => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`

/** The strip: one block per time bucket, colour AND a hatch/height cue, with a text summary for screen readers. */
export function ThrottleStrip({ timeline, totalSec }: { timeline: string; totalSec?: number }): ReactNode {
  const kinds = [...timeline].map((c) => CHAR_KIND[c] ?? 'nodata')
  const counts = new Map<string, number>()
  for (const k of kinds) counts.set(k, (counts.get(k) ?? 0) + 1)
  const label = [...counts.entries()].map(([k, n]) => `${KIND_SHORT[k as ThrottleKind | 'nodata']} ${Math.round((n / Math.max(1, kinds.length)) * 100)}%`).join(', ')
  return (
    <div>
      <div className="th-strip" role="img" aria-label={`Timeline of the session: ${label}`}>
        {kinds.map((k, i) => (
          <span key={i} className={`th-seg ${KIND_CLASS[k]}`} title={`${KIND_SHORT[k]}${totalSec ? ` (about ${mmss((i / kinds.length) * totalSec)})` : ''}`} />
        ))}
      </div>
      <ul className="th-legend small muted" aria-hidden="true">
        {[...counts.keys()].map((k) => (
          <li key={k}>
            <span className={`th-key ${KIND_CLASS[k as ThrottleKind | 'nodata']}`} /> {KIND_SHORT[k as ThrottleKind | 'nodata']}
          </li>
        ))}
      </ul>
    </div>
  )
}

function coreOf(m: OverlayMetrics): ThCore {
  const s = m.sensors
  return {
    gpuLoad: s.gpuLoad.value,
    cpuLoad: s.cpuLoad.value,
    gpuTemp: s.gpuTemp.value,
    cpuTemp: s.cpuTemp.value,
    clock: s.gpuClock?.value ?? null,
    clockMax: s.gpuClockMax?.value ?? null
  }
}

const tone = (k: ThrottleKind, limiting: boolean): 'ok' | 'warn' | 'danger' | 'default' =>
  k === 'thermal' ? 'danger' : limiting ? 'warn' : k === 'none' ? 'ok' : 'default'

const WINDOW_SEC = 60

/** Live card on the Overlay page: the verdict now, the numbers, what each reason says, and the last minute. */
export function ThrottleLive({ metrics }: { metrics: OverlayMetrics | null }): ReactNode {
  const ring = useRef<ThrottleKind[]>([])
  const [, bump] = useState(0)
  const at = metrics?.at ?? null
  const t = metrics?.sensors.throttle
  const core = metrics ? coreOf(metrics) : null
  const v = core ? classifyThrottle(core, t?.reading) : null
  useEffect(() => {
    if (!v || at === null) return
    ring.current = [...ring.current, v.limiting || v.kind === 'power-saving' || v.kind === 'driver-managed' ? v.kind : 'none'].slice(-WINDOW_SEC)
    bump((n) => n + 1)
  }, [at]) // eslint-disable-line react-hooks/exhaustive-deps -- one entry per new reading
  if (!metrics || !core || !v) {
    return (
      <Card title="Throttling" icon={Thermometer}>
        <p className="muted small" style={{ margin: 0 }}>
          Show the overlay to read clocks and throttle reasons live. This explains why clocks fall during a game: heat, a power limit, battery or the Windows power mode, or simply nothing to do.
        </p>
      </Card>
    )
  }
  const reasons = decodeGpuReasons(t?.reading.gpuReasons ?? null)
  const advice = adviceFor(v.kind, v.scope, t?.reading.gpuVendor === 'nvidia')
  const limitingNow = ring.current.filter((k) => k === 'thermal' || k === 'power-limit' || k === 'power-mode' || k === 'unknown').length
  return (
    <Card title="Throttling" icon={Thermometer}>
      <div className="stack">
        <div className="row" style={{ gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <Badge tone={tone(v.kind, v.limiting)}>{v.basis === 'none' ? 'Cannot be read' : KIND_TITLE[v.kind]}</Badge>
          <span aria-live="polite">{verdictSentence(v)}</span>
        </div>
        {v.basis !== 'none' && <p className="small" style={{ margin: 0 }}>{evidenceText(v, core, t?.reading)}</p>}
        {ring.current.length > 1 && (
          <p className="small muted" style={{ margin: 0 }}>
            Last {ring.current.length} seconds: held back {Math.round((limitingNow / ring.current.length) * 100)}% of the time.
          </p>
        )}
        {t?.gpuNote && <p className="small muted" style={{ margin: 0 }}>{t.gpuNote}</p>}
        {t?.cpuNote && <p className="small muted" style={{ margin: 0 }}>{t.cpuNote}</p>}
        {t && t.reading.gpuVendor === 'nvidia' && t.reading.gpuReasons !== null && (
          <details>
            <summary>GPU throttle reasons from the driver</summary>
            <ul className="th-reasons">
              {GPU_REASON_IDS.map((id) => {
                const reported = !t.notReported.includes(id)
                return (
                  <li key={id}>
                    <strong>{REASON_LABEL[id]}</strong>: {reported ? (reasons.includes(id) ? 'active' : 'not active') : 'not reported by this driver'}
                  </li>
                )
              })}
            </ul>
          </details>
        )}
        {v.kind !== 'none' && v.basis !== 'none' && (
          <details open={v.limiting}>
            <summary>{advice.headline}</summary>
            <p className="small" style={{ margin: '6px 0' }}>{advice.explain}</p>
            {advice.steps.length > 0 && (
              <ul className="th-steps">
                {advice.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            )}
            <p className="small muted" style={{ margin: 0 }}>Game Control Center only tells you this. It never changes GPU, BIOS or power settings.</p>
          </details>
        )}
      </div>
    </Card>
  )
}

/** Sessions detail: the share, the worst stretch and the timeline of one finished session. */
export function ThrottleBody({ session }: { session: SessionRecord }): ReactNode {
  const s = session.summary
  if (!s) return null
  const th: ThrottleSummary | null | undefined = s.throttle
  if (th === undefined || th === null) {
    return (
      <p className="muted small" style={{ margin: 0 }}>
        {th === null && s.bottleneck !== undefined && s.bottleneck !== null
          ? 'No throttle summary: this session was too short, or recorded before the throttle view existed.'
          : 'No throttle summary for this session (recorded before the throttle view existed, or too short).'}
      </p>
    )
  }
  const advice = th.dominant ? adviceFor(th.dominant, th.worst?.scope ?? null, th.gpuVendor === 'nvidia') : null
  const total = Math.max(th.playSec, 1)
  return (
    <div className="stack">
      <p style={{ margin: 0 }}>
        <strong>{summaryLine(th)}</strong>
      </p>
      {th.dominant !== null && <div><CoachExplain subject={throttleSubject(th)} /></div>} {/* coach */}
      <dl className="th-facts small">
        <dt>Held back</dt>
        <dd>
          {mmss(th.throttledSec)} of {mmss(th.playSec)} of play ({Math.round(th.share * 100)}%)
        </dd>
        {th.bySec.thermal > 0 && (<><dt>Heat</dt><dd>{mmss(th.bySec.thermal)}</dd></>)}
        {th.bySec.powerLimit > 0 && (<><dt>Power limit</dt><dd>{mmss(th.bySec.powerLimit)}</dd></>)}
        {th.bySec.powerMode > 0 && (<><dt>Battery or power mode</dt><dd>{mmss(th.bySec.powerMode)}</dd></>)}
        {th.bySec.unknown > 0 && (<><dt>No reason reported</dt><dd>{mmss(th.bySec.unknown)}</dd></>)}
        {th.bySec.powerSaving > 0 && (<><dt>Power saving (normal)</dt><dd>{mmss(th.bySec.powerSaving)}</dd></>)}
        {th.bySec.driverManaged > 0 && (<><dt>Set by an application</dt><dd>{mmss(th.bySec.driverManaged)}</dd></>)}
        {th.worst && (
          <>
            <dt>Worst stretch</dt>
            <dd>
              {mmss(th.worst.atSec)} for {mmss(th.worst.durSec)}: {KIND_TITLE[th.worst.kind]}. {th.worst.text}
            </dd>
          </>
        )}
        {th.evidence.reasonsSeen.length > 0 && (
          <>
            <dt>Reasons seen</dt>
            <dd>{th.evidence.reasonsSeen.map((r) => REASON_LABEL[r]).join(', ')}</dd>
          </>
        )}
        {th.evidence.onBatterySec > 0 && (
          <>
            <dt>On battery</dt>
            <dd>{mmss(th.evidence.onBatterySec)}</dd>
          </>
        )}
        {th.evidence.powerScheme && (
          <>
            <dt>Power plan</dt>
            <dd>{th.evidence.powerScheme}</dd>
          </>
        )}
      </dl>
      <ThrottleStrip timeline={th.timeline} totalSec={total} />
      {advice && (
        <details>
          <summary>{advice.headline}</summary>
          <ul className="th-steps">
            {advice.steps.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </details>
      )}
      {th.missing.length > 0 && (
        <Notice tone="info" title="What this view could not read">
          <ul className="th-steps">
            {th.missing.map((m) => (
              <li key={m}>{MISSING_TEXT[m]}</li>
            ))}
          </ul>
        </Notice>
      )}
    </div>
  )
}

/** One line for the Game boost coach card (the latest session of the game). */
export function ThrottleLine({ session }: { session: SessionRecord | null }): ReactNode {
  const th = session?.summary?.throttle
  if (!session || !th) return null
  return (
    <p className="small th-line" style={{ margin: '10px 0 0' }}>
      <strong>Throttling:</strong> {summaryLine(th)}
      {th.worst && th.share > 0 ? ` Worst: ${mmss(th.worst.atSec)} for ${mmss(th.worst.durSec)} (${KIND_SHORT[th.worst.kind]}).` : ''}
    </p>
  )
}

// throttle: end
