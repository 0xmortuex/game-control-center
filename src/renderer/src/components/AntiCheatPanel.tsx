import { useEffect, useState, type ReactNode } from 'react'
import { ShieldAlert } from 'lucide-react'
import {
  antiCheatLine,
  buildAcProfile,
  CLAIM_LABELS,
  FEATURE_LABELS,
  GATE_MODE_LABELS,
  GATE_MODES,
  GATE_TEXTS,
  presetForGame,
  resolveGateMode,
  type AcProfile,
  type AcTable,
  type ClaimStatus,
  type GateMode
} from '../../../shared/acgate'
import type { GamePreset } from '../../../shared/preset-schema'
import type { GameProfile } from '../../../shared/schemas'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { useApp } from '../state'
import { AsyncButton, Badge, Field, Notice, Switch } from './ui'
import { Term } from './Term'

// acgate: begin
let tableOnce: Promise<AcTable> | null = null
/** The bundled table never changes while the app runs, so it is read once. */
function readTable(): Promise<AcTable> {
  if (tableOnce === null) {
    tableOnce = invoke('acgate:table')
    tableOnce.catch(() => {
      tableOnce = null
    })
  }
  return tableOnce
}

let presetsOnce: Promise<readonly GamePreset[]> | null = null
function readPresets(): Promise<readonly GamePreset[]> {
  if (presetsOnce === null) {
    presetsOnce = invoke('library:get').then((s) => s.presets)
    presetsOnce.catch(() => {
      presetsOnce = null
    })
  }
  return presetsOnce
}

const TONE: Record<ClaimStatus, 'danger' | 'ok' | 'default'> = { risky: 'danger', ok: 'ok', unknown: 'default' }

function ClaimRows({ profile, only }: { profile: AcProfile; only?: ReadonlySet<string> | undefined }): ReactNode {
  return (
    <ul className="stack tight" style={{ listStyle: 'none', margin: 0, padding: 0 }} data-testid="ac-claims">
      {profile.claims
        .filter((c) => !only || only.has(c.feature))
        .map((c) => (
          <li key={c.feature} className="row" style={{ alignItems: 'flex-start', gap: 8 }}>
            <Badge tone={TONE[c.status]}>{CLAIM_LABELS[c.status]}</Badge>
            <span className="small" style={{ flex: 1 }}>
              <strong style={{ textTransform: 'capitalize' }}>{FEATURE_LABELS[c.feature]}</strong>. {c.text}
              {c.source !== '' && (
                <span className="faint">
                  {' '}
                  Source: {c.source}. Last reviewed {c.reviewed}.
                </span>
              )}
            </span>
          </li>
        ))}
    </ul>
  )
}

/**
 * What is documented about a game's anti-cheat and the Control Center's features. With `game`, also
 * the per-game choices (what the gate does, stop the bypass) and, while the game runs, the one
 * click to skip the risky actions for this session. Without it (the Library), read only.
 */
export function AntiCheatPanel({ preset, game }: { preset: GamePreset | null; game?: GameProfile }): ReactNode {
  const { run, status } = useApp()
  const [table, setTable] = useState<AcTable | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    readTable().then(
      (t) => alive && setTable(t),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    return () => {
      alive = false
    }
  }, [])

  if (error) return <Notice tone="warn">The anti-cheat table could not be read: {error}</Notice>
  if (!table) return <p className="muted small">Reading the anti-cheat table.</p>

  const profile = buildAcProfile(preset, table)
  const mode: GateMode = game ? resolveGateMode(game) : 'warn'
  const running = game ? status.runningGames.some((r) => r.gameId === game.id) : false
  const save = (patch: Partial<GameProfile>): void => {
    if (game) void run('Save game', () => invoke('games:save', { ...game, ...patch }))
  }
  return (
    <div className="stack" data-testid="ac-panel">
      <p className="lib-p">
        <strong>{antiCheatLine(profile)}</strong>
        {profile.kernel === true && (
          <>
            {' '}
            (<Term id="kernelAntiCheat" />)
          </>
        )}
        . <span className="muted">Kernel level: {profile.kernelBasis}.</span>
      </p>
      {profile.presetNote && (
        <p className="lib-p muted">
          {profile.presetNote}
          {profile.presetReviewed ? ` (researched ${profile.presetReviewed})` : ''}
        </p>
      )}
      <ClaimRows profile={profile} />
      <p className="small faint">
        {GATE_TEXTS.notDocumented} Table version {table.version}, reviewed {table.reviewed}.
      </p>

      {game && (
        <div className="stack tight" data-testid="ac-choices">
          <Field label="Before this game starts" htmlFor={`acg-${game.id}`} hint={profile.kernel === true ? GATE_TEXTS.neverBlocks : `This game is not documented with a kernel-level anti-cheat, so the gate has nothing to look at. ${GATE_TEXTS.neverBlocks}`}>
            <select id={`acg-${game.id}`} className="input" value={mode} onChange={(e) => save({ antiCheatGate: e.target.value as GateMode })}>
              {GATE_MODES.map((m) => (
                <option key={m} value={m}>
                  {GATE_MODE_LABELS[m]}
                </option>
              ))}
            </select>
          </Field>
          <p className="small faint" style={{ margin: 0 }}>
            {mode === 'warn' ? GATE_TEXTS.modeWarn : mode === 'block' ? GATE_TEXTS.modeBlock : GATE_TEXTS.modeOff}
          </p>
          <div className="switch-row">
            <div className="text">
              <span>{GATE_TEXTS.stopBypass}</span>
              <span className="small faint">{GATE_TEXTS.stopBypassHint}</span>
            </div>
            <Switch label={`${GATE_TEXTS.stopBypass}: ${game.name}`} checked={game.stopBypassBeforeGame === true} onChange={(v) => save({ stopBypassBeforeGame: v })} />
          </div>
          {running && (
            <div className="row">
              <AsyncButton icon={ShieldAlert} onRun={() => run(GATE_TEXTS.skipButton, () => invoke('acgate:skipSession', game.id), 'Risky actions skipped for this session')}>
                {GATE_TEXTS.skipButton}
              </AsyncButton>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** The Games page's card of the games: loads the presets once, then shows the panel. */
export function GameAntiCheat({ game }: { game: GameProfile }): ReactNode {
  const [presets, setPresets] = useState<readonly GamePreset[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    readPresets().then(
      (p) => alive && setPresets(p),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    return () => {
      alive = false
    }
  }, [])
  if (error) return <Notice tone="warn">The game presets could not be read: {error}</Notice>
  if (!presets) return <p className="muted small">Reading the game research data.</p>
  return <AntiCheatPanel preset={presetForGame(presets, game)} game={game} />
}
// acgate: end
