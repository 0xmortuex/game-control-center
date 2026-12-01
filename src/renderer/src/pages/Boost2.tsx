/**
 * The Advanced section of the Boost page: honest tweaks (each with its evidence label), presets, the
 * restore state, and the A/B Compare panel. All numbers come from the main process; this file only
 * shows them and never says a boost "worked" without them.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Eye, FlaskConical, Gauge, Rocket, Square, Timer, Trash2, Undo2 } from 'lucide-react'
import { Term } from '../components/Term'
import {
  BACKGROUND_ALLOW_LIST,
  PRESETS,
  TWEAKS,
  type AdvancedPlan,
  type Boost2Snapshot,
  type CompareSnapshot,
  type EvidenceLevel,
  type MetricComparison,
  type TweakId
} from '../../../shared/boost2'
import type { QuickOutcome, QuickSnapshot } from '../../../shared/quicktest' // quick
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { useI18n, useT } from '../i18n'
import type { Formatter, Translate } from '../../../shared/i18n'
import { AsyncButton, Badge, Button, Card, CheckRow, Notice, Segmented, Switch, SwitchRow } from '../components/ui'
import { advancedBanner, alreadyOnHint, GUIDE_TARGETS, showAlreadyOnHint } from './guide-logic'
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
    const timer = setInterval(() => void reload(), intervalMs)
    return () => clearInterval(timer)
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
  const t = useT()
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
      const r = await run(t('tune.ui.applyPreset'), () => invoke('boost2:setConfig', gameId, { preset }))
      if (r) {
        setSnap(r)
        setPlan(null)
      }
    },
    preview: async () => {
      const p = await run(t('tune.ui.previewRun'), () => invoke('boost2:preview', gameId))
      if (p) setPlan(p)
    },
    apply: async () => {
      const r = await run(t('tune.ui.applyRun'), () => invoke('boost2:apply', gameId), t('tune.ui.applyDone'))
      if (r) {
        setSnap(r)
        setPlan(null)
      }
    }
  }
}

function PlanList({ plan }: { plan: AdvancedPlan }): ReactNode {
  const t = useT()
  return (
    <div className="plan-section" id={GUIDE_TARGETS.plan} tabIndex={-1} aria-label={t('tune.ui.planAria')}>
      {plan.steps.length === 0 && <Notice tone="info">{t('tune.ui.planNothing')}</Notice>}
      {plan.steps.length > 0 && (
        <>
          <h3>{t('tune.ui.willChange')}</h3>
          <ul>
            {plan.steps.map((s, i) => (
              <li key={`${s.tweak}-${i}`} className="small">
                <strong>{t('tune.ui.titleWith', { title: t(`tune.tweak.${s.tweak}.title`) })}</strong> {s.text}
                {s.persistent && <span className="faint"> {t('tune.ui.staysUntilUndo')}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {plan.skipped.length > 0 && (
        <>
          <h3>{t('tune.ui.leftAlone')}</h3>
          {showAlreadyOnHint(plan.skipped) && <p className="small muted already-on-hint">{alreadyOnHint(t)}</p>}
          <ul>
            {plan.skipped.map((s, i) => (
              <li key={`${s.tweak}-${i}`} className="small">
                <strong>{t('tune.ui.titleWith', { title: t(`tune.tweak.${s.tweak}.title`) })}</strong> {s.reason}
              </li>
            ))}
          </ul>
        </>
      )}
      {plan.warnings.length > 0 && (
        <>
          <h3>{t('tune.ui.notes')}</h3>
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

function fmtDuration(s: number, t: Translate): string {
  if (s < 60) return t('tune.ui.sec', { sec: String(s) })
  const min = String(Math.floor(s / 60))
  return s % 60 ? t('tune.ui.minSec', { min, sec: String(s % 60) }) : t('tune.ui.min', { min })
}

/** A run's start, date and time in the active language. */
function runTime(iso: string, fmt: Formatter): string {
  return fmt.date(Date.parse(iso), { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })
}

function MetricLine({ m }: { m: MetricComparison }): ReactNode {
  const t = useT()
  const tone = m.verdict === 'better' ? 'ok' : m.verdict === 'worse' ? 'danger' : 'default'
  const label =
    m.verdict === 'better'
      ? t('tune.ui.verdict.better')
      : m.verdict === 'worse'
        ? t('tune.ui.verdict.worse')
        : m.verdict === 'no-clear-difference'
          ? t('tune.ui.verdict.noClear')
          : m.verdict === 'not-enough-data'
            ? t('tune.ui.verdict.notEnough')
            : t('tune.ui.verdict.noData')
  const fps = m.metric === 'fpsAvg' || m.metric === 'fps1Low' || m.metric === 'fps01Low'
  return (
    <li className="compare-line">
      {fps && <Badge tone={tone}>{label}</Badge>} <span className="small">{m.text}</span>
    </li>
  )
}

function ComparePanel({ gameId, gameRunning, handle }: { gameId: string; gameRunning: boolean; handle: SnapshotHandle<CompareSnapshot> }): ReactNode {
  const { run } = useApp()
  const { t, fmt } = useI18n()
  const [seconds, setSeconds] = useState<'60' | '120' | '300'>('120')
  const { value, error, reload, set } = handle
  if (error && !value) return <Notice tone="danger">{error}</Notice>
  if (!value) return <p className="muted">{t('tune.ui.readingCompare')}</p>
  const rec = value.recording
  const result = value.result
  const mine = rec.recording && rec.gameId === gameId
  return (
    <div className="stack">
      <p className="muted small" style={{ margin: 0 }}>
        {t('tune.ui.compareIntro')}
      </p>
      {value.loadError && <Notice tone="danger">{value.loadError}</Notice>}
      <div className="row between wrap">
        <div className="row">
          <Segmented
            label={t('tune.ui.measureFor')}
            value={seconds}
            onChange={setSeconds}
            options={[
              { value: '60', label: t('tune.ui.min', { min: '1' }) },
              { value: '120', label: t('tune.ui.min', { min: '2' }) },
              { value: '300', label: t('tune.ui.min', { min: '5' }) }
            ]}
          />
          {mine ? (
            <AsyncButton icon={Timer} onRun={async () => set(await invoke('boost2:compareStop', gameId))}>
              {t('tune.ui.stopKeep')}
            </AsyncButton>
          ) : (
            <AsyncButton
              variant="primary"
              icon={Gauge}
              disabled={!gameRunning || rec.recording}
              onRun={async () => {
                const r = await run(t('tune.ui.startMeasuring'), () => invoke('boost2:compareStart', gameId, Number(seconds)))
                if (r) set(r)
              }}
            >
              {t('tune.ui.startMeasuring')}
            </AsyncButton>
          )}
        </div>
        {!gameRunning && !mine && <span className="faint small">{t('tune.ui.startGameFirst')}</span>}
      </div>
      {rec.recording && (
        <Notice tone={rec.problem ? 'warn' : 'info'} title={rec.boostOn ? t('tune.ui.measuringOn', { game: rec.gameName ?? t('tune.ui.theGame') }) : t('tune.ui.measuringOff', { game: rec.gameName ?? t('tune.ui.theGame') })}>
          {t('tune.ui.measuringBody', {
            elapsed: fmtDuration(Math.min(rec.elapsedSeconds, rec.targetSeconds), t),
            target: fmtDuration(rec.targetSeconds, t),
            readings: fmt.number(rec.readings),
            fps: fmt.number(rec.fpsReadings)
          })}
          {rec.problem ? ` ${rec.problem}` : ''}
        </Notice>
      )}
      {!rec.recording && rec.problem && <Notice tone="warn">{rec.problem}</Notice>}

      {value.runs.length > 0 ? (
        <table className="table" aria-label={t('tune.ui.runsAria')}>
          <thead>
            <tr>
              <th>{t('tune.ui.col.when')}</th>
              <th>{t('tune.ui.col.boost')}</th>
              <th>{t('tune.ui.col.length')}</th>
              <th>{t('tune.ui.col.avgFps')}</th>
              <th>
                <Term id="low1">{t('tune.ui.col.low1')}</Term>
              </th>
              <th>
                <Term id="low01">{t('tune.ui.col.low01')}</Term>
              </th>
              <th>{t('tune.ui.col.cpu')}</th>
              <th>{t('tune.ui.col.gpu')}</th>
              <th>
                <span className="sr-only">{t('tune.ui.col.delete')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {value.runs.map((r) => {
              const avg = (xs: number[]): string => (xs.length > 0 ? fmt.number(xs.reduce((a, b) => a + b, 0) / xs.length, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : t('tune.ui.na'))
              return (
                <tr key={r.id}>
                  <td>{runTime(r.startedAt, fmt)}</td>
                  <td>
                    <Badge tone={r.boostOn ? 'ok' : 'default'}>{r.boostOn ? t('tune.ui.on') : t('tune.ui.off')}</Badge>
                  </td>
                  <td>{fmtDuration(r.seconds, t)}</td>
                  <td>{r.fpsSource ? avg(r.blocks.fpsAvg) : t('tune.ui.noFps')}</td>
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
                      aria-label={t('tune.ui.deleteRunAria', { when: runTime(r.startedAt, fmt) })}
                      onClick={() => void run(t('tune.ui.deleteRun'), () => invoke('boost2:compareDelete', gameId, r.id)).then((v) => v && set(v))}
                    />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      ) : (
        <p className="muted small" style={{ margin: 0 }}>
          {t('tune.ui.noRuns')}
        </p>
      )}

      {result && (
        <div className="stack tight">
          <h3 style={{ margin: 0 }}>{t('tune.ui.comparison')}</h3>
          <p className="small muted" style={{ margin: 0 }}>
            {t('tune.ui.runCounts', { count: result.runsA, on: t('tune.ui.runsOn', { count: result.runsB }) })}
          </p>
          {result.runsA === 0 || result.runsB === 0 ? (
            <Notice tone="info">{t('tune.ui.needBoth')}</Notice>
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
              <Button size="small" variant="ghost" onClick={() => void run(t('tune.ui.clearRuns'), () => invoke('boost2:compareClear', gameId)).then((v) => v && set(v))}>
                {t('tune.ui.clearRunsButton')}
              </Button>
            </div>
          )}
        </div>
      )}
      <div className="row">
        <Button size="small" variant="ghost" onClick={() => void reload()}>
          {t('tune.ui.refresh')}
        </Button>
      </div>
    </div>
  )
}

// quick: begin
const QUICK_BADGE: Record<QuickOutcome, { tone: 'ok' | 'danger' | 'warn' | 'default'; key: 'better' | 'worse' | 'noClear' | 'notEnough' | 'ended' }> = {
  better: { tone: 'ok', key: 'better' },
  worse: { tone: 'danger', key: 'worse' },
  'no-clear-difference': { tone: 'default', key: 'noClear' },
  'not-enough': { tone: 'warn', key: 'notEnough' },
  ended: { tone: 'warn', key: 'ended' }
}

/** The Quick test card: one button, live progress with Stop, then one sentence and what was done about it. */
function QuickTestPanel({ gameId, onBoostChanged }: { gameId: string; onBoostChanged: () => Promise<void> }): ReactNode {
  const { run } = useApp()
  const t = useT()
  const { value, error, set } = useSnapshot<QuickSnapshot>(() => invoke('boost2:quick', gameId), 1000, gameId)
  if (error && !value) return <Notice tone="danger">{error}</Notice>
  if (!value || value.gameId !== gameId) return null
  const act = async (label: string, channel: 'boost2:quickStart' | 'boost2:quickStop' | 'boost2:quickTurnOff' | 'boost2:quickUndo'): Promise<void> => {
    const r = await run(label, () => invoke(channel, gameId))
    if (r) set(r)
    await onBoostChanged()
  }
  const p = value.progress
  const res = value.result
  return (
    <div className="stack">
      <p className="muted small" style={{ margin: 0 }}>
        {t('tune.quick.intro')}
      </p>
      {p ? (
        <Notice tone="info" title={t('tune.quick.part', { part: String(p.part), parts: String(p.parts), arm: p.arm === 'on' ? t('tune.quick.arm.on') : t('tune.quick.arm.off') })}>
          {p.phase === 'switching' ? t('tune.quick.phase.switching') : p.phase === 'settling' ? t('tune.quick.phase.settling') : t('tune.quick.phase.measuring')}{' '}
          {t('tune.quick.left', { part: fmtDuration(p.secondsLeftInPart, t), total: fmtDuration(p.secondsLeftTotal, t), blocks: String(p.blocks) })}
        </Notice>
      ) : null}
      <div className="row wrap">
        {p ? (
          <AsyncButton icon={Square} onRun={() => act(t('tune.quick.stopRun'), 'boost2:quickStop')}>
            {t('tune.quick.stop')}
          </AsyncButton>
        ) : (
          <AsyncButton variant="primary" icon={FlaskConical} disabled={!value.canStart} onRun={() => act(t('tune.quick.startRun'), 'boost2:quickStart')}>
            {t('tune.quick.start')}
          </AsyncButton>
        )}
        {!p && value.blocked && <span className="faint small">{value.blocked}</span>}
      </div>
      {res && !p && (
        <div className="stack tight">
          <p style={{ margin: 0 }}>
            <Badge tone={QUICK_BADGE[res.outcome].tone}>{t(`tune.quick.badge.${QUICK_BADGE[res.outcome].key}`)}</Badge> {res.sentence}
          </p>
          {res.actionText && <p className="small" style={{ margin: 0 }}>{res.actionText}</p>}
          {res.problems.length > 0 && (
            <Notice tone="danger" title={t('tune.quick.problems')}>
              {res.problems.join(' ')}
            </Notice>
          )}
          <div className="row wrap">
            {res.action === 'offer-off' && (
              <AsyncButton icon={Undo2} onRun={() => act(t('tune.quick.turnOff'), 'boost2:quickTurnOff')}>
                {t('tune.quick.turnOff')}
              </AsyncButton>
            )}
            {res.canUndo && (
              <AsyncButton icon={Undo2} onRun={() => act(t('tune.quick.undoRun'), 'boost2:quickUndo')}>
                {t('tune.quick.undo')}
              </AsyncButton>
            )}
          </div>
          {res.caveat && <Notice tone="info">{res.caveat}</Notice>}
        </div>
      )}
    </div>
  )
}
// quick: end

export function AdvancedBoost({ gameId, gameName, model }: { gameId: string; gameName: string; model: AdvancedModel }): ReactNode {
  const { run, status } = useApp()
  const t = useT()
  const { value: snap, error, reload, set } = model.snap
  const { plan, setPlan, setPreset, preview, apply } = model

  if (error && !snap) return <Notice tone="danger" title={t('tune.ui.readError')}>{error}</Notice>
  if (!snap || snap.gameId !== gameId) return <p className="muted">{t('tune.ui.reading')}</p>

  const on = new Set<TweakId>(snap.config.tweaks)
  const setTweaks = async (tweaks: TweakId[]): Promise<void> => {
    const r = await run(t('tune.ui.saveRun'), () => invoke('boost2:setConfig', gameId, { tweaks }))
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
  }, t)

  return (
    <div className="stack">
      <Card title={t('tune.ui.cardTitle', { game: gameName })} icon={Rocket}>
        <div className="stack">
          <p className="muted" style={{ margin: 0 }}>
            {t('tune.ui.intro')}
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
                <CoachExplain subject={boostFailureSubject(sess?.gameName ?? snap.last?.gameName ?? null, problems)} label={t('tune.ui.explain')} />
              </div>
            ) : null
          })()}
          {/* coach: end */}
          {sess && (sess.notes?.length ?? 0) > 0 && (
            <Notice tone="info" title={t('tune.ui.skippedTitle')}>
              {(sess.notes ?? []).join(' ')}
            </Notice>
          )}
          {!snap.helperConnected && (
            <Notice tone="warn" title={t('tune.ui.helperTitle')}>
              {t('tune.ui.helperBody')}
            </Notice>
          )}

          <div className="row wrap" id={GUIDE_TARGETS.presets} tabIndex={-1}>
            <span className="small muted">{t('tune.ui.presets')}</span>
            {PRESETS.map((p) => (
              <Button key={p.id} size="small" variant={snap.matchedPreset === p.id ? 'primary' : 'default'} title={t(`tune.preset.${p.id}.desc`)} onClick={() => void setPreset(p.id)}>
                {t(`tune.preset.${p.id}.title`)}
              </Button>
            ))}
            <Badge tone={snap.matchedPreset ? 'accent' : 'default'}>{snap.matchedPreset ? t('tune.ui.presetBadge', { preset: t(`tune.preset.${snap.matchedPreset}.title`) }) : snap.config.tweaks.length === 0 ? t('tune.ui.nothingOn') : t('tune.ui.customMix')}</Badge>
          </div>

          <table className="table" aria-label={t('tune.ui.tweaksAria')}>
            <thead>
              <tr>
                <th>{t('tune.ui.col.tweak')}</th>
                <th>{t('tune.ui.col.evidence')}</th>
                <th>{t('tune.ui.col.nowWas')}</th>
                <th>{t('tune.ui.col.on')}</th>
              </tr>
            </thead>
            <tbody>
              {TWEAKS.map((tw) => {
                const row = snap.rows.find((r) => r.tweak === tw.id)
                const title = t(`tune.tweak.${tw.id}.title`)
                return (
                  <tr key={tw.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{title}</div>
                      <div className="small muted">{t(`tune.tweak.${tw.id}.summary`)}</div>
                      <details className="tweak-details">
                        <summary aria-label={t('tune.ui.detailsFor', { tweak: title })}>{t('tune.ui.details')}</summary>
                        <div className="small muted">{t(`tune.tweak.${tw.id}.what`)}</div>
                        <div className="small faint">{t(`tune.tweak.${tw.id}.evidenceNote`)}</div>
                        <div className="small faint">{t('tune.ui.undo', { text: t(`tune.tweak.${tw.id}.undo`) })}</div>
                        {tw.needsHelper && <div className="small faint">{t('tune.ui.needsHelper')}</div>}
                      </details>
                    </td>
                    <td>
                      <Badge tone={EVIDENCE_TONE[tw.evidence]}>{t(`tune.evidence.${tw.evidence}`)}</Badge>
                    </td>
                    <td className="small">
                      {row?.applied ? (
                        <span>
                          {t('tune.ui.was', { value: row.applied.before })}
                          <br />
                          {t('tune.ui.now', { value: row.applied.after })}
                          {row.applied.persistent && <span className="faint"> {t('tune.ui.stays')}</span>}
                        </span>
                      ) : row?.unavailable ? (
                        <span className="faint">{t('tune.ui.notAvailable', { reason: row.unavailable })}</span>
                      ) : (
                        <span>{row?.current ?? '-'}</span>
                      )}
                    </td>
                    <td>
                      <Switch
                        label={t('tune.ui.use', { tweak: title })}
                        checked={on.has(tw.id)}
                        onChange={(v) => void setTweaks(v ? [...snap.config.tweaks, tw.id] : snap.config.tweaks.filter((x) => x !== tw.id))}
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
                {t('tune.ui.bgTitle')}
              </span>
              <div className="check-grid">
                {BACKGROUND_ALLOW_LIST.map((name) => (
                  <CheckRow
                    key={name}
                    mono
                    label={name}
                    desc={running.has(name) ? t('tune.ui.runningNow') : t('tune.ui.notRunning')}
                    checked={snap.config.backgroundApps.includes(name)}
                    onChange={(v) => {
                      const next = v ? [...snap.config.backgroundApps, name] : snap.config.backgroundApps.filter((n) => n !== name)
                      void run(t('tune.ui.saveBg'), () => invoke('boost2:setConfig', gameId, { backgroundApps: next })).then((r) => r && set(r))
                    }}
                  />
                ))}
              </div>
            </div>
          )}

          <div id={GUIDE_TARGETS.auto} tabIndex={-1}>
            <SwitchRow
              title={t('tune.ui.autoTitle')}
              desc={t('tune.ui.autoDesc')}
              checked={snap.config.auto}
              disabled={snap.config.tweaks.length === 0}
              onChange={(v) => void run(t('tune.ui.saveRun'), () => invoke('boost2:setConfig', gameId, { auto: v })).then((r) => r && set(r))}
            />
          </div>

          <div className="btn-row" id={GUIDE_TARGETS.preview} tabIndex={-1}>
            <AsyncButton icon={Eye} onRun={preview}>
              {t('tune.ui.preview')}
            </AsyncButton>
            <AsyncButton variant="primary" icon={Rocket} disabled={!snap.gameRunning || snap.config.tweaks.length === 0 || (sess?.active ?? false)} onRun={apply}>
              {t('tune.ui.applyNow')}
            </AsyncButton>
            <AsyncButton
              icon={Undo2}
              disabled={!sess}
              onRun={async () => {
                await run(t('tune.ui.restoreRun'), () => invoke('boost2:restore'), t('tune.ui.restoreDone'))
                await reload()
              }}
            >
              {t('tune.ui.restoreNow')}
            </AsyncButton>
          </div>
          {!snap.gameRunning && <p className="faint small" style={{ margin: 0 }}>{t('tune.ui.gameNotRunning', { game: gameName })}</p>}
          {plan && <PlanList plan={plan} />}
        </div>
      </Card>

      <div id={GUIDE_TARGETS.compare} tabIndex={-1}>
        <Card title={t('tune.ui.compareTitle')} icon={Gauge}>
          <ComparePanel gameId={gameId} gameRunning={snap.gameRunning} handle={model.compare} />
        </Card>
      </div>

      {/* quick: begin */}
      <Card title={t('tune.quick.title')} icon={FlaskConical}>
        <QuickTestPanel gameId={gameId} onBoostChanged={reload} />
      </Card>
      {/* quick: end */}

      <Card title={t('tune.ui.infoTitle')}>
        <div className="stack">
          <p className="muted small" style={{ margin: 0 }}>
            {t('tune.ui.infoIntro')}
          </p>
          <table className="table" aria-label={t('tune.ui.infoAria')}>
            <thead>
              <tr>
                <th>{t('tune.ui.col.setting')}</th>
                <th>{t('tune.ui.col.now')}</th>
                <th>{t('tune.ui.col.meaning')}</th>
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
