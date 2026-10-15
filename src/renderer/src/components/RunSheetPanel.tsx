import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, RotateCcw } from 'lucide-react'
import { summarizeRun, type RunSheet, type SheetStep, type StepOutcome, type SwitchableStep } from '../../../shared/conductor'
import type { GameProfile } from '../../../shared/schemas'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { useApp } from '../state'
import { Badge, Button, Notice, Switch } from './ui'

// conductor: begin
const OUTCOME_LABEL: Record<StepOutcome, string> = {
  runs: 'Will run',
  asks: 'Asks you',
  skipped: 'Skipped',
  'switched-off': 'Switched off',
  'not-set': 'Not set up'
}
const OUTCOME_TONE: Record<StepOutcome, 'ok' | 'warn' | 'default' | 'accent'> = {
  runs: 'ok',
  asks: 'accent',
  skipped: 'warn',
  'switched-off': 'default',
  'not-set': 'default'
}

function StepRow({ step, first, last, off, onToggle, onMove }: { step: SheetStep; first: boolean; last: boolean; off: boolean; onToggle: (v: boolean) => void; onMove: (d: -1 | 1) => void }): ReactNode {
  return (
    <li className="row" style={{ alignItems: 'flex-start', gap: 10 }} data-testid={`rs-${step.key}`}>
      <span className="small faint" style={{ width: 20, textAlign: 'right' }}>
        {step.position}
      </span>
      <div className="stack tight" style={{ flex: 1, minWidth: 0 }}>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <strong>{step.title}</strong>
          <Badge tone={OUTCOME_TONE[step.outcome]}>{OUTCOME_LABEL[step.outcome]}</Badge>
        </div>
        <span className="small">{step.reason}</span>
        <span className="small faint">
          {step.detail} Setting: {step.setting}.
        </span>
      </div>
      {step.canMove && (
        <div className="row" style={{ gap: 2 }}>
          <Button aria-label={`Move up: ${step.title}`} disabled={first} onClick={() => onMove(-1)} icon={ArrowUp} iconOnly />
          <Button aria-label={`Move down: ${step.title}`} disabled={last} onClick={() => onMove(1)} icon={ArrowDown} iconOnly />
        </div>
      )}
      {step.canSwitch && <Switch label={`${step.title}: ${step.id ?? ''}`} checked={!off} onChange={onToggle} />}
    </li>
  )
}

export function GameRunSheet({ game }: { game: GameProfile }): ReactNode {
  const { status, data } = useApp()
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

  if (error) return <Notice tone="warn">The run sheet could not be read: {error}</Notice>
  if (!sheet) return <p className="muted small">Reading the run sheet.</p>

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
  const last = sheet.last ? summarizeRun(sheet.last) : null

  const Section = ({ title, hint, steps }: { title: string; hint: string; steps: SheetStep[] }): ReactNode => (
    <div className="stack tight" data-testid={`rs-${title.toLowerCase()}`}>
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
        {running ? 'This game is running: the first list shows what this run did.' : 'Dry run: this is what would happen if the game started now. Looking at it changes nothing.'} The steps are the ones the app always ran; the switches here only skip a step for this game and keep its setting.
      </p>
      {sheet.note && <Notice tone="info">{sheet.note}</Notice>}
      <Section title="Before" hint="When the game starts, in this order." steps={sheet.before} />
      <Section title="During" hint="While the game runs. These follow the game by themselves." steps={sheet.during} />
      <Section title="After" hint="When the game ends, each change is put back." steps={sheet.after} />
      {last && (
        <Notice tone={last.failed > 0 ? 'warn' : 'ok'} title={`${sheet.last?.endedAt === null ? 'This run' : 'Last run'} of ${sheet.gameName}`}>
          {last.line}
          {sheet.last && sheet.last.problems.length > 0 ? ` Not put back: ${sheet.last.problems.join('; ')}.` : ''}
        </Notice>
      )}
      {customised && (
        <div className="row">
          <Button icon={RotateCcw} onClick={() => change(() => invoke('conductor:reset', game.id))}>
            Reset this sheet
          </Button>
        </div>
      )}
    </div>
  )
}
// conductor: end
