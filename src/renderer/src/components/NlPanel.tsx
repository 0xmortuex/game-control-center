/**
 * The sentence helper inside Quick find: shows what a typed sentence would do (a checklist with each
 * step's effect, risk and how it is undone), runs only what is ticked, and offers "undo that".
 * It never runs anything by itself: every change waits for the Run or Undo button.
 */
// nlcontrol: begin
import { useState, type ReactNode } from 'react'
import type { NlResult, NlRunResult, NlUndoResult, PlanPreview } from '../../../shared/nlcontrol'
import { invoke } from '../api'

export type NlView =
  | { kind: 'result'; result: NlResult }
  | { kind: 'ran'; run: NlRunResult }
  | { kind: 'undone'; undo: NlUndoResult }
  | { kind: 'error'; message: string }

const RESULT_LABEL: Record<string, string> = { done: 'Done', refused: 'Refused', failed: 'Failed', skipped: 'Skipped', 'not-run': 'Not run' }

function PlanList({ preview, onView }: { preview: PlanPreview; onView: (v: NlView) => void }): ReactNode {
  const [on, setOn] = useState<Set<number>>(() => new Set(preview.steps.filter((s) => s.defaultOn).map((s) => s.index)))
  const [busy, setBusy] = useState(false)
  const run = async (): Promise<void> => {
    setBusy(true)
    try {
      onView({ kind: 'ran', run: await invoke('nl:run', preview.planId, [...on].sort((a, b) => a - b)) })
    } catch (err) {
      onView({ kind: 'error', message: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="nl-panel" aria-label="Plan to confirm">
      <p className="nl-head">{preview.headline}</p>
      {preview.source === 'ai' ? <p className="nl-note">Written by a model on this PC; it may be wrong.</p> : null}
      {preview.notes.map((n) => (
        <p key={n} className="nl-note">
          {n}
        </p>
      ))}
      <ul className="nl-steps">
        {preview.steps.map((s) => (
          <li key={s.index} data-gate={s.gate.state}>
            <label>
              <input
                type="checkbox"
                checked={on.has(s.index)}
                disabled={busy || s.gate.state === 'blocked' || s.unavailable !== null}
                onChange={(e) => {
                  const next = new Set(on)
                  if (e.target.checked) next.add(s.index)
                  else next.delete(s.index)
                  setOn(next)
                }}
              />
              <strong>{s.title}</strong>
              <span className="nl-risk" data-risk={s.risk}>
                {s.risk === 'low' ? 'Low risk' : 'Changes more'}
              </span>
            </label>
            <div className="nl-detail">{s.effect}</div>
            <div className="nl-detail">Undo: {s.undoText}</div>
            {s.unavailable ? <div className="nl-problem">Not available: {s.unavailable}</div> : null}
            {s.gate.state === 'warn' ? <div className="nl-problem">{s.gate.text}</div> : null}
          </li>
        ))}
      </ul>
      <div className="nl-actions">
        <button type="button" className="btn primary" disabled={busy || on.size === 0} onClick={() => void run()}>
          Run {on.size} {on.size === 1 ? 'step' : 'steps'}
        </button>
      </div>
    </div>
  )
}

export function NlPanel({ view, onView, onAsk }: { view: NlView; onView: (v: NlView) => void; onAsk: (text: string) => void }): ReactNode {
  const [busy, setBusy] = useState(false)
  if (view.kind === 'error') {
    return (
      <div className="nl-panel" role="alert">
        <p className="nl-problem">{view.message}</p>
      </div>
    )
  }
  if (view.kind === 'ran') {
    return (
      <div className="nl-panel" role="status">
        <p className="nl-head">
          {view.run.done} done{view.run.problems > 0 ? `, ${view.run.problems} with a problem` : ''}. Type "undo that" in Quick find to put it back.
        </p>
        <ul className="nl-steps">
          {view.run.outcomes.map((o) => (
            <li key={o.index} data-result={o.result}>
              <strong>{RESULT_LABEL[o.result]}</strong>: {o.title}
              <div className="nl-detail">{o.detail}</div>
            </li>
          ))}
        </ul>
      </div>
    )
  }
  if (view.kind === 'undone') {
    return (
      <div className="nl-panel" role="status">
        <p className="nl-head">
          {view.undo.restored} put back{view.undo.problems > 0 ? `, ${view.undo.problems} could not be` : ''}.
        </p>
        <ul className="nl-steps">
          {view.undo.lines.map((l, i) => (
            <li key={i} data-result={l.result}>
              <strong>{l.title}</strong>
              <div className="nl-detail">{l.detail}</div>
            </li>
          ))}
        </ul>
      </div>
    )
  }
  const r = view.result
  if (r.kind === 'plan') return <PlanList preview={r.preview} onView={onView} />
  if (r.kind === 'ask') {
    return (
      <div className="nl-panel" role="group" aria-label="A question">
        <p className="nl-head">{r.question}</p>
        <div className="nl-actions">
          {r.options.map((o) => (
            <button key={o.text} type="button" className="btn" onClick={() => onAsk(o.text)}>
              {o.label}
            </button>
          ))}
        </div>
      </div>
    )
  }
  if (r.kind === 'undo') {
    const p = r.preview
    if (!p) {
      return (
        <div className="nl-panel" role="status">
          <p className="nl-head">{r.message}</p>
        </div>
      )
    }
    return (
      <div className="nl-panel" aria-label="Undo preview">
        <p className="nl-head">Undo "{p.text}"? This is what would be put back.</p>
        <ul className="nl-steps">
          {p.items.map((it, i) => (
            <li key={i}>
              <strong>{it.title}</strong>
              <div className="nl-detail">{it.how}</div>
            </li>
          ))}
        </ul>
        <div className="nl-actions">
          <button
            type="button"
            className="btn primary"
            disabled={busy || p.possible === 0}
            onClick={() => {
              setBusy(true)
              invoke('nl:undo', p.runId)
                .then((u) => onView({ kind: 'undone', undo: u }))
                .catch((err: unknown) => onView({ kind: 'error', message: err instanceof Error ? err.message : String(err) }))
                .finally(() => setBusy(false))
            }}
          >
            Put it back
          </button>
        </div>
      </div>
    )
  }
  return (
    <div className="nl-panel" role="status">
      <p className="nl-head">{r.message}</p>
    </div>
  )
}
// nlcontrol: end
