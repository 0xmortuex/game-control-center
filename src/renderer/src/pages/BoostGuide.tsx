/**
 * "How to use this page": five steps for the Game boost page, each with a status and a button that
 * does it or scrolls to it, and the "Recommended setup" button. The words come from guide-logic.ts.
 * Everything it does goes through the same calls the rest of the page makes (games:save and the
 * boost2:* channels); it opens no new way to change the system.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Ban, ChevronDown, ChevronRight, CircleCheck, Circle, ListChecks, WandSparkles } from 'lucide-react'
import { PRESETS } from '../../../shared/boost2'
import type { BoostConfig, GameProfile } from '../../../shared/schemas'
import { invoke } from '../api'
import { useGuide } from '../hooks'
import { useApp } from '../state'
import { useT } from '../i18n'
import { AsyncButton, Badge, Button, Card, CheckRow, Modal } from '../components/ui'
import type { AdvancedModel } from './Boost2'
import { deriveGuideSteps, GUIDE_TARGETS, nextStep, recommendedSummary, type GuideStep, type StepAction, type StepStatus } from './guide-logic'

/** Scroll an element of the page into view and move focus to it (so the next Tab continues from there). */
function jumpTo(id: string): void {
  const el = document.getElementById(id)
  if (!el) return
  const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' })
  el.focus({ preventScroll: true })
}

const STATUS_TONE: Record<StepStatus, 'ok' | 'default' | 'warn'> = { done: 'ok', todo: 'default', blocked: 'warn' }

function StepIcon({ status }: { status: StepStatus }): ReactNode {
  const Icon = status === 'done' ? CircleCheck : status === 'blocked' ? Ban : Circle
  return <Icon size={18} aria-hidden="true" className={`guide-icon ${status}`} />
}

function RecommendedDialog({ game, autoNow, onClose, onConfirm }: { game: GameProfile; autoNow: boolean; onClose: () => void; onConfirm: (auto: boolean) => Promise<void> }): ReactNode {
  const t = useT()
  const [auto, setAuto] = useState(autoNow)
  const safe = PRESETS.find((p) => p.id === 'safe')
  return (
    <Modal
      title={t('boost.guide.dialogTitle', { game: game.name })}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('boost.guide.cancel')}</Button>
          <AsyncButton
            variant="primary"
            icon={WandSparkles}
            onRun={async () => {
              await onConfirm(auto)
              onClose()
            }}
          >
            {t('boost.guide.setUp')}
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>
          {t('boost.guide.dialogIntro')}
        </p>
        <ul className="small">
          <li>
            {t('boost.guide.dialogAdvanced', { preset: t('tune.preset.safe.title'), tweaks: (safe?.tweaks ?? []).map((id) => t(`tune.tweak.${id}.title`)).join(', ') })}
          </li>
          <li>{t('boost.guide.dialogEnable', { exe: game.exe })}</li>
        </ul>
        <CheckRow
          label={t('boost.guide.dialogAuto')}
          desc={t('boost.guide.dialogAutoDesc', { game: game.name })}
          checked={auto}
          onChange={setAuto}
        />
      </div>
    </Modal>
  )
}

export function BoostGuide({
  game,
  gameCount,
  model,
  saveBoost
}: {
  game: GameProfile
  gameCount: number
  model: AdvancedModel
  /** Save the game's basic boost settings through the page's existing path (games:save); resolves when saved. */
  saveBoost: (boost: BoostConfig) => Promise<void>
}): ReactNode {
  const { status, run } = useApp()
  const t = useT()
  const guide = useGuide()
  const [dialog, setDialog] = useState(false)
  const [done, setDone] = useState<string[] | null>(null)
  useEffect(() => {
    setDone(null)
    setDialog(false)
  }, [game.id])

  const snap = model.snap.value && model.snap.value.gameId === game.id ? model.snap.value : null
  const cmp = model.compare.value && model.compare.value.gameId === game.id ? model.compare.value : null
  const open = guide.state?.file.boostGuideOpen ?? true
  const sess = snap?.session ?? null
  const steps: GuideStep[] | null = snap
    ? deriveGuideSteps({
        gameName: game.name,
        gameCount,
        boostEnabled: game.boost.enabled,
        tweaks: snap.config.tweaks,
        matchedPreset: snap.matchedPreset,
        previewed: model.plan !== null,
        gameRunning: snap.gameRunning,
        helperConnected: snap.helperConnected,
        appliedHere: sess !== null && !sess.persistentOnly && sess.gameName === game.name,
        appliedElsewhere: sess !== null && !sess.persistentOnly && sess.gameName !== game.name ? sess.gameName : null,
        autoOn: snap.config.auto,
        overlayOn: status.overlay.visible,
        compareRuns: cmp ? { off: cmp.runs.filter((r) => !r.boostOn).length, on: cmp.runs.filter((r) => r.boostOn).length } : null
      }, t)
    : null
  const next = steps ? nextStep(steps) : null

  const toggle = (): void => {
    void run(t('boost.guide.rememberRun'), () => guide.update({ boostGuideOpen: !open }))
  }

  const act = async (a: StepAction): Promise<void> => {
    switch (a.kind) {
      case 'enable':
        await saveBoost({ ...game.boost, enabled: true })
        return
      case 'safePreset':
        await model.setPreset('safe')
        return
      case 'preview':
        await model.preview()
        setTimeout(() => jumpTo(GUIDE_TARGETS.plan), 60)
        return
      case 'apply':
        await model.apply()
        return
      case 'overlay':
        await run(t('boost.guide.overlayRun'), () => invoke('overlay:toggle'))
        return
      case 'scroll':
        jumpTo(a.target)
        return
    }
  }

  const recommended = async (auto: boolean): Promise<void> => {
    // The same two saves the page makes by hand: the game's basic boost switch, then the advanced preset.
    if (!game.boost.enabled) await saveBoost({ ...game.boost, enabled: true })
    const r = await run(t('boost.guide.recommendedRun'), () => invoke('boost2:setConfig', game.id, { preset: 'safe', auto }))
    if (!r) return
    model.snap.set(r)
    model.setPlan(null)
    setDone(
      recommendedSummary(
        {
          gameName: game.name,
          presetTitle: t('tune.preset.safe.title'),
          tweakTitles: r.config.tweaks.map((id) => t(`tune.tweak.${id}.title`)),
          boostEnabled: true,
          auto: r.config.auto
        },
        t
      )
    )
  }

  return (
    <Card
      title={t('boost.guide.title')}
      icon={ListChecks}
      className="guide-card"
      actions={
        <>
          <Button size="small" variant="primary" icon={WandSparkles} onClick={() => setDialog(true)} disabled={snap === null}>
            {t('boost.guide.recommended')}
          </Button>
          <Button size="small" variant="ghost" icon={open ? ChevronDown : ChevronRight} aria-expanded={open} aria-controls="boost-guide-body" onClick={toggle}>
            {open ? t('boost.guide.hide') : t('boost.guide.show')}
          </Button>
        </>
      }
    >
      <div id="boost-guide-body" className="stack">
        {done && (
          <div className="guide-done" role="status">
            <strong>{t('boost.guide.doneFor', { game: game.name })}</strong>
            <ul className="small">
              {done.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </div>
        )}
        {!open && (
          <p className="muted small" style={{ margin: 0 }}>
            {steps === null ? t('boost.guide.reading') : next ? t('boost.guide.next', { title: next.title, detail: next.reason ?? next.text }) : t('boost.guide.allDone')}
          </p>
        )}
        {open && (
          <>
            <p className="muted small" style={{ margin: 0 }}>
              {t('boost.guide.intro')}
            </p>
            {steps === null ? (
              <p className="muted small" style={{ margin: 0 }}>
                {t('boost.guide.reading')}
              </p>
            ) : (
              <ol className="guide-steps">
                {steps.map((s) => (
                  <li key={s.id} className={`guide-step ${s.status}${next?.id === s.id ? ' next' : ''}`}>
                    <StepIcon status={s.status} />
                    <div className="guide-step-body">
                      <div className="row wrap" style={{ gap: 8 }}>
                        <strong>{s.title}</strong>
                        <Badge tone={STATUS_TONE[s.status]}>{t(`boost.guide.status.${s.status}`)}</Badge>
                      </div>
                      <div className="small muted">{s.text}</div>
                      {s.reason && <div className="small guide-reason">{s.reason}</div>}
                    </div>
                    {s.action && (
                      <AsyncButton size="small" variant={next?.id === s.id && s.action.kind !== 'scroll' ? 'primary' : 'default'} onRun={() => act(s.action as StepAction)}>
                        {s.action.label}
                      </AsyncButton>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </div>
      {dialog && snap && (
        <RecommendedDialog game={game} autoNow={snap.config.auto} onClose={() => setDialog(false)} onConfirm={recommended} />
      )}
    </Card>
  )
}
