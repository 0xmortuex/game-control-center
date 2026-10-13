/**
 * "How to use this page": five steps for the Game boost page, each with a status and a button that
 * does it or scrolls to it, and the "Recommended setup" button. The words come from guide-logic.ts.
 * Everything it does goes through the same calls the rest of the page makes (games:save and the
 * boost2:* channels); it opens no new way to change the system.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Ban, ChevronDown, ChevronRight, CircleCheck, Circle, ListChecks, WandSparkles } from 'lucide-react'
import { PRESETS, tweakDef } from '../../../shared/boost2'
import type { BoostConfig, GameProfile } from '../../../shared/schemas'
import { invoke } from '../api'
import { useGuide } from '../hooks'
import { useApp } from '../state'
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

const STATUS_LABEL: Record<StepStatus, string> = { done: 'Done', todo: 'Not yet', blocked: 'Blocked' }
const STATUS_TONE: Record<StepStatus, 'ok' | 'default' | 'warn'> = { done: 'ok', todo: 'default', blocked: 'warn' }

function StepIcon({ status }: { status: StepStatus }): ReactNode {
  const Icon = status === 'done' ? CircleCheck : status === 'blocked' ? Ban : Circle
  return <Icon size={18} aria-hidden="true" className={`guide-icon ${status}`} />
}

function RecommendedDialog({ game, autoNow, onClose, onConfirm }: { game: GameProfile; autoNow: boolean; onClose: () => void; onConfirm: (auto: boolean) => Promise<void> }): ReactNode {
  const [auto, setAuto] = useState(autoNow)
  const safe = PRESETS.find((p) => p.id === 'safe')
  return (
    <Modal
      title={`Recommended setup for ${game.name}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <AsyncButton
            variant="primary"
            icon={WandSparkles}
            onRun={async () => {
              await onConfirm(auto)
              onClose()
            }}
          >
            Set it up
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>
          This sets up the safest useful boost in one go. Nothing is applied to the game until you press Apply now. You can change every choice afterwards.
        </p>
        <ul className="small">
          <li>
            Advanced boost: the {safe?.title ?? 'Safe'} preset ({safe?.tweaks.map((t) => tweakDef(t).title).join(', ')}).
          </li>
          <li>Boost this game: switched on for {game.exe}.</li>
        </ul>
        <CheckRow
          label="Apply when the game starts, without asking"
          desc={`Off is the safe choice: you press Apply now yourself. Tick this only if you want ${game.name} boosted by itself every time it starts.`}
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
      })
    : null
  const next = steps ? nextStep(steps) : null

  const toggle = (): void => {
    void run('Remember the checklist', () => guide.update({ boostGuideOpen: !open }))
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
        await run('Turn the overlay on', () => invoke('overlay:toggle'))
        return
      case 'scroll':
        jumpTo(a.target)
        return
    }
  }

  const recommended = async (auto: boolean): Promise<void> => {
    // The same two saves the page makes by hand: the game's basic boost switch, then the advanced preset.
    if (!game.boost.enabled) await saveBoost({ ...game.boost, enabled: true })
    const r = await run('Recommended setup', () => invoke('boost2:setConfig', game.id, { preset: 'safe', auto }))
    if (!r) return
    model.snap.set(r)
    model.setPlan(null)
    setDone(
      recommendedSummary({
        gameName: game.name,
        presetTitle: PRESETS.find((p) => p.id === 'safe')?.title ?? 'Safe',
        tweakTitles: r.config.tweaks.map((t) => tweakDef(t).title),
        boostEnabled: true,
        auto: r.config.auto
      })
    )
  }

  return (
    <Card
      title="How to use this page"
      icon={ListChecks}
      className="guide-card"
      actions={
        <>
          <Button size="small" variant="primary" icon={WandSparkles} onClick={() => setDialog(true)} disabled={snap === null}>
            Recommended setup
          </Button>
          <Button size="small" variant="ghost" icon={open ? ChevronDown : ChevronRight} aria-expanded={open} aria-controls="boost-guide-body" onClick={toggle}>
            {open ? 'Hide steps' : 'Show steps'}
          </Button>
        </>
      }
    >
      <div id="boost-guide-body" className="stack">
        {done && (
          <div className="guide-done" role="status">
            <strong>Recommended setup is done for {game.name}.</strong>
            <ul className="small">
              {done.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </div>
        )}
        {!open && (
          <p className="muted small" style={{ margin: 0 }}>
            {steps === null ? 'Reading the state of this game.' : next ? `Next: ${next.title}. ${next.reason ?? next.text}` : 'All five steps are done.'}
          </p>
        )}
        {open && (
          <>
            <p className="muted small" style={{ margin: 0 }}>
              The first two cards below are the basic boost (close or freeze apps, raise priority). These five steps set up the Advanced boost further down. Nothing changes until step 4.
            </p>
            {steps === null ? (
              <p className="muted small" style={{ margin: 0 }}>
                Reading the state of this game.
              </p>
            ) : (
              <ol className="guide-steps">
                {steps.map((s) => (
                  <li key={s.id} className={`guide-step ${s.status}${next?.id === s.id ? ' next' : ''}`}>
                    <StepIcon status={s.status} />
                    <div className="guide-step-body">
                      <div className="row wrap" style={{ gap: 8 }}>
                        <strong>{s.title}</strong>
                        <Badge tone={STATUS_TONE[s.status]}>{STATUS_LABEL[s.status]}</Badge>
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
