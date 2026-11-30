import type { ReactNode } from 'react'
import { Gauge } from 'lucide-react'
import type { SessionRecord } from '../../../shared/sessions'
import type { BottleneckVerdict } from '../../../shared/bottleneck'
import { ACTION_KEY, adviceFor, evidenceLines, kindLabel, kindWithConfidence, missingHelp, type CoachAction } from '../../../shared/bottleneck-advice'
import type { I18n, Translate } from '../../../shared/i18n'
import { invoke } from '../api'
import { useI18n, useT } from '../i18n'
import { useApp } from '../state'
import { useSessions } from '../hooks'
import { AsyncButton, Badge, Button, Card, Notice } from './ui'
import './bottleneck.css'
import { ThrottleLine } from './ThrottleCard' // throttle
import { CoachExplain } from './CoachExplain' // coach
import { bottleneckSubject } from '../../../shared/coach-subjects' // coach

// bottleneck: begin


interface BarSpec {
  label: string
  value: number | null
  /** What the bar is, for the screen reader and the tooltip. */
  detail: string
  hot: boolean
}

/** The evidence bars: GPU, busiest CPU core (or whole CPU), RAM in use and disk. A missing reading shows "not read". */
export function evidenceBars(v: BottleneckVerdict, t: Translate): BarSpec[] {
  const e = v.evidence
  const cpuValue = e.maxCoreP95 ?? e.cpuAvg
  return [
    { label: 'GPU', value: e.gpuAvg, detail: t('insights.card.barGpuDetail'), hot: e.gpuAvg !== null && e.gpuAvg >= 93 },
    {
      label: e.maxCoreP95 !== null ? t('insights.card.barCore') : t('insights.card.barCpu'),
      value: cpuValue,
      detail: e.maxCoreP95 !== null ? t('insights.card.barCoreDetail') : t('insights.card.barCpuDetail'),
      hot: cpuValue !== null && cpuValue >= 92
    },
    {
      label: t('insights.card.barRam'),
      value: e.ramFreeMinPct === null ? null : Math.round(100 - e.ramFreeMinPct),
      detail: t('insights.card.barRamDetail'),
      hot: e.ramFreeMinPct !== null && e.ramFreeMinPct < 8
    },
    { label: t('insights.card.barDisk'), value: e.diskAvg, detail: t('insights.card.barDiskDetail'), hot: e.diskP95 !== null && e.diskP95 >= 85 }
  ]
}

function Bars({ v }: { v: BottleneckVerdict }): ReactNode {
  const { t, fmt } = useI18n()
  return (
    <ul className="bn-bars" aria-label={t('insights.card.barsAria')}>
      {evidenceBars(v, t).map((b) => (
        <li key={b.label} className="bn-bar-row">
          <span className="bn-bar-label">{b.label}</span>
          {b.value === null ? (
            <span className="bn-bar-none">{t('insights.card.notRead')}</span>
          ) : (
            <>
              <span className="bn-bar-track" role="meter" aria-label={t('insights.card.barAria', { label: b.label, detail: b.detail })} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(b.value)}>
                <span className={`bn-bar-fill ${b.hot ? 'hot' : ''}`} style={{ width: `${Math.min(100, Math.max(0, b.value))}%` }} />
              </span>
              <span className="bn-bar-num mono">{fmt.percent(b.value)}</span>
            </>
          )}
        </li>
      ))}
    </ul>
  )
}

/** "high confidence (91%)" for the badge. */
function confidenceBadge(v: BottleneckVerdict, { t, fmt }: Pick<I18n, 't' | 'fmt'>): string {
  const pct = fmt.percent(v.confidence * 100)
  return v.level === 'high' ? t('insights.card.confHigh', { pct }) : v.level === 'medium' ? t('insights.card.confMedium', { pct }) : t('insights.card.confLow', { pct })
}

function Verdict({ v, onAction, overlayOn }: { v: BottleneckVerdict; onAction: (a: CoachAction) => Promise<void>; overlayOn: boolean }): ReactNode {
  const i18n = useI18n()
  const { t } = i18n
  const a = adviceFor(v.kind, t)
  const tone = v.kind === 'unclear' ? 'default' : v.level === 'high' ? 'ok' : v.level === 'medium' ? 'accent' : 'warn'
  const second = v.secondary ? kindLabel(v.secondary, t) : null
  return (
    <div className="stack">
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <strong className="bn-kind">{kindLabel(v.kind, t)}</strong>
        <Badge tone={tone}>{v.kind === 'unclear' ? t('insights.card.notSure') : confidenceBadge(v, i18n)}</Badge>
      </div>
      <p style={{ margin: 0 }}>
        <strong>{a.headline}</strong> {a.explain}
      </p>
      {second && <p className="muted small" style={{ margin: 0 }}>{t('insights.card.next', { kind: second })}</p>}
      <div><CoachExplain subject={bottleneckSubject(v, t)} /></div> {/* coach */}
      <Bars v={v} />
      <ul className="bn-evidence small muted">
        {evidenceLines(v, t).map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
      <h3 className="bn-h">{t('insights.card.helps')}</h3>
      <ul className="bn-list">
        {a.helps.map((s) => (
          <li key={s.text}>
            <span>{s.text}</span> <span className={`bn-effect ${s.effect}`}>{t(`insights.card.effect.${s.effect}`)}</span>
            {s.action && !(s.action === 'overlay-on' && overlayOn) && (
              <>
                {' '}
                <AsyncButton size="small" onRun={() => onAction(s.action as CoachAction)}>
                  {t(ACTION_KEY[s.action])}
                </AsyncButton>
              </>
            )}
          </li>
        ))}
      </ul>
      {a.wontHelp.length > 0 && (
        <>
          <h3 className="bn-h">{t('insights.card.wontHelp')}</h3>
          <ul className="bn-list">
            {a.wontHelp.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </>
      )}
      {v.missing.filter((m) => m !== 'ram').length > 0 && (
        <details className="bn-missing">
          <summary>{t('insights.card.missing', { count: v.missing.length })}</summary>
          <ul className="bn-list">
            {v.missing.map((m) => (
              <li key={m}>{missingHelp(m, t)}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

/**
 * "Why is my game limited?" for one finished session. Says exactly what is missing when there is no
 * verdict. `bare` renders without the Card frame (inside the Sessions detail).
 */
export function BottleneckBody({ session, gameName }: { session: SessionRecord | null; gameName?: string }): ReactNode {
  const { go, run, status } = useApp()
  const t = useT()
  const act = async (a: CoachAction): Promise<void> => {
    if (a === 'overlay-on') {
      await run(t('insights.card.overlayRun'), () => invoke('overlay:toggle'))
      return
    }
    if (a === 'boost-preset') go('boost', session?.gameId)
    else if (a === 'doctor') go('doctor')
    else go('sessions')
    await Promise.resolve()
  }
  if (!session) {
    return (
      <p className="muted small" style={{ margin: 0 }}>
        {gameName ? t('insights.card.noSessionFor', { game: gameName }) : t('insights.card.noSession')}
      </p>
    )
  }
  if (!session.summary) {
    return (
      <Notice tone="info" title={t('insights.card.noFrames')}>
        {missingHelp('frames', t)}
      </Notice>
    )
  }
  const v = session.summary.bottleneck
  if (!v) {
    return (
      <p className="muted small" style={{ margin: 0 }}>
        {t('insights.card.tooOld')}
      </p>
    )
  }
  return <Verdict v={v} onAction={act} overlayOn={status.overlay.visible} />
}

export function BottleneckCard({ session, gameName }: { session: SessionRecord | null; gameName?: string }): ReactNode {
  const t = useT()
  return (
    <Card title={t('insights.card.title')} icon={Gauge}>
      <BottleneckBody session={session} gameName={gameName} />
      <ThrottleLine session={session} /> {/* throttle */}
    </Card>
  )
}

/** The Game boost page's card: the latest finished session of the selected game. */
export function BottleneckForGame({ gameId, gameName }: { gameId: string; gameName: string }): ReactNode {
  const { snapshot, error } = useSessions()
  const t = useT()
  if (error) return <Notice tone="warn" title={t('insights.card.historyError')}>{error}</Notice>
  const latest = snapshot ? [...snapshot.sessions].filter((s) => s.gameId === gameId).sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt))[0] ?? null : null
  const withVerdict = snapshot ? snapshot.sessions.filter((s) => s.gameId === gameId && s.summary?.bottleneck).sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt))[0] : undefined
  return <BottleneckCard session={withVerdict ?? latest} gameName={gameName} />
}

/** The Dashboard's compact line: "Last session: GPU-bound", with the game name. */
export function BottleneckLine({ session }: { session: SessionRecord | null }): ReactNode {
  const { go } = useApp()
  const t = useT()
  const v = session?.summary?.bottleneck
  if (!session || !v) return null
  const text = v.kind === 'unclear' ? t('insights.card.lineUnclear') : kindWithConfidence(v.kind, v.level, t)
  return (
    <div className="row between bn-line">
      <span className="small">
        {t('insights.card.lastSession', { game: session.gameName })} <strong>{text}</strong>
      </span>
      <Button size="small" variant="ghost" onClick={() => go('sessions')}>
        {t('insights.card.why')}

      </Button>
    </div>
  )
}

// bottleneck: end
