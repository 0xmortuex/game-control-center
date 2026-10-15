import { useEffect, useState, type ReactNode } from 'react'
import { Gamepad2, Library, Plus, Rocket, Trash } from 'lucide-react'
import type { GameProfile, GammaPresetId } from '../../../shared/schemas'
import type { ProcessGroup } from '../../../shared/types'
import { libraryHint } from '../../../shared/game-tree'
import { invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, EmptyState, Field, Modal, Notice, PageHead, Spinner, Switch } from '../components/ui'
import { CrosshairGameChoice } from '../components/CrosshairGame'
import { GameDisplayChoice } from '../components/GameDisplay' // extras
import { GameSceneChoice } from '../components/ScenesPanel' // scenes
import { GameAntiCheat } from '../components/AntiCheatPanel' // acgate
import { GameRunSheet } from '../components/RunSheetPanel' // conductor
import { ForecastSummary, ForecastView, useForecast } from '../components/ForecastPanel' // forecast
import { GATE_MODE_LABELS, resolveGateMode } from '../../../shared/acgate' // acgate
import { slug } from '../format'
import { checkNewGame, MAX_GAME_EXE, MAX_GAME_NAME } from './games-logic'

function newGame(name: string, exe: string): GameProfile {
  return {
    id: slug(name),
    name,
    exe,
    bypassProfileId: null,
    boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
    gammaPreset: 'off',
    overlay: false
  }
}

function AddGameModal({ onClose }: { onClose: () => void }): ReactNode {
  const { run, data } = useApp()
  const [name, setName] = useState('')
  const [exe, setExe] = useState('')
  const [groups, setGroups] = useState<ProcessGroup[] | null>(null)
  useEffect(() => {
    void run('List processes', () => invoke('processes:list')).then((g) => setGroups(g ?? []))
  }, [run])
  const check = checkNewGame(name, exe, data.games)
  return (
    <Modal
      title="Add a game"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <AsyncButton
            variant="primary"
            disabled={!check.ok}
            onRun={async () => {
              const r = await run('Add game', () => invoke('games:save', newGame(name.trim(), exe.trim())), `${name.trim()} added`)
              if (r) onClose()
            }}
          >
            Add game
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        {check.listProblem && <Notice tone="warn">{check.listProblem}</Notice>}
        <Field label="Name" htmlFor="ng-name" hint={check.nameProblem ?? undefined}>
          <input
            id="ng-name"
            className="input"
            value={name}
            placeholder="e.g. Valorant"
            maxLength={MAX_GAME_NAME + 20}
            aria-invalid={check.nameProblem ? true : undefined}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="Game exe (file name only)" htmlFor="ng-exe" hint={check.exeProblem ?? 'Start the game first to pick it from the list below.'}>
          <input
            id="ng-exe"
            className="input mono"
            value={exe}
            placeholder="e.g. VALORANT-Win64-Shipping.exe"
            maxLength={MAX_GAME_EXE + 20}
            aria-invalid={check.exeProblem ? true : undefined}
            onChange={(e) => setExe(e.target.value)}
          />
        </Field>
        <div className="field">
          <span className="label">Running now</span>
          {groups === null ? (
            <div className="row">
              <Spinner /> <span className="muted small">Reading the process list</span>
            </div>
          ) : (
            <div className="list" style={{ maxHeight: 220, overflow: 'auto' }}>
              {groups
                .filter((g) => g.name.toLowerCase().endsWith('.exe'))
                .map((g) => (
                  <button
                    key={g.name}
                    type="button"
                    className="list-item"
                    aria-selected={g.name === exe}
                    onClick={() => {
                      setExe(g.name)
                      if (!name) setName(g.name.replace(/\.exe$/i, ''))
                    }}
                  >
                    <span className="grow mono small">{g.name}</span>
                  </button>
                ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}

function GameCard({ game }: { game: GameProfile }): ReactNode {
  const { data, status, run, go } = useApp()
  const forecast = useForecast(game.id) // forecast
  const running = status.runningGames.find((r) => r.gameId === game.id)
  const save = (patch: Partial<GameProfile>): void => {
    void run('Save game', () => invoke('games:save', { ...game, ...patch }))
  }
  const b = game.boost
  const boostSummary = b.enabled
    ? [b.closeApps.length ? `close ${b.closeApps.length}` : null, b.suspendApps.length ? `suspend ${b.suspendApps.length}` : null, b.raisePriority ? 'high priority' : null, b.powerPlan !== 'none' ? `${b.powerPlan} power` : null]
        .filter(Boolean)
        .join(', ') || 'on, nothing selected'
    : 'off'
  return (
    <Card
      title={game.name}
      icon={Gamepad2}
      actions={
        <>
          {running ? (
            <Badge tone="ok" live>
              Running
            </Badge>
          ) : (
            <Badge>Not running</Badge>
          )}
          <AsyncButton size="small" variant="ghost" iconOnly icon={Trash} aria-label={`Delete ${game.name}`} onRun={() => run('Delete game', () => invoke('games:delete', game.id))} />
        </>
      }
    >
      <div className="stack">
        <div className="row between">
          <span className="mono small faint">{game.exe}</span>
          {game.presetId && (
            <Button size="small" variant="ghost" icon={Library} onClick={() => go('library', game.presetId ?? undefined)}>
              From the library
            </Button>
          )}
        </div>
        {running?.children
          ?.filter((c) => !c.inLibrary)
          .slice(0, 1)
          .map((c) => (
            <p key={c.pid} className="small muted" style={{ margin: 0 }}>
              {libraryHint(game.exe, c.name)}
            </p>
          ))}
        <div className="grid cols-2">
          <Field label="Bypass when it starts" htmlFor={`gb-${game.id}`}>
            <select id={`gb-${game.id}`} className="input" value={game.bypassProfileId ?? ''} onChange={(e) => save({ bypassProfileId: e.target.value === '' ? null : e.target.value })}>
              <option value="">None</option>
              {data.bypassProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Gamma while playing" htmlFor={`gg-${game.id}`}>
            <select id={`gg-${game.id}`} className="input" value={game.gammaPreset} onChange={(e) => save({ gammaPreset: e.target.value as GammaPresetId })}>
              <option value="off">Off</option>
              <option value="light">Light</option>
              <option value="strong">Strong</option>
              <option value="custom">Custom</option>
            </select>
          </Field>
        </div>
        <div className="switch-row">
          <div className="text">
            <span>Show the overlay while playing</span>
          </div>
          <Switch label={`Overlay for ${game.name}`} checked={game.overlay} onChange={(v) => save({ overlay: v })} />
        </div>
        <details className="xh-gamerow">
          <summary>
            <span className="xh-gamerow-name">Crosshair</span>
            <span className="small muted">{game.crosshair ? (game.crosshair.show ? 'shows when it runs' : 'chosen, does not show by itself') : 'none'}</span>
          </summary>
          <CrosshairGameChoice game={game} />
        </details>
        {/* forecast: begin */}
        <details className="xh-gamerow" data-testid={`forecast-${game.id}`}>
          <summary>
            <span className="xh-gamerow-name">Before you play</span>
            <ForecastSummary state={forecast} />
          </summary>
          <ForecastView gameId={game.id} state={forecast} showHead={false} />
        </details>
        {/* forecast: end */}
        {/* acgate: begin */}
        <details className="xh-gamerow" data-testid={`ac-${game.id}`}>
          <summary>
            <span className="xh-gamerow-name">Anti-cheat</span>
            <span className="small muted">{GATE_MODE_LABELS[resolveGateMode(game)]}</span>
          </summary>
          <GameAntiCheat game={game} />
        </details>
        {/* acgate: end */}
        {/* conductor: begin */}
        <details className="xh-gamerow">
          <summary>
            <span className="xh-gamerow-name">Run sheet</span>
            <span className="small muted">What happens before, during and after this game</span>
          </summary>
          <GameRunSheet game={game} />
        </details>
        {/* conductor: end */}
        {/* extras: begin */}
        <details className="xh-gamerow">
          <summary>
            <span className="xh-gamerow-name">Display refresh rate</span>
          </summary>
          <GameDisplayChoice game={game} />
        </details>
        {/* extras: end */}
        {/* scenes: begin */}
        <details className="xh-gamerow">
          <summary>
            <span className="xh-gamerow-name">Scene</span>
          </summary>
          <GameSceneChoice gameId={game.id} />
        </details>
        {/* scenes: end */}
        <div className="row between">
          <span className="small muted">
            Boost: <strong style={{ color: 'var(--text)' }}>{boostSummary}</strong>
            {b.enabled && (b.auto ? ' (automatic)' : ' (asks first)')}
          </span>
          <Button size="small" icon={Rocket} onClick={() => go('boost', game.id)}>
            Edit boost
          </Button>
        </div>
      </div>
    </Card>
  )
}

export function GamesPage(): ReactNode {
  const { data } = useApp()
  const [adding, setAdding] = useState(false)
  return (
    <div className="page">
      <PageHead
        title="Games"
        sub="Each game decides what happens when its exe starts: which bypass profile to run, the boost, gamma and overlay. All of it is undone when the game exits."
        actions={
          <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>
            Add game
          </Button>
        }
      />
      {data.games.length === 0 ? (
        <EmptyState
          icon={Gamepad2}
          title="No games yet"
          action={
            <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>
              Add a game
            </Button>
          }
        >
          A game profile tells the app what to do when that game starts: which bypass to run, what to boost, and whether to show the overlay. You can also pick a game from the Library, which has ready-made suggestions.
        </EmptyState>
      ) : (
        <div className="grid cols-2">
          {data.games.map((g) => (
            <GameCard key={g.id} game={g} />
          ))}
        </div>
      )}
      {adding && <AddGameModal onClose={() => setAdding(false)} />}
    </div>
  )
}
