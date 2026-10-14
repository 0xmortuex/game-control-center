/**
 * The Auto-tune card of the Boost page: the per-game switch, what is being learned, what was kept
 * and dropped (always with sample sizes), the plain log and the buttons. Every number comes from the
 * main process; this file only shows it. A percentage is never shown without the number of sessions
 * and blocks behind it (see effectLabel in src/shared/autotune.ts).
 */
import { useState, type ReactNode } from 'react'
import { Check, FlaskConical, Hourglass, Minus, Pause, Play, RotateCcw, X } from 'lucide-react'
import type { TuneGamePatch, TuneRow, TuneSnapshot } from '../../../shared/autotune'
import { invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, Modal, Notice, Segmented, SwitchRow } from '../components/ui'
import { useSnapshot } from './Boost2'

const STATE_BADGE: Record<TuneRow['state'], { tone: 'ok' | 'warn' | 'danger' | 'default' | 'accent'; label: string }> = {
  keeping: { tone: 'ok', label: 'Keeping' },
  dropped: { tone: 'default', label: 'Dropped' },
  testing: { tone: 'accent', label: 'Testing' },
  inconclusive: { tone: 'warn', label: 'Inconclusive' },
  unavailable: { tone: 'default', label: 'Not testable' }
}

function StateIcon({ state }: { state: TuneRow['state'] }): ReactNode {
  const Icon = state === 'keeping' ? Check : state === 'dropped' ? X : state === 'testing' ? Hourglass : Minus
  return <Icon size={14} aria-hidden="true" />
}

function fmtWhen(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

export function AutoTuneCard({ gameId, gameName }: { gameId: string; gameName: string }): ReactNode {
  const { run } = useApp()
  const { value, error, reload, set } = useSnapshot<TuneSnapshot>(() => invoke('tune:state', gameId), 3000, gameId)
  const [confirmReset, setConfirmReset] = useState(false)
  const [showAllLog, setShowAllLog] = useState(false)

  if (error && !value) return <Notice tone="danger" title="Auto-tune could not be read">{error}</Notice>
  if (!value || value.gameId !== gameId) return <p className="muted">Reading Auto-tune</p>
  const s = value
  const save = async (patch: TuneGamePatch): Promise<void> => {
    const r = await run('Save Auto-tune', () => invoke('tune:setGame', gameId, patch))
    if (r) set(r)
  }
  const log = [...s.log].reverse()
  const shownLog = showAllLog ? log : log.slice(0, 8)
  const cur = s.current
  const canApply = s.kept.length > 0

  return (
    <Card title={`Auto-tune for ${gameName}`} icon={FlaskConical}>
      <div className="stack" id="autotune">
        <p className="muted" style={{ margin: 0 }}>
          Instead of guessing which tweaks help, let GCC measure it on this game. When this is on, it alternates one tweak on and off between your normal play sessions and keeps only what clearly helps. It changes nothing while the game is not running and never
          touches security features.
        </p>
        {s.loadError && <Notice tone="danger">{s.loadError}</Notice>}

        <SwitchRow
          title={`Auto-tune ${gameName}`}
          desc="Off by default, and only for games you turn it on for. While it is on, it decides what the advanced boost applies when this game starts (your own list in the card above is left alone)."
          checked={s.enabled}
          onChange={(v) => void save({ enabled: v })}
        />
        <SwitchRow
          title="Pause auto-tuning (all games)"
          desc="No trials anywhere while this is on. What was already kept is still applied."
          checked={s.paused}
          onChange={(v) => void run('Pause auto-tuning', () => invoke('tune:pause', v)).then(() => reload())}
        />

        <div className="row wrap">
          <Badge tone={s.done ? 'ok' : s.enabled && !s.paused ? 'accent' : 'default'}>{s.stateLabel}</Badge>
          {s.enabled && !s.fpsReady && <Badge tone="warn">Overlay off: no FPS reading</Badge>}
          <Segmented
            label="How to test"
            value={s.mode}
            onChange={(mode) => void save({ mode })}
            options={[
              { value: 'single', label: 'One tweak at a time' },
              { value: 'fast', label: 'Fast: whole Safe preset' }
            ]}
          />
        </div>
        {s.enabled && !s.fpsReady && (
          <Notice tone="warn" title="No trial without an FPS reading">
            Auto-tune measures with the stats overlay&apos;s readings. Turn the overlay on for this game, or no session is measured (what was already kept is still applied).
          </Notice>
        )}

        {cur && (
          <Notice tone={cur.note ? 'warn' : 'info'} title={cur.title && cur.arm ? `This session: ${cur.title} is ${cur.arm === 'on' ? 'ON' : 'OFF'}` : 'This session is not a trial'}>
            {cur.arm
              ? `${cur.warmupLeft > 0 ? `Warm-up: ${cur.warmupLeft} s left before anything is counted. ` : ''}${cur.blocks} usable 10-second blocks so far.`
              : 'Nothing is being measured in this session.'}
            {cur.note ? ` ${cur.note}` : ''}
          </Notice>
        )}

        <table className="table" aria-label="Auto-tune results">
          <thead>
            <tr>
              <th>Tweak</th>
              <th>Result</th>
              <th>Sessions on / off</th>
              <th>
                <span className="sr-only">Your decision</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {s.rows.map((r) => {
              const b = STATE_BADGE[r.state]
              return (
                <tr key={r.unit}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{r.title}</div>
                    {r.tweaks.length > 1 && <div className="small muted">{r.tweaks.length} tweaks together</div>}
                  </td>
                  <td>
                    <div className="row wrap">
                      <StateIcon state={r.state} />
                      <Badge tone={b.tone}>{b.label}</Badge>
                    </div>
                    <div className="small muted">{r.text}</div>
                  </td>
                  <td className="small">
                    {r.sessionsOn} / {r.sessionsOff}
                    <div className="faint">
                      {r.blocksOn} / {r.blocksOff} blocks
                    </div>
                  </td>
                  <td>
                    <div className="btn-row">
                      <Button size="small" variant={r.overridden === 'keep' ? 'primary' : 'default'} aria-label={`Always keep ${r.title}`} onClick={() => void run('Save choice', () => invoke('tune:override', gameId, r.unit, r.overridden === 'keep' ? 'auto' : 'keep')).then((v) => v && set(v))}>
                        Keep
                      </Button>
                      <Button size="small" variant={r.overridden === 'drop' ? 'primary' : 'default'} aria-label={`Always keep ${r.title} off`} onClick={() => void run('Save choice', () => invoke('tune:override', gameId, r.unit, r.overridden === 'drop' ? 'auto' : 'drop')).then((v) => v && set(v))}>
                        Off
                      </Button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>

        <div className="btn-row">
          <AsyncButton
            variant="primary"
            icon={s.paused ? Play : Pause}
            disabled={!canApply}
            onRun={async () => {
              const r = await run('Apply what Auto-tune learned', () => invoke('tune:applyLearned', gameId), 'Applied what it learned')
              if (r) set(r)
            }}
          >
            Apply what it learned now
          </AsyncButton>
          <Button icon={RotateCcw} onClick={() => setConfirmReset(true)}>
            Reset learned settings for this game
          </Button>
        </div>
        {!canApply && <p className="faint small" style={{ margin: 0 }}>Nothing has been kept yet.</p>}

        <div className="stack tight">
          <h3 style={{ margin: 0 }}>What it did and why</h3>
          {log.length === 0 ? (
            <p className="muted small" style={{ margin: 0 }}>
              Nothing yet. Entries appear here after each play session.
            </p>
          ) : (
            <ul className="plain-list" aria-label="What Auto-tune did and why">
              {shownLog.map((l, i) => (
                <li key={`${l.at}-${i}`} className="small">
                  <span className="faint">{fmtWhen(l.at)}</span> {l.text}
                </li>
              ))}
            </ul>
          )}
          {log.length > 8 && (
            <div>
              <Button size="small" variant="ghost" onClick={() => setShowAllLog((v) => !v)}>
                {showAllLog ? 'Show fewer' : `Show all ${log.length}`}
              </Button>
            </div>
          )}
          {s.wasted > 0 && <p className="faint small" style={{ margin: 0 }}>{s.wasted} play session{s.wasted === 1 ? '' : 's'} could not be used (too short, menus, or no FPS readings).</p>}
        </div>

        <details className="tweak-details">
          <summary>How trials work, and how sure they can be</summary>
          <div className="stack tight">
            <p className="small muted" style={{ margin: 0 }}>{s.explanation}</p>
            <p className="small muted" style={{ margin: 0 }}>
              Needs at least 3 sessions and {s.minBlocks} blocks on each side, and stops after {s.maxSessionsPerArm} sessions per side.
            </p>
            <Notice tone="info">{s.caveat}</Notice>
          </div>
        </details>
      </div>
      {confirmReset && (
        <Modal
          title="Reset what Auto-tune learned?"
          onClose={() => setConfirmReset(false)}
          footer={
            <>
              <Button onClick={() => setConfirmReset(false)}>Cancel</Button>
              <AsyncButton
                variant="primary"
                onRun={async () => {
                  const r = await run('Reset Auto-tune', () => invoke('tune:reset', gameId), 'Learned settings reset')
                  if (r) set(r)
                  setConfirmReset(false)
                }}
              >
                Reset
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            This forgets every measurement and decision for {gameName} and starts testing again from the next play session. Your own choices in the advanced boost card are not changed.
          </p>
        </Modal>
      )}
    </Card>
  )
}
