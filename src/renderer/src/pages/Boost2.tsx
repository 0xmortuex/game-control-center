/**
 * The Advanced section of the Boost page: honest tweaks (each with its evidence label), presets, the
 * restore state, and the A/B Compare panel. All numbers come from the main process; this file only
 * shows them and never says a boost "worked" without them.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Eye, Gauge, Rocket, Timer, Trash2, Undo2 } from 'lucide-react'
import { Term } from '../components/Term'
import {
  BACKGROUND_ALLOW_LIST,
  EVIDENCE_LABEL,
  PRESETS,
  TWEAKS,
  tweakDef,
  type AdvancedPlan,
  type Boost2Snapshot,
  type CompareSnapshot,
  type EvidenceLevel,
  type MetricComparison,
  type TweakId
} from '../../../shared/boost2'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, CheckRow, Notice, Segmented, Switch, SwitchRow } from '../components/ui'
import { advancedBanner, ALREADY_ON_HINT, GUIDE_TARGETS, showAlreadyOnHint } from './guide-logic'
import { CoachExplain } from '../components/CoachExplain' // coach
import { boostFailureSubject } from '../../../shared/coach-subjects' // coach

const EVIDENCE_TONE: Record<EvidenceLevel, 'ok' | 'warn' | 'default'> = { proven: 'ok', situational: 'warn', placebo: 'default' }

export interface SnapshotHandle<T> {
  value: T | null
  error: string | null
  reload: () => Promise<void>
  set: (v: T) => void
}

/** Poll `load` every `intervalMs`. Read again at once when `key` changes (the picked game); an empty key reads nothing. */
export function useSnapshot<T>(load: () => Promise<T>, intervalMs: number, key: string): SnapshotHandle<T> {
  const [value, setValue] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const loadRef = useRef(load)
  loadRef.current = load
  const reload = useCallback(async () => {
    try {
      setValue(await loadRef.current())
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [])
  useEffect(() => {
    if (key === '') return
    void reload()
    const t = setInterval(() => void reload(), intervalMs)
    return () => clearInterval(t)
  }, [reload, intervalMs, key])
  return { value, error, reload, set: setValue }
}

/** Everything the advanced boost card, the compare card and the page guide share. */
export interface AdvancedModel {
  snap: SnapshotHandle<Boost2Snapshot>
  compare: SnapshotHandle<CompareSnapshot>
  /** The preview made on this page for the picked game (null: none yet). */
  plan: AdvancedPlan | null
  setPlan: (p: AdvancedPlan | null) => void
  setPreset: (preset: 'safe' | 'competitive' | 'everything') => Promise<void>
  preview: () => Promise<void>
  apply: () => Promise<void>
}

export function useAdvancedModel(gameId: string): AdvancedModel {
  const { run } = useApp()
  const snap = useSnapshot<Boost2Snapshot>(() => invoke('boost2:state', gameId), 4000, gameId)
  const compare = useSnapshot<CompareSnapshot>(() => invoke('boost2:compare', gameId), 2000, gameId)
  const [plan, setPlan] = useState<AdvancedPlan | null>(null)
  useEffect(() => setPlan(null), [gameId])
  const setSnap = snap.set
  return {
    snap,
    compare,
    plan,
    setPlan,
    setPreset: async (preset) => {
      const r = await run('Apply preset', () => invoke('boost2:setConfig', gameId, { preset }))
      if (r) {
        setSnap(r)
        setPlan(null)
      }
    },
    preview: async () => {
      const p = await run('Preview advanced boost', () => invoke('boost2:preview', gameId))
      if (p) setPlan(p)
    },
    apply: async () => {
      const r = await run('Apply advanced boost', () => invoke('boost2:apply', gameId), 'Advanced boost applied')
      if (r) {
        setSnap(r)
        setPlan(null)
      }
    }
  }
}

function PlanList({ plan }: { plan: AdvancedPlan }): ReactNode {
  return (
    <div className="plan-section" id={GUIDE_TARGETS.plan} tabIndex={-1} aria-label="Advanced boost preview">
      {plan.steps.length === 0 && <Notice tone="info">Right now the advanced boost would change nothing.</Notice>}
      {plan.steps.length > 0 && (
        <>
          <h3>Will change</h3>
          <ul>
            {plan.steps.map((s, i) => (
              <li key={`${s.tweak}-${i}`} className="small">
                <strong>{tweakDef(s.tweak).title}:</strong> {s.text}
                {s.persistent && <span className="faint"> (stays until you undo it)</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {plan.skipped.length > 0 && (
        <>
          <h3>Left alone</h3>
          {showAlreadyOnHint(plan.skipped) && <p className="small muted already-on-hint">{ALREADY_ON_HINT}</p>}
          <ul>
            {plan.skipped.map((s, i) => (
              <li key={`${s.tweak}-${i}`} className="small">
                <strong>{tweakDef(s.tweak).title}:</strong> {s.reason}
              </li>
            ))}
          </ul>
        </>
      )}
      {plan.warnings.length > 0 && (
        <>
          <h3>Notes</h3>
          <ul>
            {plan.warnings.map((w, i) => (
              <li key={i} className="small">
                {w}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

function fmtDuration(s: number): string {
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60 ? `${s % 60} s` : ''}`.trim() : `${s} s`
}

function MetricLine({ m }: { m: MetricComparison }): ReactNode {
  const tone = m.verdict === 'better' ? 'ok' : m.verdict === 'worse' ? 'danger' : 'default'
  const label =
    m.verdict === 'better'
      ? 'Higher with boost'
      : m.verdict === 'worse'
        ? 'Lower with boost'
        : m.verdict === 'no-clear-difference'
          ? 'No clear difference'
          : m.verdict === 'not-enough-data'
            ? 'Not enough data'
            : 'No data'
  const fps = m.metric === 'fpsAvg' || m.metric === 'fps1Low' || m.metric === 'fps01Low'
  return (
    <li className="compare-line">
      {fps && <Badge tone={tone}>{label}</Badge>} <span className="small">{m.text}</span>
    </li>
  )
}

function ComparePanel({ gameId, gameRunning, handle }: { gameId: string; gameRunning: boolean; handle: SnapshotHandle<CompareSnapshot> }): ReactNode {
  const { run } = useApp()
  const [seconds, setSeconds] = useState<'60' | '120' | '300'>('120')
  const { value, error, reload, set } = handle
  if (error && !value) return <Notice tone="danger">{error}</Notice>
  if (!value) return <p className="muted">Reading the measurements</p>
  const rec = value.recording
  const result = value.result
  const mine = rec.recording && rec.gameId === gameId
  return (
    <div className="stack">
      <p className="muted small" style={{ margin: 0 }}>
        Measure the game once with the boost off and once with it on, in the same place, and compare. A run is recorded from the stats overlay&apos;s readings, so turn the overlay on for the game first. Whether a run counts as
        &quot;on&quot; or &quot;off&quot; is read from the app at the time, not from what you click.
      </p>
      {value.loadError && <Notice tone="danger">{value.loadError}</Notice>}
      <div className="row between wrap">
        <div className="row">
          <Segmented
            label="Measure for"
            value={seconds}
            onChange={setSeconds}
            options={[
              { value: '60', label: '1 min' },
              { value: '120', label: '2 min' },
              { value: '300', label: '5 min' }
            ]}
          />
          {mine ? (
            <AsyncButton icon={Timer} onRun={async () => set(await invoke('boost2:compareStop', gameId))}>
              Stop and keep
            </AsyncButton>
          ) : (
            <AsyncButton
              variant="primary"
              icon={Gauge}
              disabled={!gameRunning || rec.recording}
              onRun={async () => {
                const r = await run('Start measuring', () => invoke('boost2:compareStart', gameId, Number(seconds)))
                if (r) set(r)
              }}
            >
              Start measuring
            </AsyncButton>
          )}
        </div>
        {!gameRunning && !mine && <span className="faint small">Start the game first.</span>}
      </div>
      {rec.recording && (
        <Notice tone={rec.problem ? 'warn' : 'info'} title={`Measuring ${rec.gameName ?? 'the game'} with the boost ${rec.boostOn ? 'ON' : 'OFF'}`}>
          {fmtDuration(Math.min(rec.elapsedSeconds, rec.targetSeconds))} of {fmtDuration(rec.targetSeconds)}; {rec.readings} readings so far ({rec.fpsReadings} with FPS).
          {rec.problem ? ` ${rec.problem}` : ''}
        </Notice>
      )}
      {!rec.recording && rec.problem && <Notice tone="warn">{rec.problem}</Notice>}

      {value.runs.length > 0 ? (
        <table className="table" aria-label="Recorded runs">
          <thead>
            <tr>
              <th>When</th>
              <th>Boost</th>
              <th>Length</th>
              <th>Avg FPS</th>
              <th>
                <Term id="low1">1% low</Term>
              </th>
              <th>
                <Term id="low01">0.1% low</Term>
              </th>
              <th>CPU</th>
              <th>GPU</th>
              <th>
                <span className="sr-only">Delete</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {value.runs.map((r) => {
              const avg = (xs: number[]): string => (xs.length > 0 ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1) : 'n/a')
              return (
                <tr key={r.id}>
                  <td>{new Date(r.startedAt).toLocaleString()}</td>
                  <td>
                    <Badge tone={r.boostOn ? 'ok' : 'default'}>{r.boostOn ? 'On' : 'Off'}</Badge>
                  </td>
                  <td>{fmtDuration(r.seconds)}</td>
                  <td>{r.fpsSource ? avg(r.blocks.fpsAvg) : 'no FPS'}</td>
                  <td>{avg(r.blocks.fps1Low)}</td>
                  <td>{avg(r.blocks.fps01Low)}</td>
                  <td>{avg(r.blocks.cpuLoad)}</td>
                  <td>{avg(r.blocks.gpuLoad)}</td>
                  <td>
                    <Button
                      size="small"
                      variant="ghost"
                      iconOnly
                      icon={Trash2}
                      aria-label={`Delete the run from ${new Date(r.startedAt).toLocaleString()}`}
                      onClick={() => void run('Delete run', () => invoke('boost2:compareDelete', gameId, r.id)).then((v) => v && set(v))}
                    />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      ) : (
        <p className="muted small" style={{ margin: 0 }}>
          No runs yet.
        </p>
      )}

      {result && (
        <div className="stack tight">
          <h3 style={{ margin: 0 }}>Comparison</h3>
          <p className="small muted" style={{ margin: 0 }}>
            Boost off: {result.runsA} run{result.runsA === 1 ? '' : 's'}. Boost on: {result.runsB} run{result.runsB === 1 ? '' : 's'}.
          </p>
          {result.runsA === 0 || result.runsB === 0 ? (
            <Notice tone="info">You need at least one run with the boost off and one with it on before there is anything to compare.</Notice>
          ) : (
            <ul className="plain-list">
              {result.metrics.map((m) => (
                <MetricLine key={m.metric} m={m} />
              ))}
            </ul>
          )}
          <Notice tone="info">{result.caveat}</Notice>
          {value.runs.length > 0 && (
            <div>
              <Button size="small" variant="ghost" onClick={() => void run('Clear runs', () => invoke('boost2:compareClear', gameId)).then((v) => v && set(v))}>
                Clear this game&apos;s runs
              </Button>
            </div>
          )}
        </div>
      )}
      <div className="row">
        <Button size="small" variant="ghost" onClick={() => void reload()}>
          Refresh
        </Button>
      </div>
    </div>
  )
}

export function AdvancedBoost({ gameId, gameName, model }: { gameId: string; gameName: string; model: AdvancedModel }): ReactNode {
  const { run, status } = useApp()
  const { value: snap, error, reload, set } = model.snap
  const { plan, setPlan, setPreset, preview, apply } = model

  if (error && !snap) return <Notice tone="danger" title="Advanced boost could not be read">{error}</Notice>
  if (!snap || snap.gameId !== gameId) return <p className="muted">Reading the advanced boost</p>

  const on = new Set<TweakId>(snap.config.tweaks)
  const setTweaks = async (tweaks: TweakId[]): Promise<void> => {
    const r = await run('Save advanced boost', () => invoke('boost2:setConfig', gameId, { tweaks }))
    if (r) {
      set(r)
      setPlan(null)
    }
  }
  const bgOn = on.has('bg.ecoQos') || on.has('bg.trimWorkingSet')
  const running = new Set(snap.backgroundRunning)
  const sess = snap.session
  const banner = advancedBanner({
    selectedName: gameName,
    selectedRunning: snap.gameRunning,
    tweakCount: snap.config.tweaks.length,
    autoOn: snap.config.auto,
    session: sess ? { gameName: sess.gameName, persistentOnly: sess.persistentOnly, itemCount: sess.itemCount, errors: sess.errors } : null,
    runningNames: status.runningGames.map((g) => g.name),
    last: snap.last
  })

  return (
    <div className="stack">
      <Card title={`Advanced boost for ${gameName}`} icon={Rocket}>
        <div className="stack">
          <p className="muted" style={{ margin: 0 }}>
            Extra tweaks on top of the basic boost above (priority and power plan are there, so they are not repeated). Each one shows how good the evidence for it is. Everything is read back first, put back when the game exits, and put back at the next start
            if the app crashed.
          </p>
          {snap.loadError && <Notice tone="danger">{snap.loadError}</Notice>}
          <Notice tone={banner.tone} title={banner.title}>
            {banner.body}
          </Notice>
          {/* coach: begin */}
          {(() => {
            const problems = sess && sess.errors.length > 0 ? sess.errors : (snap.last?.errors ?? [])
            return problems.length > 0 ? (
              <div>
                <CoachExplain subject={boostFailureSubject(sess?.gameName ?? snap.last?.gameName ?? null, problems)} label="Explain this problem" />
              </div>
            ) : null
          })()}
          {/* coach: end */}
          {sess && (sess.notes?.length ?? 0) > 0 && (
            <Notice tone="info" title="Skipped on purpose">
              {(sess.notes ?? []).join(' ')}
            </Notice>
          )}
          {!snap.helperConnected && (
            <Notice tone="warn" title="The admin helper is not connected">
              Tweaks marked &quot;needs helper&quot; will fail until it is (Settings). The registry tweaks do not need it.
            </Notice>
          )}

          <div className="row wrap" id={GUIDE_TARGETS.presets} tabIndex={-1}>
            <span className="small muted">Presets</span>
            {PRESETS.map((p) => (
              <Button key={p.id} size="small" variant={snap.matchedPreset === p.id ? 'primary' : 'default'} title={p.desc} onClick={() => void setPreset(p.id)}>
                {p.title}
              </Button>
            ))}
            <Badge tone={snap.matchedPreset ? 'accent' : 'default'}>{snap.matchedPreset ? `Preset: ${PRESETS.find((p) => p.id === snap.matchedPreset)?.title}` : snap.config.tweaks.length === 0 ? 'Nothing switched on' : 'Custom mix'}</Badge>
          </div>

          <table className="table" aria-label="Advanced boost tweaks">
            <thead>
              <tr>
                <th>Tweak</th>
                <th>Evidence</th>
                <th>Now / was</th>
                <th>On</th>
              </tr>
            </thead>
            <tbody>
              {TWEAKS.map((t) => {
                const row = snap.rows.find((r) => r.tweak === t.id)
                return (
                  <tr key={t.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{t.title}</div>
                      <div className="small muted">{t.summary}</div>
                      <details className="tweak-details">
                        <summary aria-label={`Details for ${t.title}`}>Details</summary>
                        <div className="small muted">{t.what}</div>
                        <div className="small faint">{t.evidenceNote}</div>
                        <div className="small faint">Undo: {t.undo}</div>
                        {t.needsHelper && <div className="small faint">Needs the admin helper.</div>}
                      </details>
                    </td>
                    <td>
                      <Badge tone={EVIDENCE_TONE[t.evidence]}>{EVIDENCE_LABEL[t.evidence]}</Badge>
                    </td>
                    <td className="small">
                      {row?.applied ? (
                        <span>
                          was {row.applied.before}
                          <br />
                          now {row.applied.after}
                          {row.applied.persistent && <span className="faint"> (stays)</span>}
                        </span>
                      ) : row?.unavailable ? (
                        <span className="faint">Not available: {row.unavailable}</span>
                      ) : (
                        <span>{row?.current ?? '-'}</span>
                      )}
                    </td>
                    <td>
                      <Switch
                        label={`Use: ${t.title}`}
                        checked={on.has(t.id)}
                        onChange={(v) => void setTweaks(v ? [...snap.config.tweaks, t.id] : snap.config.tweaks.filter((x) => x !== t.id))}
                      />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>

          {bgOn && (
            <div className="stack tight">
              <span className="small muted" style={{ fontWeight: 600 }}>
                Background apps this may touch (only programs from this fixed list; the game&apos;s own tree, security and anti-cheat processes are never touched)
              </span>
              <div className="check-grid">
                {BACKGROUND_ALLOW_LIST.map((name) => (
                  <CheckRow
                    key={name}
                    mono
                    label={name}
                    desc={running.has(name) ? 'running now' : 'not running'}
                    checked={snap.config.backgroundApps.includes(name)}
                    onChange={(v) => {
                      const next = v ? [...snap.config.backgroundApps, name] : snap.config.backgroundApps.filter((n) => n !== name)
                      void run('Save background apps', () => invoke('boost2:setConfig', gameId, { backgroundApps: next })).then((r) => r && set(r))
                    }}
                  />
                ))}
              </div>
            </div>
          )}

          <div id={GUIDE_TARGETS.auto} tabIndex={-1}>
            <SwitchRow
              title="Apply when the game starts, without asking"
              desc="Off by default. Look at a preview first."
              checked={snap.config.auto}
              disabled={snap.config.tweaks.length === 0}
              onChange={(v) => void run('Save advanced boost', () => invoke('boost2:setConfig', gameId, { auto: v })).then((r) => r && set(r))}
            />
          </div>

          <div className="btn-row" id={GUIDE_TARGETS.preview} tabIndex={-1}>
            <AsyncButton icon={Eye} onRun={preview}>
              Preview
            </AsyncButton>
            <AsyncButton variant="primary" icon={Rocket} disabled={!snap.gameRunning || snap.config.tweaks.length === 0 || (sess?.active ?? false)} onRun={apply}>
              Apply now
            </AsyncButton>
            <AsyncButton
              icon={Undo2}
              disabled={!sess}
              onRun={async () => {
                await run('Restore everything', () => invoke('boost2:restore'), 'Advanced boost restored')
                await reload()
              }}
            >
              Restore everything now
            </AsyncButton>
          </div>
          {!snap.gameRunning && <p className="faint small" style={{ margin: 0 }}>{gameName} is not running, so there is nothing to apply the boost to yet.</p>}
          {plan && <PlanList plan={plan} />}
        </div>
      </Card>

      <div id={GUIDE_TARGETS.compare} tabIndex={-1}>
        <Card title="Compare: did it help?" icon={Gauge}>
          <ComparePanel gameId={gameId} gameRunning={snap.gameRunning} handle={model.compare} />
        </Card>
      </div>

      <Card title="Read-only information">
        <div className="stack">
          <p className="muted small" style={{ margin: 0 }}>
            These are read from Windows and never changed by this app. They matter for the same goal, so the trade-off is explained.
          </p>
          <table className="table" aria-label="Windows settings that matter for games">
            <thead>
              <tr>
                <th>Setting</th>
                <th>Now</th>
                <th>What it means</th>
              </tr>
            </thead>
            <tbody>
              {snap.info.map((r) => (
                <tr key={r.id}>
                  <td style={{ fontWeight: 600 }}>{r.title}</td>
                  <td>{r.value}</td>
                  <td className="small muted">{r.advice}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  )
}
