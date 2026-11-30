import type { ReactNode } from 'react'
import { Mic } from 'lucide-react'
import { MAX_THRESHOLD, MIN_THRESHOLD, PUSH_LISTEN_SECONDS, WAKE_PHRASES, type VoicePatch, type VoiceState } from '../../../shared/voice'
import { invoke } from '../api'
import { useVoiceState } from '../hooks'
import { useApp } from '../state'
import { Badge, Button, Card, Field, HotkeyInput, Notice, Segmented, SwitchRow } from './ui'
import { DependencyCard } from './DependencyCard' // deps

/** The shown-everywhere "microphone is open" mark (title bar). */
export function VoiceListeningBadge(): ReactNode {
  const { state } = useVoiceState()
  if (!state?.listening) return null
  return (
    <span className="badge danger" role="status" aria-live="polite">
      <Mic size={12} aria-hidden="true" /> Listening for a voice command
    </span>
  )
}

const OUTCOME: Record<VoiceState['log'][number]['outcome'], string> = {
  done: 'Done',
  failed: 'Failed',
  'low-confidence': 'Not sure',
  unknown: 'Not a command',
  refused: 'Ignored'
}

export function VoicePanel(): ReactNode {
  const { run } = useApp()
  const { state, error } = useVoiceState()
  if (error) return <Notice tone="danger">Voice commands could not load: {error}</Notice>
  if (!state) return null
  const f = state.file
  const set = (patch: VoicePatch): void => void run('Voice commands', () => invoke('voice:set', patch))
  return (
    <Card title="Voice commands" icon={Mic} className="span-all" actions={state.listening ? <Badge tone="danger" live>Microphone open</Badge> : <Badge>{f.enabled ? 'On, not listening' : 'Off'}</Badge>}>
      <div className="stack">
        {state.loadError && (
          <Notice tone="danger">
            {state.loadError}{' '}
            <Button size="small" onClick={() => void run('Reset voice settings', () => invoke('voice:resetBroken'))}>
              Start over
            </Button>
          </Notice>
        )}
        <p className="muted small" style={{ margin: 0 }}>
          Say one of a few fixed phrases instead of clicking. Uses the speech recogniser that ships with Windows, on this PC only: nothing is sent anywhere and no audio is saved.
          The microphone is open only while the red &quot;Listening&quot; mark is shown. It never presses keys in a game.
        </p>
        {state.simulated && <Notice tone="warn">Test mode: a pretend recogniser is in use and the microphone is never opened.</Notice>}
        {state.unavailable && <Notice tone="danger">{state.unavailable}</Notice>}
        {state.unavailable && !state.safeMode && !state.simulated && <DependencyCard id="speech" /> /* deps */}
        {state.safeMode && !state.simulated && <Notice tone="info">Safe mode: voice commands cannot be turned on.</Notice>}
        <SwitchRow
          title="Voice commands"
          desc="Off by default. Turning this on checks that Windows has a speech recogniser."
          checked={f.enabled}
          disabled={state.safeMode && !state.simulated}
          onChange={(enabled) => set({ enabled })}
        />
        {f.enabled && (
          <>
            <Field label="How to start listening">
              <Segmented
                label="Listening mode"
                value={f.mode}
                options={[
                  { value: 'push', label: 'Press a key' },
                  { value: 'wake', label: 'Wake phrase' }
                ]}
                onChange={(mode) => set({ mode })}
              />
            </Field>
            {f.mode === 'push' ? (
              <>
                <Field label="Push-to-listen key" hint={`One press opens the microphone for ${PUSH_LISTEN_SECONDS} seconds, or until you press it again. (A global key cannot tell when it is let go, so it is a press, not a hold.)`}>
                  <div className="row">
                    <div style={{ flex: 1 }}>
                      <HotkeyInput label="Push-to-listen key" value={f.pushKey ?? ''} emptyText="No key (click to set)" onChange={(a) => void run('Save key', () => invoke('voice:setKey', a))} />
                    </div>
                    {f.pushKey !== null && (
                      <Button variant="ghost" size="small" onClick={() => void run('Clear key', () => invoke('voice:setKey', null))}>
                        Clear
                      </Button>
                    )}
                    <Button size="small" icon={Mic} disabled={state.listening ? false : state.unavailable !== null} onClick={() => void run('Listen', () => invoke('voice:listen'))}>
                      {state.listening ? 'Stop listening' : 'Listen now'}
                    </Button>
                  </div>
                </Field>
                {state.keyProblem && f.pushKey !== null && <Notice tone="warn">{state.keyProblem}</Notice>}
              </>
            ) : (
              <Field label="Wake phrase" hint="The microphone stays open while this mode is on; each command starts with the wake phrase, for example “hey control mute mic”.">
                <Segmented
                  label="Wake phrase"
                  value={f.wakePhrase}
                  options={WAKE_PHRASES.map((p) => ({ value: p, label: p }))}
                  onChange={(wakePhrase) => set({ wakePhrase })}
                />
              </Field>
            )}
            <Field label={`Sureness needed: ${Math.round(f.threshold * 100)}%`} hint="Anything the recogniser is less sure about is refused with “Didn't catch that”.">
              <input
                type="range"
                aria-label="Sureness needed"
                min={MIN_THRESHOLD}
                max={MAX_THRESHOLD}
                step={0.05}
                value={f.threshold}
                onChange={(e) => set({ threshold: Number(e.target.value) })}
              />
            </Field>
          </>
        )}
        <Field label="What you can say" hint="Mute / unmute mic stop and start GCC's own microphone engine (Windows' own microphone mute is not touched). Boost on needs exactly one configured game running.">
          <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
            {state.commands.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </Field>
        <Field label="Heard">
          {state.log.length === 0 ? (
            <span className="faint small">Nothing heard yet. This list is kept in memory only and is gone when the app closes.</span>
          ) : (
            <ul className="small" aria-label="Heard" style={{ margin: 0, paddingLeft: 18 }}>
              {state.log.map((l, i) => (
                <li key={`${l.at}-${i}`}>
                  <strong>{OUTCOME[l.outcome]}</strong>
                  {l.heard ? ` heard: “${l.heard}”` : ''}
                  {l.confidence !== null ? ` (${Math.round(l.confidence * 100)}%)` : ''} {l.message}
                </li>
              ))}
            </ul>
          )}
        </Field>
      </div>
    </Card>
  )
}
