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
  kindTitle,
  missingText,
  reasonLabel,
  summaryLine,
  verdictSentence,
  type ThCore,
  type ThrottleKind,
  type ThrottleSummary
} from '../../../shared/throttle'
import type { Translate } from '../../../shared/i18n'
import { useI18n, useT } from '../i18n'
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
const kindShort = (k: ThrottleKind | 'nodata', t: Translate): string => t(`insights.th.short.${k}`)

const mmss = (sec: number): string => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`

/** The strip: one block per time bucket, colour AND a hatch/height cue, with a text summary for screen readers. */
export function ThrottleStrip({ timeline, totalSec }: { timeline: string; totalSec?: number }): ReactNode {
  const { t, fmt } = useI18n()
  const kinds = [...timeline].map((c) => CHAR_KIND[c] ?? 'nodata')
  const counts = new Map<ThrottleKind | 'nodata', number>()
  for (const k of kinds) counts.set(k, (counts.get(k) ?? 0) + 1)
  const label = [...counts.entries()].map(([k, n]) => t('insights.th.card.stripPart', { kind: kindShort(k, t), pct: fmt.percent((n / Math.max(1, kinds.length)) * 100) })).join(', ')
  return (
    <div>
      <div className="th-strip" role="img" aria-label={t('insights.th.card.stripAria', { parts: label })}>
        {kinds.map((k, i) => (
          <span key={i} className={`th-seg ${KIND_CLASS[k]}`} title={totalSec ? t('insights.th.card.segAt', { kind: kindShort(k, t), at: mmss((i / kinds.length) * totalSec) }) : kindShort(k, t)} />
        ))}
      </div>
      <ul className="th-legend small muted" aria-hidden="true">
        {[...counts.keys()].map((k) => (
          <li key={k}>
            <span className={`th-key ${KIND_CLASS[k]}`} /> {kindShort(k, t)}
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
  const { t: tr, fmt } = useI18n()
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
      <Card title={tr('insights.th.card.title')} icon={Thermometer}>
        <p className="muted small" style={{ margin: 0 }}>
          {tr('insights.th.card.showOverlay')}
        </p>
      </Card>
    )
  }
  const reasons = decodeGpuReasons(t?.reading.gpuReasons ?? null)
  const advice = adviceFor(v.kind, v.scope, tr, t?.reading.gpuVendor === 'nvidia')
  const limitingNow = ring.current.filter((k) => k === 'thermal' || k === 'power-limit' || k === 'power-mode' || k === 'unknown').length
  return (
    <Card title={tr('insights.th.card.title')} icon={Thermometer}>
      <div className="stack">
        <div className="row" style={{ gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <Badge tone={tone(v.kind, v.limiting)}>{v.basis === 'none' ? tr('insights.th.card.cannotRead') : kindTitle(v.kind, tr)}</Badge>
          <span aria-live="polite">{verdictSentence(v, tr)}</span>
        </div>
        {v.basis !== 'none' && <p className="small" style={{ margin: 0 }}>{evidenceText(v, core, t?.reading, tr)}</p>}
        {ring.current.length > 1 && (
          <p className="small muted" style={{ margin: 0 }}>
            {tr('insights.th.card.lastSeconds', { count: ring.current.length, pct: fmt.percent((limitingNow / ring.current.length) * 100) })}
          </p>
        )}
        {t?.gpuNote && <p className="small muted" style={{ margin: 0 }}>{t.gpuNote}</p>}
        {t?.cpuNote && <p className="small muted" style={{ margin: 0 }}>{t.cpuNote}</p>}
        {t && t.reading.gpuVendor === 'nvidia' && t.reading.gpuReasons !== null && (
          <details>
            <summary>{tr('insights.th.card.reasonsTitle')}</summary>
            <ul className="th-reasons">
              {GPU_REASON_IDS.map((id) => {
                const reported = !t.notReported.includes(id)
                return (
                  <li key={id}>
                    <strong>{reasonLabel(id, tr)}</strong>: {reported ? (reasons.includes(id) ? tr('insights.th.card.active') : tr('insights.th.card.notActive')) : tr('insights.th.card.notReported')}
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
            <p className="small muted" style={{ margin: 0 }}>{tr('insights.th.card.onlyTells')}</p>
          </details>
        )}
      </div>
    </Card>
  )
}

/** Sessions detail: the share, the worst stretch and the timeline of one finished session. */
export function ThrottleBody({ session }: { session: SessionRecord }): ReactNode {
  const { t, fmt } = useI18n()
  const s = session.summary
  if (!s) return null
  const th: ThrottleSummary | null | undefined = s.throttle
  if (th === undefined || th === null) {
    return (
      <p className="muted small" style={{ margin: 0 }}>
        {th === null && s.bottleneck !== undefined && s.bottleneck !== null
          ? t('insights.th.card.noSummaryShort')
          : t('insights.th.card.noSummary')}
      </p>
    )
  }
  const advice = th.dominant ? adviceFor(th.dominant, th.worst?.scope ?? null, t, th.gpuVendor === 'nvidia') : null
  const total = Math.max(th.playSec, 1)
  return (
    <div className="stack">
      <p style={{ margin: 0 }}>
        <strong>{summaryLine(th, t)}</strong>
      </p>
      {th.dominant !== null && <div><CoachExplain subject={throttleSubject(th, t)} /></div>} {/* coach */}
      <dl className="th-facts small">
        <dt>{t('insights.th.card.heldBack')}</dt>
        <dd>{t('insights.th.card.heldBackValue', { held: mmss(th.throttledSec), play: mmss(th.playSec), pct: fmt.percent(th.share * 100) })}</dd>
        {th.bySec.thermal > 0 && (<><dt>{t('insights.th.card.heat')}</dt><dd>{mmss(th.bySec.thermal)}</dd></>)}
        {th.bySec.powerLimit > 0 && (<><dt>{t('insights.th.card.powerLimit')}</dt><dd>{mmss(th.bySec.powerLimit)}</dd></>)}
        {th.bySec.powerMode > 0 && (<><dt>{t('insights.th.card.powerMode')}</dt><dd>{mmss(th.bySec.powerMode)}</dd></>)}
        {th.bySec.unknown > 0 && (<><dt>{t('insights.th.card.noReason')}</dt><dd>{mmss(th.bySec.unknown)}</dd></>)}
        {th.bySec.powerSaving > 0 && (<><dt>{t('insights.th.card.powerSaving')}</dt><dd>{mmss(th.bySec.powerSaving)}</dd></>)}
        {th.bySec.driverManaged > 0 && (<><dt>{t('insights.th.card.setByApp')}</dt><dd>{mmss(th.bySec.driverManaged)}</dd></>)}
        {th.worst && (
          <>
            <dt>{t('insights.th.card.worst')}</dt>
            <dd>
              {t('insights.th.card.worstValue', { at: mmss(th.worst.atSec), dur: mmss(th.worst.durSec), kind: kindTitle(th.worst.kind, t) })} {th.worst.text}
            </dd>
          </>
        )}
        {th.evidence.reasonsSeen.length > 0 && (
          <>
            <dt>{t('insights.th.card.reasonsSeen')}</dt>
            <dd>{th.evidence.reasonsSeen.map((r) => reasonLabel(r, t)).join(', ')}</dd>
          </>
        )}
        {th.evidence.onBatterySec > 0 && (
          <>
            <dt>{t('insights.th.card.onBattery')}</dt>
            <dd>{mmss(th.evidence.onBatterySec)}</dd>
          </>
        )}
        {th.evidence.powerScheme && (
          <>
            <dt>{t('insights.th.card.powerPlan')}</dt>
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
        <Notice tone="info" title={t('insights.th.card.missingTitle')}>
          <ul className="th-steps">
            {th.missing.map((m) => (
              <li key={m}>{missingText(m, t)}</li>
            ))}
          </ul>
        </Notice>
      )}
    </div>
  )
}

/** One line for the Game boost coach card (the latest session of the game). */
export function ThrottleLine({ session }: { session: SessionRecord | null }): ReactNode {
  const t = useT()
  const th = session?.summary?.throttle
  if (!session || !th) return null
  return (
    <p className="small th-line" style={{ margin: '10px 0 0' }}>
      <strong>{t('insights.th.card.lineLabel')}</strong> {summaryLine(th, t)}
      {th.worst && th.share > 0 ? ` ${t('insights.th.card.lineWorst', { at: mmss(th.worst.atSec), dur: mmss(th.worst.durSec), kind: kindShort(th.worst.kind, t) })}` : ''}
    </p>

  )
}

// throttle: end
