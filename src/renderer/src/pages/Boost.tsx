import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Eye, Plus, Rocket, Search, Undo2, X } from 'lucide-react'
import type { BoostConfig, GameProfile } from '../../../shared/schemas'
import type { BoostPlan, ProcessGroup } from '../../../shared/types'
import { invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, Modal, Notice, PageHead, Segmented, Spinner, SwitchRow } from '../components/ui'
import { resolveBoostGameId } from './boost-logic'
// boost2: begin
import { AdvancedBoost, useAdvancedModel } from './Boost2'
// boost2: end
// tune: begin
import { AutoTuneCard } from './AutoTune'
// tune: end
// guide: begin
import { BoostGuide } from './BoostGuide'
// bottleneck: begin
import { BottleneckForGame } from '../components/BottleneckCard'
// bottleneck: end
import { GUIDE_TARGETS } from './guide-logic'
// guide: end

function ProcessPicker({ title, exclude, onPick, onClose }: { title: string; exclude: string[]; onPick: (name: string) => void; onClose: () => void }): ReactNode {
  const { run } = useApp()
  const [groups, setGroups] = useState<ProcessGroup[] | null>(null)
  const [q, setQ] = useState('')
  useEffect(() => {
    void run('List processes', () => invoke('processes:list')).then((g) => setGroups(g ?? []))
  }, [run])
  const lower = new Set(exclude.map((e) => e.toLowerCase()))
  const shown = (groups ?? []).filter((g) => g.name.toLowerCase().endsWith('.exe') && !lower.has(g.name.toLowerCase()) && g.name.toLowerCase().includes(q.toLowerCase()))
  return (
    <Modal title={title} onClose={onClose} footer={<Button onClick={onClose}>Done</Button>}>
      <p className="muted small">Pick from what is running now. Only the exe name is stored; the PIDs are looked up again each time the boost runs.</p>
      <div className="row" style={{ marginBottom: 10 }}>
        <Search size={16} aria-hidden="true" />
        <input className="input" style={{ flex: 1 }} placeholder="Filter, e.g. discord" aria-label="Filter processes" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {groups === null ? (
        <div className="row">
          <Spinner /> <span className="muted">Reading the process list</span>
        </div>
      ) : (
        <div className="list" style={{ maxHeight: 340, overflow: 'auto' }}>
          {shown.map((g) => (
            <button key={g.name} type="button" className="list-item" onClick={() => onPick(g.name)}>
              <div className="grow">
                <div className="title">{g.name}</div>
                <div className="sub">
                  {g.pids.length} process{g.pids.length === 1 ? '' : 'es'}
                </div>
              </div>
              <Plus size={16} aria-hidden="true" />
            </button>
          ))}
          {shown.length === 0 && <div className="empty">No matching processes.</div>}
        </div>
      )}
    </Modal>
  )
}

function AppList({ label, names, onRemove, onAdd }: { label: string; names: string[]; onRemove: (n: string) => void; onAdd: () => void }): ReactNode {
  return (
    <div className="stack tight">
      <div className="row between">
        <span className="small muted" style={{ fontWeight: 600 }}>
          {label}
        </span>
        <Button size="small" icon={Plus} onClick={onAdd}>
          Add from running apps
        </Button>
      </div>
      {names.length === 0 ? (
        <span className="faint small">None</span>
      ) : (
        <div className="chips">
          {names.map((n) => (
            <span key={n} className="chip">
              {n}
              <button type="button" aria-label={`Remove ${n}`} onClick={() => onRemove(n)}>
                <X size={13} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

export function PlanView({ plan }: { plan: BoostPlan }): ReactNode {
  const empty = plan.close.length === 0 && plan.suspend.length === 0 && !plan.priority && !plan.powerPlan
  return (
    <div className="plan-section">
      {empty && <Notice tone="info">Right now the boost would change nothing.</Notice>}
      {plan.close.length > 0 && (
        <>
          <h3>Will close (asked politely, then forced after 5 s)</h3>
          <ul>
            {plan.close.map((a) => (
              <li key={a.name}>
                {a.name} <span className="faint mono small">PID {a.pids.join(', ')}</span>
              </li>
            ))}
          </ul>
          {plan.relaunchClosed && <p className="faint small">They are started again when the game exits.</p>}
        </>
      )}
      {plan.suspend.length > 0 && (
        <>
          <h3>Will suspend (frozen until the game exits)</h3>
          <ul>
            {plan.suspend.map((a) => (
              <li key={a.name}>
                {a.name} <span className="faint mono small">PID {a.pids.join(', ')}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {plan.priority && (
        <>
          <h3>Priority</h3>
          <ul>
            {plan.priority.targets ? (
              plan.priority.targets.map((t) => (
                <li key={t.pid}>
                  {t.startedBy ? `${t.name} (started by ${t.startedBy})` : t.name} to High <span className="faint mono small">PID {t.pid}</span>
                </li>
              ))
            ) : (
              <li>
                {plan.gameExe} to High <span className="faint mono small">PID {plan.priority.pids.join(', ')}</span>
              </li>
            )}
          </ul>
        </>
      )}
      {plan.powerPlan && (
        <>
          <h3>Power plan</h3>
          <ul>
            <li>
              {plan.powerPlan.fromName} to {plan.powerPlan.toName} (switched back afterwards)
            </li>
          </ul>
        </>
      )}
      {plan.notRunning.length > 0 && (
        <>
          <h3>Not running now (nothing to do)</h3>
          <p className="small muted" style={{ margin: 0 }}>
            {plan.notRunning.join(', ')}
          </p>
        </>
      )}
      {plan.warnings.length > 0 && (
        <>
          <h3>Notes</h3>
          <ul>
            {plan.warnings.map((w) => (
              <li key={w} className="small">
                {w}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

export function BoostPage(): ReactNode {
  const { data, status, run, focusGameId } = useApp()
  const [pickedId, setGameId] = useState<string>(focusGameId ?? status.boost.pendingGameId ?? data.games[0]?.id ?? '')
  // A picked or waiting game that no longer exists must not leave the page empty while other games are there.
  const gameId = resolveBoostGameId(pickedId, data.games)
  const game = data.games.find((g) => g.id === gameId) ?? null
  const [picker, setPicker] = useState<'close' | 'suspend' | null>(null)
  const [plan, setPlan] = useState<BoostPlan | null>(null)
  const [previewed, setPreviewed] = useState<Set<string>>(new Set())

  useEffect(() => setPlan(null), [gameId])
  // The advanced boost's state is read here so the checklist at the top and the Advanced card agree.
  const advanced = useAdvancedModel(gameId)

  const saveAsync = async (boost: BoostConfig): Promise<void> => {
    if (!game) return
    const next: GameProfile = { ...game, boost }
    await run('Save boost settings', () => invoke('games:save', next))
  }
  const save = (boost: BoostConfig): void => {
    void saveAsync(boost)
  }
  const preview = async (): Promise<void> => {
    const p = await run('Preview', () => invoke('boost:preview', gameId))
    if (p) {
      setPlan(p)
      setPreviewed((s) => new Set(s).add(gameId))
    }
  }
  const pending = status.boost.pendingGameId === gameId
  const active = status.boost.active
  const options = useMemo(() => data.games.map((g) => ({ value: g.id, label: g.name })), [data.games])

  if (!game) {
    return (
      <div className="page">
        <PageHead title="Game boost" />
        <div className="empty">Add a game on the Games page first.</div>
      </div>
    )
  }
  const bc = game.boost
  return (
    <div className="page">
      <PageHead
        title="Game boost"
        sub="Close or freeze apps while you play, raise the game's priority and switch to a faster power plan. Everything is put back when the game exits."
        actions={
          options.length > 1 ? (
            <div id={GUIDE_TARGETS.game} tabIndex={-1}>
              <Segmented label="Game" value={gameId} options={options} onChange={setGameId} />
            </div>
          ) : undefined
        }
      />

      {/* guide: begin */}
      <div style={{ marginBottom: 16 }}>
        <BoostGuide game={game} gameCount={options.length} model={advanced} saveBoost={saveAsync} />
      </div>
      {/* guide: end */}

      <div className="stack" style={{ marginBottom: 16 }}>
        {pending && (
          <Notice tone="warn" title={`${game.name} is running and the boost is waiting for you`}>
            Look at the preview on the right, then apply it or dismiss it.
          </Notice>
        )}
        {active && (
          <Notice tone="ok" title={`Boost active for ${active.gameName}`}>
            {active.errors.length > 0 ? `Some steps failed: ${active.errors.join('; ')}` : 'All steps applied. It is undone when the game exits.'}
          </Notice>
        )}
        {status.boost.last && (status.boost.last.errors.length > 0 || status.boost.last.notes.length > 0) && !active && (
          <Notice tone={status.boost.last.errors.length > 0 ? 'danger' : 'info'} title={`Last restore (${status.boost.last.gameName})`}>
            {[...status.boost.last.errors, ...status.boost.last.notes].join(' ')}
          </Notice>
        )}
      </div>

      <div className="grid cols-2">
        <Card title={`${game.name} boost settings`} icon={Rocket}>
          <div className="stack">
            <SwitchRow title="Boost this game" desc={`Runs when ${game.exe} starts.`} checked={bc.enabled} onChange={(v) => save({ ...bc, enabled: v, auto: v ? bc.auto : false })} />
            <SwitchRow
              title="Apply without asking"
              desc={previewed.has(gameId) || bc.auto ? 'Skips the review prompt when the game starts.' : 'Look at a preview first to allow this.'}
              checked={bc.auto}
              disabled={!bc.enabled || (!previewed.has(gameId) && !bc.auto)}
              onChange={(v) => save({ ...bc, auto: v })}
            />
            <div className="divider" />
            <AppList label="Close these apps" names={bc.closeApps} onAdd={() => setPicker('close')} onRemove={(n) => save({ ...bc, closeApps: bc.closeApps.filter((x) => x !== n) })} />
            <SwitchRow title="Start closed apps again afterwards" checked={bc.relaunchClosed} onChange={(v) => save({ ...bc, relaunchClosed: v })} />
            <AppList label="Suspend (freeze) these apps" names={bc.suspendApps} onAdd={() => setPicker('suspend')} onRemove={(n) => save({ ...bc, suspendApps: bc.suspendApps.filter((x) => x !== n) })} />
            <div className="divider" />
            <SwitchRow title="Raise the game's priority to High" desc="Done by the admin helper; put back when the game exits." checked={bc.raisePriority} onChange={(v) => save({ ...bc, raisePriority: v })} />
            <div className="switch-row">
              <div className="text">
                <span>Power plan while playing</span>
                <span className="desc">Your current plan comes back afterwards.</span>
              </div>
              <Segmented
                label="Power plan"
                value={bc.powerPlan}
                onChange={(v) => save({ ...bc, powerPlan: v })}
                options={[
                  { value: 'none', label: 'Keep' },
                  { value: 'high', label: 'High' },
                  { value: 'ultimate', label: 'Ultimate' }
                ]}
              />
            </div>
          </div>
        </Card>

        <Card
          title="Preview"
          icon={Eye}
          actions={
            <AsyncButton size="small" onRun={preview}>
              {plan ? 'Refresh' : 'Preview now'}
            </AsyncButton>
          }
        >
          {plan ? (
            <div className="stack">
              <PlanView plan={plan} />
              <div className="btn-row">
                {active ? (
                  <AsyncButton icon={Undo2} onRun={() => run('Restore', () => invoke('boost:restore'), 'Boost restored')}>
                    Restore now
                  </AsyncButton>
                ) : (
                  <AsyncButton
                    variant="primary"
                    icon={Rocket}
                    disabled={!bc.enabled}
                    onRun={async () => {
                      await run('Apply boost', () => invoke('boost:apply', gameId), 'Boost applied')
                      setPlan(null)
                    }}
                  >
                    Apply now
                  </AsyncButton>
                )}
                {pending && (
                  <Button variant="ghost" onClick={() => void run('Dismiss', () => invoke('boost:dismiss'))}>
                    Not this time
                  </Button>
                )}
              </div>
              <p className="faint small" style={{ margin: 0 }}>
                The list is checked again at the moment you apply, so only apps still running are touched.
              </p>
            </div>
          ) : (
            <div className="stack">
              <p className="muted" style={{ margin: 0 }}>
                See exactly which apps would be closed or frozen, which PIDs, and which power plan, before anything happens.
              </p>
              {active && (
                <AsyncButton icon={Undo2} onRun={() => run('Restore', () => invoke('boost:restore'), 'Boost restored')}>
                  Restore now
                </AsyncButton>
              )}
              <Badge tone="accent">Nothing changes until you press Apply{bc.auto ? ' (or the game starts, since auto is on)' : ''}</Badge>
            </div>
          )}
        </Card>
      </div>

      {/* boost2: begin */}
      <div style={{ marginTop: 16 }}>
        <AdvancedBoost gameId={gameId} gameName={game.name} model={advanced} />
      </div>
      {/* boost2: end */}
      {/* tune: begin */}
      <div style={{ marginTop: 16 }}>
        <AutoTuneCard gameId={gameId} gameName={game.name} />
      </div>
      {/* tune: end */}

      {/* bottleneck: begin */}
      <div style={{ marginTop: 16 }}>
        <BottleneckForGame gameId={gameId} gameName={game.name} />
      </div>
      {/* bottleneck: end */}

      {picker && (
        <ProcessPicker
          title={picker === 'close' ? 'Add apps to close' : 'Add apps to suspend'}
          exclude={[...bc.closeApps, ...bc.suspendApps, game.exe]}
          onClose={() => setPicker(null)}
          onPick={(name) => {
            if (picker === 'close') save({ ...bc, closeApps: [...bc.closeApps, name] })
            else save({ ...bc, suspendApps: [...bc.suspendApps, name] })
          }}
        />
      )}
    </div>
  )
}
