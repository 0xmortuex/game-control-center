import { useEffect, useState, type ReactNode } from 'react'
import { Gamepad2, Library, Plus, Rocket, Trash } from 'lucide-react'
import type { GameProfile, GammaPresetId } from '../../../shared/schemas'
import type { ProcessGroup } from '../../../shared/types'
import { libraryHint } from '../../../shared/game-tree'
import { invoke } from '../api'
import { useT } from '../i18n'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, EmptyState, Field, Modal, Notice, PageHead, Spinner, Switch } from '../components/ui'
import { CrosshairGameChoice } from '../components/CrosshairGame'
import { GameDisplayChoice } from '../components/GameDisplay' // extras
import { GameSceneChoice } from '../components/ScenesPanel' // scenes
import { GameAntiCheat } from '../components/AntiCheatPanel' // acgate
import { GameRunSheet } from '../components/RunSheetPanel' // conductor
import { ForecastSummary, ForecastView, useForecast } from '../components/ForecastPanel' // forecast
import { gateModeLabel, resolveGateMode } from '../../../shared/acgate' // acgate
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
  const t = useT()
  const [name, setName] = useState('')
  const [exe, setExe] = useState('')
  const [groups, setGroups] = useState<ProcessGroup[] | null>(null)
  useEffect(() => {
    void run(t('games.listProcesses'), () => invoke('processes:list')).then((g) => setGroups(g ?? []))
  }, [run, t])
  const check = checkNewGame(name, exe, data.games, t)
  return (
    <Modal
      title={t('games.addAGame')}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('games.cancel')}
          </Button>
          <AsyncButton
            variant="primary"
            disabled={!check.ok}
            onRun={async () => {
              const r = await run(t('games.add'), () => invoke('games:save', newGame(name.trim(), exe.trim())), t('games.added', { name: name.trim() }))
              if (r) onClose()
            }}
          >
            {t('games.add')}
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        {check.listProblem && <Notice tone="warn">{check.listProblem}</Notice>}
        <Field label={t('games.name')} htmlFor="ng-name" hint={check.nameProblem ?? undefined}>
          <input
            id="ng-name"
            className="input"
            value={name}
            placeholder={t('games.namePlaceholder')}
            maxLength={MAX_GAME_NAME + 20}
            aria-invalid={check.nameProblem ? true : undefined}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label={t('games.exe')} htmlFor="ng-exe" hint={check.exeProblem ?? t('games.exeHint')}>
          <input
            id="ng-exe"
            className="input mono"
            value={exe}
            placeholder={t('games.exePlaceholder')}
            maxLength={MAX_GAME_EXE + 20}
            aria-invalid={check.exeProblem ? true : undefined}
            onChange={(e) => setExe(e.target.value)}
          />
        </Field>
        <div className="field">
          <span className="label">{t('games.runningNow')}</span>
          {groups === null ? (
            <div className="row">
              <Spinner /> <span className="muted small">{t('games.readingProcesses')}</span>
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
  const t = useT()
  const forecast = useForecast(game.id) // forecast
  const running = status.runningGames.find((r) => r.gameId === game.id)
  const save = (patch: Partial<GameProfile>): void => {
    void run(t('games.save'), () => invoke('games:save', { ...game, ...patch }))
  }
  const b = game.boost
  const boostSummary = b.enabled
    ? [
        b.closeApps.length ? t('games.boost.close', { n: b.closeApps.length }) : null,
        b.suspendApps.length ? t('games.boost.suspend', { n: b.suspendApps.length }) : null,
        b.raisePriority ? t('games.boost.priority') : null,
        b.powerPlan !== 'none' ? t(`games.boost.power.${b.powerPlan}`) : null
      ]
        .filter(Boolean)
        .join(', ') || t('games.boost.onNothing')
    : t('games.boost.off')
  return (
    <Card
      title={game.name}
      icon={Gamepad2}
      actions={
        <>
          {running ? (
            <Badge tone="ok" live>
              {t('games.running')}
            </Badge>
          ) : (
            <Badge>{t('games.notRunning')}</Badge>
          )}
          <AsyncButton size="small" variant="ghost" iconOnly icon={Trash} aria-label={t('games.deleteAria', { name: game.name })} onRun={() => run(t('games.deleteRun'), () => invoke('games:delete', game.id))} />
        </>
      }
    >
      <div className="stack">
        <div className="row between">
          <span className="mono small faint">{game.exe}</span>
          {game.presetId && (
            <Button size="small" variant="ghost" icon={Library} onClick={() => go('library', game.presetId ?? undefined)}>
              {t('games.fromLibrary')}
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
          <Field label={t('games.bypassWhenStarts')} htmlFor={`gb-${game.id}`}>
            <select id={`gb-${game.id}`} className="input" value={game.bypassProfileId ?? ''} onChange={(e) => save({ bypassProfileId: e.target.value === '' ? null : e.target.value })}>
              <option value="">{t('games.none')}</option>
              {data.bypassProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('games.gammaWhilePlaying')} htmlFor={`gg-${game.id}`}>
            <select id={`gg-${game.id}`} className="input" value={game.gammaPreset} onChange={(e) => save({ gammaPreset: e.target.value as GammaPresetId })}>
              <option value="off">{t('games.gamma.off')}</option>
              <option value="light">{t('games.gamma.light')}</option>
              <option value="strong">{t('games.gamma.strong')}</option>
              <option value="custom">{t('games.gamma.custom')}</option>
            </select>
          </Field>
        </div>
        <div className="switch-row">
          <div className="text">
            <span>{t('games.showOverlay')}</span>
          </div>
          <Switch label={t('games.overlayFor', { name: game.name })} checked={game.overlay} onChange={(v) => save({ overlay: v })} />
        </div>
        <details className="xh-gamerow">
          <summary>
            <span className="xh-gamerow-name">{t('games.crosshair')}</span>
            <span className="small muted">{game.crosshair ? (game.crosshair.show ? t('games.crosshair.shows') : t('games.crosshair.chosen')) : t('games.crosshair.none')}</span>
          </summary>
          <CrosshairGameChoice game={game} />
        </details>
        {/* forecast: begin */}
        <details className="xh-gamerow" data-testid={`forecast-${game.id}`}>
          <summary>
            <span className="xh-gamerow-name">{t('games.beforeYouPlay')}</span>
            <ForecastSummary state={forecast} />
          </summary>
          <ForecastView gameId={game.id} state={forecast} showHead={false} />
        </details>
        {/* forecast: end */}
        {/* acgate: begin */}
        <details className="xh-gamerow" data-testid={`ac-${game.id}`}>
          <summary>
            <span className="xh-gamerow-name">{t('games.antiCheat')}</span>
            <span className="small muted">{gateModeLabel(resolveGateMode(game), t)}</span>
          </summary>
          <GameAntiCheat game={game} />
        </details>
        {/* acgate: end */}
        {/* conductor: begin */}
        <details className="xh-gamerow">
          <summary>
            <span className="xh-gamerow-name">{t('games.runSheet')}</span>
            <span className="small muted">{t('games.runSheetSub')}</span>
          </summary>
          <GameRunSheet game={game} />
        </details>
        {/* conductor: end */}
        {/* extras: begin */}
        <details className="xh-gamerow">
          <summary>
            <span className="xh-gamerow-name">{t('games.refreshRate')}</span>
          </summary>
          <GameDisplayChoice game={game} />
        </details>
        {/* extras: end */}
        {/* scenes: begin */}
        <details className="xh-gamerow">
          <summary>
            <span className="xh-gamerow-name">{t('games.scene')}</span>
          </summary>
          <GameSceneChoice gameId={game.id} />
        </details>
        {/* scenes: end */}
        <div className="row between">
          <span className="small muted">
            {t('games.boostLabel')}{' '}
            <strong style={{ color: 'var(--text)' }}>{boostSummary}</strong>
            {b.enabled && (b.auto ? t('games.boost.auto') : t('games.boost.asks'))}
          </span>
          <Button size="small" icon={Rocket} onClick={() => go('boost', game.id)}>
            {t('games.editBoost')}
          </Button>
        </div>
      </div>
    </Card>
  )
}

export function GamesPage(): ReactNode {
  const { data } = useApp()
  const t = useT()
  const [adding, setAdding] = useState(false)
  return (
    <div className="page">
      <PageHead
        title={t('games.title')}
        sub={t('games.sub')}
        actions={
          <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>
            {t('games.add')}
          </Button>
        }
      />
      {data.games.length === 0 ? (
        <EmptyState
          icon={Gamepad2}
          title={t('games.emptyTitle')}
          action={
            <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>
              {t('games.addAGame')}
            </Button>
          }
        >
          {t('games.emptyBody')}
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
