// runcard: begin
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { applyInclude, defaultInclude, hardwareText, RUNCARD_TOGGLES, TOGGLE_LABEL, verdictText, type CardInclude, type CardPrepared, type CardToggle, type RunCard } from '../../../shared/runcard'
import type { SessionRecord } from '../../../shared/sessions'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { AsyncButton, Button, CheckRow, Field, Modal, Notice } from './ui'
import './runcard.css'

/** What a switch controls, as the value that would be written (or why there is none). */
function valueFor(card: RunCard, t: CardToggle): string {
  switch (t) {
    case 'histogram':
      return card.histogram ? 'Frame-time shares in 24 bins' : 'No frame data for this run'
    case 'bottleneck':
      return card.bottleneck ? verdictText(card) : 'No verdict for this run'
    case 'lag':
      return card.lag ? `${card.lag.frametime} frame-time, ${card.lag['fps-drop']} FPS drop, ${card.lag.ping} ping` : 'No frame data for this run'
    case 'throttle':
      return card.throttleShare === null ? 'No lag events to judge' : `${Math.round(card.throttleShare * 100)}% of lag events`
    case 'resolution':
      return card.settings.resolution ?? 'Nothing typed'
    case 'preset':
      return card.settings.preset ?? 'Nothing typed'
    case 'boost':
      return card.settings.boostPreset ?? 'No boost preset for this game'
    case 'tweaks':
      return card.settings.tweaks.length > 0 ? card.settings.tweaks.join(', ') : 'None'
    case 'gpu':
      return card.hardware.gpu ?? 'Not read'
    case 'cpu':
      return card.hardware.cpu ?? 'Not read'
    case 'ram':
      return card.hardware.ramGb === null ? 'Not read' : `${card.hardware.ramGb} GB`
    case 'os':
      return card.hardware.osBuild ?? 'Not read'
    case 'note':
      return card.note ?? 'Nothing typed'
  }
}

export function RunCardShare({ session, onClose }: { session: SessionRecord; onClose: () => void }): ReactNode {
  const [user, setUser] = useState({ resolution: '', preset: '', note: '' })
  const [include, setInclude] = useState<CardInclude>(defaultInclude())
  const [prepared, setPrepared] = useState<CardPrepared | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<{ tone: 'ok' | 'warn'; title: string; text: string } | null>(null)

  useEffect(() => {
    let cancelled = false
    const timer = window.setTimeout(() => {
      invoke('runcard:prepare', session.id, user).then(
        (p) => {
          if (!cancelled) {
            setPrepared(p)
            setError(null)
          }
        },
        (err: unknown) => {
          if (!cancelled) setError(errorMessage(err))
        }
      )
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [session.id, user])

  const shown = useMemo(() => (prepared ? applyInclude(prepared.card, include) : null), [prepared, include])

  const save = async (): Promise<void> => {
    try {
      const path = await invoke('runcard:saveFile', session.id, user, include)
      if (path) setResult({ tone: 'ok', title: 'Saved', text: `The card was written to ${path}. Send that file to a friend; nothing was uploaded.` })
    } catch (err) {
      setResult({ tone: 'warn', title: 'Not saved', text: errorMessage(err) })
    }
  }
  const copy = async (): Promise<void> => {
    try {
      const code = await invoke('runcard:copyCode', session.id, user, include)
      setResult({ tone: 'ok', title: 'Code copied', text: `The code (${code.length} characters) is on your clipboard. Paste it into a message; nothing was uploaded.` })
    } catch (err) {
      setResult({ tone: 'warn', title: 'No code made', text: errorMessage(err) })
    }
  }

  return (
    <Modal
      title="Share this run"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <AsyncButton disabled={!prepared || error !== null} onRun={save}>
            Save as file
          </AsyncButton>
          <AsyncButton variant="primary" disabled={!prepared || error !== null} onRun={copy}>
            Copy as code
          </AsyncButton>
        </>
      }
    >
      <div className="runcard-share">
        <p className="muted small" style={{ margin: 0 }}>
          A Run Card is a small report of this one run. It has only the fields listed below, nothing about your files, your name, your programs or your network, and nothing is uploaded: you send the file or code yourself.
        </p>

        {error && (
          <Notice tone="danger" title="The card could not be prepared">
            {error}
          </Notice>
        )}
        {prepared && prepared.notes.length > 0 && (
          <Notice tone="warn" title="Thin card">
            <ul className="sessions-list">
              {prepared.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          </Notice>
        )}

        {shown && (
          <>
            <dl className="kv runcard-always" aria-label="Always on the card">
              <dt>Game</dt>
              <dd>{shown.game}</dd>
              <dt>Date</dt>
              <dd>{shown.date}</dd>
              <dt>Length</dt>
              <dd>{Math.round(shown.durationSec / 60)} min</dd>
              <dt>Average FPS</dt>
              <dd>{shown.avgFps === null ? 'not recorded' : shown.avgFps.toFixed(1)}</dd>
              <dt>1% / 0.1% lows</dt>
              <dd>
                {shown.low1Fps === null ? 'not recorded' : shown.low1Fps.toFixed(1)} / {shown.low01Fps === null ? 'not recorded' : shown.low01Fps.toFixed(1)}
              </dd>
            </dl>

            <div className="runcard-fields">
              <Field label="Resolution (type it)" htmlFor="rc-res">
                <input id="rc-res" className="input" maxLength={80} value={user.resolution} onChange={(e) => setUser({ ...user, resolution: e.target.value })} placeholder="1920x1080" />
              </Field>
              <Field label="In-game preset (type it)" htmlFor="rc-preset">
                <input id="rc-preset" className="input" maxLength={80} value={user.preset} onChange={(e) => setUser({ ...user, preset: e.target.value })} placeholder="Low, DLSS quality" />
              </Field>
            </div>
            <Field label="Note (shown to whoever opens the card)" htmlFor="rc-note">
              <textarea id="rc-note" className="input" rows={2} maxLength={280} value={user.note} onChange={(e) => setUser({ ...user, note: e.target.value })} />
            </Field>

            <fieldset className="runcard-toggles">
              <legend>What goes on the card (untick to leave a field out)</legend>
              {RUNCARD_TOGGLES.map((t) => (
                <CheckRow key={t} label={TOGGLE_LABEL[t]} desc={valueFor(prepared?.card ?? shown, t)} checked={include[t]} onChange={(v) => setInclude({ ...include, [t]: v })} />
              ))}
            </fieldset>

            <p className="muted small" style={{ margin: 0 }} aria-live="polite">
              Hardware that will be shared: {hardwareText(shown)}.
            </p>
          </>
        )}

        {result && (
          <Notice tone={result.tone} title={result.title}>
            {result.text}
          </Notice>
        )}
      </div>
    </Modal>
  )
}
// runcard: end
