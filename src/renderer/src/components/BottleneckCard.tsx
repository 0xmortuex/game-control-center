import type { ReactNode } from 'react'
import { Gauge } from 'lucide-react'
import type { SessionRecord } from '../../../shared/sessions'
import type { BottleneckVerdict } from '../../../shared/bottleneck'
import { ACTION_LABEL, adviceFor, evidenceLines, KIND_LABEL, missingHelp, type CoachAction, type EffectClass } from '../../../shared/bottleneck-advice'
import { invoke } from '../api'
import { useApp } from '../state'
import { useSessions } from '../hooks'
import { AsyncButton, Badge, Button, Card, Notice } from './ui'
import './bottleneck.css'
import { ThrottleLine } from './ThrottleCard' // throttle
import { CoachExplain } from './CoachExplain' // coach
import { bottleneckSubject } from '../../../shared/coach-subjects' // coach

// bottleneck: begin

const EFFECT_TEXT: Record<EffectClass, string> = { high: 'Likely a big effect', low: 'Small effect', none: 'No effect on FPS' }

interface BarSpec {
  label: string
  value: number | null
  /** What the bar is, for the screen reader and the tooltip. */
  detail: string
  hot: boolean
}

/** The evidence bars: GPU, busiest CPU core (or whole CPU), RAM in use and disk. A missing reading shows "not read". */
export function evidenceBars(v: BottleneckVerdict): BarSpec[] {
  const e = v.evidence
  const cpuValue = e.maxCoreP95 ?? e.cpuAvg
  return [
    { label: 'GPU', value: e.gpuAvg, detail: 'average GPU load', hot: e.gpuAvg !== null && e.gpuAvg >= 93 },
    {
      label: e.maxCoreP95 !== null ? 'CPU busiest core' : 'CPU total',
      value: cpuValue,
      detail: e.maxCoreP95 !== null ? 'busiest logical processor, 95th percentile' : 'whole-CPU load, average',
      hot: cpuValue !== null && cpuValue >= 92
    },
    {
      label: 'RAM in use',
      value: e.ramFreeMinPct === null ? null : Math.round(100 - e.ramFreeMinPct),
      detail: 'physical memory in use at the tightest moment',
      hot: e.ramFreeMinPct !== null && e.ramFreeMinPct < 8
    },
    { label: 'Disk', value: e.diskAvg, detail: 'average disk activity', hot: e.diskP95 !== null && e.diskP95 >= 85 }
  ]
}

function Bars({ v }: { v: BottleneckVerdict }): ReactNode {
  return (
    <ul className="bn-bars" aria-label="What was read during the session">
      {evidenceBars(v).map((b) => (
        <li key={b.label} className="bn-bar-row">
          <span className="bn-bar-label">{b.label}</span>
          {b.value === null ? (
            <span className="bn-bar-none">not read</span>
          ) : (
            <>
              <span className="bn-bar-track" role="meter" aria-label={`${b.label}: ${b.detail}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(b.value)}>
                <span className={`bn-bar-fill ${b.hot ? 'hot' : ''}`} style={{ width: `${Math.min(100, Math.max(0, b.value))}%` }} />
              </span>
              <span className="bn-bar-num mono">{Math.round(b.value)}%</span>
            </>
          )}
        </li>
      ))}
    </ul>
  )
}

function Verdict({ v, onAction, overlayOn }: { v: BottleneckVerdict; onAction: (a: CoachAction) => Promise<void>; overlayOn: boolean }): ReactNode {
  const a = adviceFor(v.kind)
  const tone = v.kind === 'unclear' ? 'default' : v.level === 'high' ? 'ok' : v.level === 'medium' ? 'accent' : 'warn'
  const second = v.secondary ? KIND_LABEL[v.secondary] : null
  return (
    <div className="stack">
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <strong className="bn-kind">{KIND_LABEL[v.kind]}</strong>
        <Badge tone={tone}>{v.kind === 'unclear' ? 'Not sure' : `${v.level} confidence (${Math.round(v.confidence * 100)}%)`}</Badge>
      </div>
      <p style={{ margin: 0 }}>
        <strong>{a.headline}</strong> {a.explain}
      </p>
      {second && <p className="muted small" style={{ margin: 0 }}>Next most likely: {second}.</p>}
      <div><CoachExplain subject={bottleneckSubject(v)} /></div> {/* coach */}
      <Bars v={v} />
      <ul className="bn-evidence small muted">
        {evidenceLines(v).map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
      <h3 className="bn-h">What would help</h3>
      <ul className="bn-list">
        {a.helps.map((s) => (
          <li key={s.text}>
            <span>{s.text}</span> <span className={`bn-effect ${s.effect}`}>{EFFECT_TEXT[s.effect]}</span>
            {s.action && !(s.action === 'overlay-on' && overlayOn) && (
              <>
                {' '}
                <AsyncButton size="small" onRun={() => onAction(s.action as CoachAction)}>
                  {ACTION_LABEL[s.action]}
                </AsyncButton>
              </>
            )}
          </li>
        ))}
      </ul>
      {a.wontHelp.length > 0 && (
        <>
          <h3 className="bn-h">What would not help</h3>
          <ul className="bn-list">
            {a.wontHelp.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        </>
      )}
      {v.missing.filter((m) => m !== 'ram').length > 0 && (
        <details className="bn-missing">
          <summary>What could not be read ({v.missing.length})</summary>
          <ul className="bn-list">
            {v.missing.map((m) => (
              <li key={m}>{missingHelp(m)}</li>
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
  const act = async (a: CoachAction): Promise<void> => {
    if (a === 'overlay-on') {
      await run('Overlay', () => invoke('overlay:toggle'))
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
        {gameName ? `${gameName} has no finished session yet.` : 'No finished session yet.'} Play with the overlay shown and the admin helper set up (so frame times are captured), then close the game. The verdict is worked out when the session ends.
      </p>
    )
  }
  if (!session.summary) {
    return (
      <Notice tone="info" title="No verdict: no frames were captured">
        {missingHelp('frames')}
      </Notice>
    )
  }
  const v = session.summary.bottleneck
  if (!v) {
    return (
      <p className="muted small" style={{ margin: 0 }}>
        This session was recorded before the bottleneck coach existed, so it has no verdict. The next one will.
      </p>
    )
  }
  return <Verdict v={v} onAction={act} overlayOn={status.overlay.visible} />
}

export function BottleneckCard({ session, gameName }: { session: SessionRecord | null; gameName?: string }): ReactNode {
  return (
    <Card title="Why is my game limited?" icon={Gauge}>
      <BottleneckBody session={session} gameName={gameName} />
      <ThrottleLine session={session} /> {/* throttle */}
    </Card>
  )
}

/** The Game boost page's card: the latest finished session of the selected game. */
export function BottleneckForGame({ gameId, gameName }: { gameId: string; gameName: string }): ReactNode {
  const { snapshot, error } = useSessions()
  if (error) return <Notice tone="warn" title="Session history could not be read">{error}</Notice>
  const latest = snapshot ? [...snapshot.sessions].filter((s) => s.gameId === gameId).sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt))[0] ?? null : null
  const withVerdict = snapshot ? snapshot.sessions.filter((s) => s.gameId === gameId && s.summary?.bottleneck).sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt))[0] : undefined
  return <BottleneckCard session={withVerdict ?? latest} gameName={gameName} />
}

/** The Dashboard's compact line: "Last session: GPU-bound", with the game name. */
export function BottleneckLine({ session }: { session: SessionRecord | null }): ReactNode {
  const { go } = useApp()
  const v = session?.summary?.bottleneck
  if (!session || !v) return null
  const text = v.kind === 'unclear' ? 'no single limit stood out' : `${KIND_LABEL[v.kind]} (${v.level} confidence)`
  return (
    <div className="row between bn-line">
      <span className="small">
        Last session ({session.gameName}): <strong>{text}</strong>
      </span>
      <Button size="small" variant="ghost" onClick={() => go('sessions')}>
        Why?
      </Button>
    </div>
  )
}

// bottleneck: end
