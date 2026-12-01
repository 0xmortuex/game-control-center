// scenes: begin
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Layers } from 'lucide-react'
import { MIC_PRESET_NAMES } from '../../../shared/mic'
import {
  MAX_SCENES,
  outcomeLine,
  sceneKindLabel,
  sceneValueText,
  stepSentence,
  type Scene,
  type SceneApplyResult,
  type SceneLeaveResult,
  type ScenePreview,
  type ScenesState,
  type SceneStep,
  type SceneStepKind
} from '../../../shared/scenes'
import type { DisplayState } from '../../../shared/extras'
import type { PowerPlan } from '../../../shared/types'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { useApp } from '../state'
import { useT } from '../i18n'
import { AsyncButton, Badge, Button, Card, Field, Modal, Notice } from './ui'
import './scenes.css'

const KINDS: SceneStepKind[] = ['display-refresh', 'power-plan', 'gamma', 'bypass', 'overlay', 'mic-preset']

/** The value picked for each kind; null = the scene leaves that setting alone. */
type Draft = Partial<Record<SceneStepKind, SceneStep>>

function toDraft(scene: Scene | null): Draft {
  const d: Draft = {}
  for (const s of scene?.steps ?? []) d[s.kind] = s
  return d
}

function Editor({ scene, onClose, onSaved }: { scene: Scene | null; onClose: () => void; onSaved: (s: ScenesState) => void }): ReactNode {
  const { data } = useApp()
  const t = useT()
  const [name, setName] = useState(scene?.name ?? '')
  const [draft, setDraft] = useState<Draft>(toDraft(scene))
  const [display, setDisplay] = useState<DisplayState | null>(null)
  const [plans, setPlans] = useState<PowerPlan[]>([])
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(() => {
    invoke('display:get').then(setDisplay, () => setDisplay(null))
    invoke('power:plans').then(setPlans, () => setPlans([]))
  }, [])

  const set = (kind: SceneStepKind, step: SceneStep | null): void => {
    setDraft((d) => {
      const rest = Object.fromEntries(Object.entries(d).filter(([k]) => k !== kind)) as Draft
      return step === null ? rest : { ...rest, [kind]: step }
    })
  }
  const hzOptions = display?.supportedHz ?? []
  const save = async (): Promise<void> => {
    setProblem(null)
    try {
      const steps = KINDS.map((k) => draft[k]).filter((s): s is SceneStep => s !== undefined)
      onSaved(
        await invoke('scenes:save', scene?.id ?? null, {
          name: name.trim(),
          steps
        })
      )
      onClose()
    } catch (err) {
      setProblem(errorMessage(err))
    }
  }
  const row = (kind: SceneStepKind, control: ReactNode, make: () => SceneStep | null): ReactNode => (
    <div className="scene-edit-row" key={kind}>
      <label className="scene-edit-on">
        <input type="checkbox" checked={draft[kind] !== undefined} onChange={(e) => set(kind, e.target.checked ? make() : null)} />
        <span>{sceneKindLabel(kind, t)}</span>
      </label>
      {draft[kind] !== undefined && control}
    </div>
  )
  const cur = <K extends SceneStepKind>(k: K): Extract<SceneStep, { kind: K }> | undefined => draft[k] as Extract<SceneStep, { kind: K }> | undefined
  const firstPlan = plans[0]
  const firstProfile = data.bypassProfiles[0]
  return (
    <Modal
      title={scene ? t('dashboard.scenes.editTitle', { name: scene.name }) : t('dashboard.scenes.newTitle')}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('dashboard.scenes.cancel')}</Button>
          <AsyncButton variant="primary" onRun={save}>
            {t('dashboard.scenes.save')}
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        <Field label={t('dashboard.scenes.name')} htmlFor="scene-name">
          <input id="scene-name" className="input" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder={t('dashboard.scenes.namePlaceholder')} />
        </Field>
        <p className="small muted">{t('dashboard.scenes.tickHint')}</p>
        {row(
          'display-refresh',
          <select
            aria-label={sceneKindLabel('display-refresh', t)}
            className="input"
            value={String(cur('display-refresh')?.hz ?? '')}
            onChange={(e) =>
              set('display-refresh', {
                kind: 'display-refresh',
                hz: Number(e.target.value)
              })
            }
          >
            {hzOptions.map((hz) => (
              <option key={hz} value={hz}>
                {hz} Hz
              </option>
            ))}
            {cur('display-refresh') && !hzOptions.includes(cur('display-refresh')?.hz ?? 0) && (
              <option value={String(cur('display-refresh')?.hz)}>{t('dashboard.scenes.hzNotOffered', { hz: cur('display-refresh')?.hz ?? '' })}</option>
            )}
          </select>,
          () =>
            hzOptions.length > 0
              ? {
                  kind: 'display-refresh',
                  hz: hzOptions[hzOptions.length - 1] as number
                }
              : null
        )}
        {row(
          'power-plan',
          <select
            aria-label={sceneKindLabel('power-plan', t)}
            className="input"
            value={cur('power-plan')?.guid ?? ''}
            onChange={(e) => {
              const p = plans.find((x) => x.guid === e.target.value)
              set('power-plan', {
                kind: 'power-plan',
                guid: e.target.value,
                label: p?.name
              })
            }}
          >
            {plans.map((p) => (
              <option key={p.guid} value={p.guid}>
                {p.name}
              </option>
            ))}
          </select>,
          () =>
            firstPlan
              ? {
                  kind: 'power-plan',
                  guid: firstPlan.guid,
                  label: firstPlan.name
                }
              : null
        )}
        {row(
          'gamma',
          <select
            aria-label={sceneKindLabel('gamma', t)}
            className="input"
            value={cur('gamma')?.preset ?? 'off'}
            onChange={(e) =>
              set('gamma', {
                kind: 'gamma',
                preset: e.target.value as 'off' | 'light' | 'strong' | 'custom'
              })
            }
          >
            <option value="off">{t('dashboard.scenes.gamma.off')}</option>
            <option value="light">{t('dashboard.scenes.gamma.light')}</option>
            <option value="strong">{t('dashboard.scenes.gamma.strong')}</option>
            <option value="custom">{t('dashboard.scenes.gamma.custom')}</option>
          </select>,
          () => ({ kind: 'gamma', preset: 'light' })
        )}
        {row(
          'bypass',
          <select
            aria-label={t('dashboard.scenes.bypassProfile')}
            className="input"
            value={cur('bypass')?.profileId ?? ''}
            onChange={(e) =>
              set('bypass', {
                kind: 'bypass',
                profileId: e.target.value,
                label: data.bypassProfiles.find((p) => p.id === e.target.value)?.name
              })
            }
          >
            {data.bypassProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>,
          () =>
            firstProfile
              ? {
                  kind: 'bypass',
                  profileId: firstProfile.id,
                  label: firstProfile.name
                }
              : null
        )}
        {row(
          'overlay',
          <select
            aria-label={sceneKindLabel('overlay', t)}
            className="input"
            value={cur('overlay')?.visible === false ? 'hide' : 'show'}
            onChange={(e) =>
              set('overlay', {
                kind: 'overlay',
                visible: e.target.value === 'show'
              })
            }
          >
            <option value="show">{t('dashboard.scenes.showIt')}</option>
            <option value="hide">{t('dashboard.scenes.hideIt')}</option>
          </select>,
          () => ({ kind: 'overlay', visible: true })
        )}
        {row(
          'mic-preset',
          <select
            aria-label={sceneKindLabel('mic-preset', t)}
            className="input"
            value={cur('mic-preset')?.preset ?? 'Clear'}
            onChange={(e) =>
              set('mic-preset', {
                kind: 'mic-preset',
                preset: e.target.value as (typeof MIC_PRESET_NAMES)[number]
              })
            }
          >
            {MIC_PRESET_NAMES.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>,
          () => ({ kind: 'mic-preset', preset: 'Clear' })
        )}
        {problem && <Notice tone="warn">{problem}</Notice>}
      </div>
    </Modal>
  )
}

function PreviewDialog({ preview, forGameId, onClose, onDone }: { preview: ScenePreview; forGameId: string | null; onClose: () => void; onDone: (r: SceneApplyResult) => void }): ReactNode {
  const t = useT()
  const blocked = preview.activeElsewhere !== null
  const apply = async (): Promise<void> => {
    onDone(await invoke('scenes:apply', preview.sceneId, forGameId))
    onClose()
  }
  return (
    <Modal
      title={t('dashboard.scenes.applyTitle', { name: preview.sceneName })}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('dashboard.scenes.cancel')}</Button>
          <AsyncButton variant="primary" disabled={blocked || preview.willChange === 0} onRun={apply}>
            {t('dashboard.scenes.apply')}
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        {blocked && <Notice tone="warn">{t('dashboard.scenes.leaveFirst', { name: preview.activeElsewhere ?? '' })}</Notice>}
        {preview.protectedBy.length > 0 && <Notice tone="info">{t('dashboard.scenes.protected', { games: preview.protectedBy.join(', ') })}</Notice>}
        <table className="scene-table" aria-label={t('dashboard.scenes.tableAria')}>
          <thead>
            <tr>
              <th>{t('dashboard.scenes.colSetting')}</th>
              <th>{t('dashboard.scenes.colNow')}</th>
              <th>{t('dashboard.scenes.colScene')}</th>
              <th>{t('dashboard.scenes.colResult')}</th>
            </tr>
          </thead>
          <tbody>
            {preview.rows.map((r) => (
              <tr key={r.index} data-verdict={r.verdict}>
                <td>{r.label}</td>
                <td>{r.current === null ? t('dashboard.scenes.unknown') : sceneValueText(r.kind, r.current, t)}</td>
                <td>{sceneValueText(r.kind, r.wanted, t)}</td>
                <td>{r.verdict === 'will-change' ? t('dashboard.scenes.willChange') : (r.reason ?? t(`dashboard.scenes.verdict.${r.verdict}`))}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="faint small">{t('dashboard.scenes.historyNote')}</p>
      </div>
    </Modal>
  )
}

export function ScenesPanel(): ReactNode {
  const { run } = useApp()
  const t = useT()
  const [state, setState] = useState<ScenesState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState<Scene | 'new' | null>(null)
  const [preview, setPreview] = useState<ScenePreview | null>(null)
  const [result, setResult] = useState<SceneApplyResult | SceneLeaveResult | null>(null)

  const load = useCallback(() => {
    invoke('scenes:get').then(
      (s) => {
        setState(s)
        setError(null)
      },
      (e: unknown) => setError(errorMessage(e))
    )
  }, [])
  useEffect(() => {
    load()
    const timer = window.setInterval(load, 4000)
    return () => window.clearInterval(timer)
  }, [load])

  if (error) return <Notice tone="warn">{error}</Notice>
  if (!state) return null
  const active = state.active
  return (
    <>
      <Card
        title={t('dashboard.scenes.title')}
        icon={Layers}
        actions={
          <Button size="small" disabled={state.scenes.length >= MAX_SCENES || state.loadError !== null} onClick={() => setEditing('new')}>
            {t('dashboard.scenes.newTitle')}
          </Button>
        }
      >
        <div className="stack" data-testid="scenes-panel">
          {state.loadError && (
            <Notice tone="warn" title={t('dashboard.scenes.brokenTitle')}>
              {state.loadError}{' '}
              <AsyncButton size="small" onRun={async () => setState(await invoke('scenes:resetBroken'))}>
                {t('dashboard.quickStrip.reset')}
              </AsyncButton>
            </Notice>
          )}
          {active && (
            <Notice tone="info" title={t('dashboard.scenes.onTitle', { name: active.sceneName })}>
              {active.forGameId ? t('dashboard.scenes.changedForGame', { count: active.steps.length }) : t('dashboard.scenes.changed', { count: active.steps.length })}{' '}
              <AsyncButton
                size="small"
                onRun={async () => {
                  const r = await run(t('dashboard.scenes.leave'), () => invoke('scenes:leave'))
                  if (r) setResult(r)
                  load()
                }}
              >
                {t('dashboard.scenes.leave')}
              </AsyncButton>
            </Notice>
          )}
          {state.scenes.length === 0 && !state.loadError && (
            <p className="muted small">{t('dashboard.scenes.empty')}</p>
          )}
          {state.scenes.map((s) => (
            <div className="scene-row" key={s.id}>
              <div className="grow">
                <strong>{s.name}</strong> {active?.sceneId === s.id && <Badge tone="ok">{t('dashboard.scenes.on')}</Badge>}
                <div className="small muted">{s.steps.length === 0 ? t('dashboard.scenes.noSettings') : s.steps.map((st) => stepSentence(st, t)).join('; ')}</div>
              </div>
              <div className="btn-row">
                <AsyncButton
                  size="small"
                  disabled={s.steps.length === 0}
                  onRun={async () => {
                    const p = await run(t('dashboard.scenes.previewRun'), () => invoke('scenes:preview', s.id, null))
                    if (p) setPreview(p)
                  }}
                >
                  {t('dashboard.scenes.review')}
                </AsyncButton>
                <Button size="small" disabled={active?.sceneId === s.id} onClick={() => setEditing(s)}>
                  {t('dashboard.scenes.edit')}
                </Button>
                <AsyncButton
                  size="small"
                  disabled={active?.sceneId === s.id}
                  onRun={async () => {
                    const r = await run(t('dashboard.scenes.deleteRun'), () => invoke('scenes:remove', s.id))
                    if (r) setState(r)
                  }}
                >
                  {t('dashboard.scenes.delete')}
                </AsyncButton>
              </div>
            </div>
          ))}
          {result && (
            <Notice tone={result.ok ? 'info' : 'warn'} title={result.ok ? t('dashboard.scenes.doneTitle', { name: result.sceneName }) : t('dashboard.scenes.unfinishedTitle', { name: result.sceneName })}>
              {'failedStep' in result && result.failedStep && <p>{t('dashboard.scenes.stepFailed', { label: result.failedStep.label, error: result.failedStep.error })}</p>}
              <ul className="scene-outcomes">
                {result.outcomes.map((o, i) => (
                  <li key={i}>{outcomeLine(o, t)}</li>
                ))}
              </ul>
              {result.stuck.length > 0 && <p>{t('dashboard.scenes.stuck', { list: result.stuck.join(', ') })}</p>}
            </Notice>
          )}
        </div>
      </Card>
      {editing && <Editor scene={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={setState} />}
      {preview && (
        <PreviewDialog
          preview={preview}
          forGameId={null}
          onClose={() => setPreview(null)}
          onDone={(r) => {
            setResult(r)
            load()
          }}
        />
      )}
    </>
  )
}

/** On a game's card: the scene offered when it starts, and "apply automatically". */
export function GameSceneChoice({ gameId }: { gameId: string }): ReactNode {
  const { run } = useApp()
  const t = useT()
  const [state, setState] = useState<ScenesState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<ScenePreview | null>(null)
  const [done, setDone] = useState<SceneApplyResult | null>(null)
  useEffect(() => {
    invoke('scenes:get').then(setState, (e: unknown) => setError(errorMessage(e)))
  }, [])
  if (error) return <Notice tone="warn">{error}</Notice>
  if (!state) return <p className="muted small">{t('dashboard.scenes.reading')}</p>
  const b = state.bindings[gameId] ?? null
  const save = async (sceneId: string, auto: boolean): Promise<void> => {
    const next = await run(t('dashboard.scenes.saveChoice'), () => invoke('scenes:bind', gameId, sceneId === '' ? null : { sceneId, auto }))
    if (next) setState(next)
  }
  return (
    <div className="stack tight">
      <Field label={t('dashboard.scenes.forGame')} htmlFor={`gs-${gameId}`} hint={t('dashboard.scenes.forGameHint')}>
        <select id={`gs-${gameId}`} className="input" value={b?.sceneId ?? ''} onChange={(e) => void save(e.target.value, b?.auto ?? false)}>
          <option value="">{t('dashboard.scenes.noScene')}</option>
          {state.scenes.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </Field>
      <label className="scene-edit-on">
        <input type="checkbox" disabled={b === null} checked={b?.auto ?? false} onChange={(e) => b && void save(b.sceneId, e.target.checked)} />
        <span>{t('dashboard.scenes.auto')}</span>
      </label>
      {b && (
        <AsyncButton
          size="small"
          onRun={async () => {
            const p = await run(t('dashboard.scenes.previewRun'), () => invoke('scenes:preview', b.sceneId, gameId))
            if (p) setPreview(p)
          }}
        >
          {t('dashboard.scenes.reviewNow')}
        </AsyncButton>
      )}
      {done && (
        <Notice tone={done.ok ? 'info' : 'warn'}>
          {done.ok
            ? t('dashboard.scenes.isOn', { name: done.sceneName })
            : t('dashboard.scenes.didNotFinish', { name: done.sceneName, error: done.failedStep?.error ?? t('dashboard.scenes.aStepFailed') })}
        </Notice>
      )}
      {preview && <PreviewDialog preview={preview} forGameId={gameId} onClose={() => setPreview(null)} onDone={setDone} />}
      <p className="faint small" style={{ margin: 0 }}>
        {t('dashboard.scenes.gameNote')}
      </p>
    </div>
  )
}
// scenes: end
