import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, RotateCcw } from 'lucide-react'
import { summarizeRun, type RunSheet, type SheetStep, type StepOutcome, type SwitchableStep } from '../../../shared/conductor'
import type { GameProfile } from '../../../shared/schemas'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { useT } from '../i18n'
import { useApp } from '../state'
import { Badge, Button, Notice, Switch } from './ui'

// conductor: begin
const OUTCOME_TONE: Record<StepOutcome, 'ok' | 'warn' | 'default' | 'accent'> = {
  runs: 'ok',
  asks: 'accent',
  skipped: 'warn',
  'switched-off': 'default',
  'not-set': 'default'
}

function StepRow({ step, first, last, off, onToggle, onMove }: { step: SheetStep; first: boolean; last: boolean; off: boolean; onToggle: (v: boolean) => void; onMove: (d: -1 | 1) => void }): ReactNode {
  const t = useT()
  return (
    <li className="row" style={{ alignItems: 'flex-start', gap: 10 }} data-testid={`rs-${step.key}`}>
      <span className="small faint" style={{ width: 20, textAlign: 'right' }}>
        {step.position}
      </span>
      <div className="stack tight" style={{ flex: 1, minWidth: 0 }}>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <strong>{step.title}</strong>
          <Badge tone={OUTCOME_TONE[step.outcome]}>{t(`games.outcome.${step.outcome}`)}</Badge>
        </div>
        <span className="small">{step.reason}</span>
        <span className="small faint">
          {step.detail} {t('games.sheet.setting', { setting: step.setting })}
        </span>
      </div>
      {step.canMove && (
        <div className="row" style={{ gap: 2 }}>
          <Button aria-label={t('games.sheet.moveUp', { step: step.title })} disabled={first} onClick={() => onMove(-1)} icon={ArrowUp} iconOnly />
          <Button aria-label={t('games.sheet.moveDown', { step: step.title })} disabled={last} onClick={() => onMove(1)} icon={ArrowDown} iconOnly />
        </div>
      )}
      {step.canSwitch && <Switch label={`${step.title}: ${step.id ?? ''}`} checked={!off} onChange={onToggle} />}
    </li>
  )
}

export function GameRunSheet({ game }: { game: GameProfile }): ReactNode {
  const { status, data } = useApp()
  const t = useT()
  const [sheet, setSheet] = useState<RunSheet | null>(null)
  const [error, setError] = useState<string | null>(null)
  const running = status.runningGames.some((r) => r.gameId === game.id)
  const settingsKey = JSON.stringify([game, data.bypassProfiles.length, running])

  useEffect(() => {
    let live = true
    invoke('conductor:sheet', game.id).then(
      (s) => {
        if (live) {
          setSheet(s)
          setError(null)
        }
      },
      (e: unknown) => {
        if (live) setError(errorMessage(e))
      }
    )
    return () => {
      live = false
    }
  }, [game.id, settingsKey])

  const change = useCallback(
    (call: () => Promise<RunSheet>) => {
      call().then(
        (s) => {
          setSheet(s)
          setError(null)
        },
        (e: unknown) => setError(errorMessage(e))
      )
    },
    []
  )

  if (error) return <Notice tone="warn">{t('games.sheet.readFailed', { error })}</Notice>
  if (!sheet) return <p className="muted small">{t('games.sheet.reading')}</p>

  const off = new Set<string>(sheet.choice.off)
  const movableNow = sheet.before.filter((s) => s.canMove).map((s) => s.id as string)
  const toggle = (id: SwitchableStep, on: boolean): void => {
    const next = on ? sheet.choice.off.filter((x) => x !== id) : [...new Set([...sheet.choice.off, id])]
    change(() => invoke('conductor:set', game.id, { off: next }))
  }
  const move = (id: string, d: -1 | 1): void => {
    const order = [...movableNow]
    const i = order.indexOf(id)
    const j = i + d
    if (i < 0 || j < 0 || j >= order.length) return
    ;[order[i], order[j]] = [order[j] as string, order[i] as string]
    change(() => invoke('conductor:set', game.id, { order }))
  }
  const customised = sheet.choice.off.length > 0 || sheet.choice.order.length > 0
  const last = sheet.last ? summarizeRun(sheet.last, t) : null

  const Section = ({ id, title, hint, steps }: { id: 'before' | 'during' | 'after'; title: string; hint: string; steps: SheetStep[] }): ReactNode => (
    <div className="stack tight" data-testid={`rs-${id}`}>
      <h4 style={{ margin: 0 }}>{title}</h4>
      <p className="small faint" style={{ margin: 0 }}>
        {hint}
      </p>
      <ol className="stack tight" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {steps.map((s) => {
          const movables = steps.filter((x) => x.canMove)
          const mi = movables.indexOf(s)
          return <StepRow key={s.key} step={s} first={mi <= 0} last={mi === movables.length - 1} off={s.id !== null && off.has(s.id)} onToggle={(v) => s.id !== null && toggle(s.id as SwitchableStep, v)} onMove={(d) => s.id !== null && move(s.id, d)} />
        })}
      </ol>
    </div>
  )

  return (
    <div className="stack" data-testid="runsheet">
      <p className="small muted" style={{ margin: 0 }}>
        {running ? t('games.sheet.running') : t('games.sheet.dryRun')} {t('games.sheet.explain')}
      </p>
      {sheet.note && <Notice tone="info">{sheet.note}</Notice>}
      <Section id="before" title={t('games.sheet.before')} hint={t('games.sheet.beforeHint')} steps={sheet.before} />
      <Section id="during" title={t('games.sheet.during')} hint={t('games.sheet.duringHint')} steps={sheet.during} />
      <Section id="after" title={t('games.sheet.after')} hint={t('games.sheet.afterHint')} steps={sheet.after} />
      {last && (
        <Notice tone={last.failed > 0 ? 'warn' : 'ok'} title={sheet.last?.endedAt === null ? t('games.sheet.thisRun', { game: sheet.gameName }) : t('games.sheet.lastRun', { game: sheet.gameName })}>
          {last.line}
          {sheet.last && sheet.last.problems.length > 0 ? ` ${t('games.sheet.notPutBack', { problems: sheet.last.problems.join('; ') })}` : ''}
        </Notice>
      )}
      {customised && (
        <div className="row">
          <Button icon={RotateCcw} onClick={() => change(() => invoke('conductor:reset', game.id))}>
            {t('games.sheet.reset')}
          </Button>
        </div>
      )}
    </div>
  )
}
// conductor: end
