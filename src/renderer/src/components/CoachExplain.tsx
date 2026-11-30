// coach: begin
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { COACH_ACTION_LABEL, COACH_AI_LABEL, MAX_FACT_CHARS, MAX_FACTS, MAX_TITLE_CHARS, type CoachPreview, type CoachResult, type CoachStatus, type CoachSubject } from '../../../shared/coach'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { useApp } from '../state'
import { Badge, Button, Field, Modal, Notice } from './ui'
import { DependencyCard } from './DependencyCard' // deps
import './coach.css'

/** Trim what the page gave so it always passes the schema: empty lines out, long ones clipped. */
function tidy(s: CoachSubject): CoachSubject {
  const clip = (t: string, n: number): string => (t.length <= n ? t : `${t.slice(0, n - 1)}…`)
  return {
    ...s,
    title: clip(s.title.trim() || 'Finding', MAX_TITLE_CHARS),
    facts: s.facts.map((f) => f.trim()).filter((f) => f !== '').slice(0, MAX_FACTS).map((f) => clip(f, MAX_FACT_CHARS))
  }
}

function CoachDialog({ subject, onClose }: { subject: CoachSubject; onClose: () => void }): ReactNode {
  const { go } = useApp()
  const [status, setStatus] = useState<CoachStatus | null>(null)
  const [preview, setPreview] = useState<CoachPreview | null>(null)
  const [result, setResult] = useState<CoachResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [asking, setAsking] = useState(false)
  const [pick, setPick] = useState('')
  const alive = useRef(true)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const [s, p] = await Promise.all([invoke('coach:status'), invoke('coach:preview', subject)])
      if (!alive.current) return
      setStatus(s)
      setPreview(p)
      setPick((cur) => (cur !== '' ? cur : (s.model ?? s.models[0] ?? '')))
    } catch (e) {
      if (alive.current) setError(errorMessage(e))
    }
  }, [subject])

  useEffect(() => {
    alive.current = true
    void refresh()
    return () => {
      alive.current = false
      // Closing the dialog stops a question that is still running.
      void invoke('coach:cancel').catch(() => undefined)
    }
  }, [refresh])

  const ask = async (): Promise<void> => {
    setError(null)
    setResult(null)
    setAsking(true)
    try {
      const r = await invoke('coach:explain', subject)
      if (alive.current) setResult(r)
    } catch (e) {
      if (alive.current) setError(errorMessage(e))
    } finally {
      if (alive.current) setAsking(false)
    }
  }

  const choose = async (model: string | null): Promise<void> => {
    setError(null)
    try {
      setStatus(await invoke('coach:setModel', model))
      setResult(null)
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const ready = status?.state === 'ready'
  return (
    <Modal
      title="Explain this"
      onClose={onClose}
      footer={
        <>
          {asking && (
            <Button
              onClick={() => {
                void invoke('coach:cancel')
              }}
            >
              Cancel the question
            </Button>
          )}
          <Button onClick={onClose}>Close</Button>
        </>
      }
    >
      <div className="coach">
        <p className="coach-subject">
          <strong>{subject.title}</strong>
        </p>

        {subject.ruleBased && (
          <section aria-label="What the app already found">
            <h4 className="coach-h">What the app already found</h4>
            <p className="small" style={{ margin: 0 }}>
              {subject.ruleBased.summary}
            </p>
            {subject.ruleBased.steps.length > 0 && (
              <ol className="coach-steps small">
                {subject.ruleBased.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            )}
          </section>
        )}

        <section aria-label="What the coach sees">
          <h4 className="coach-h">What the coach sees</h4>
          <p className="small muted" style={{ margin: 0 }}>
            This is exactly what is sent to your model, which runs on this PC. User names, paths and addresses are masked. Nothing leaves the PC.
          </p>
          {preview ? (
            <>
              <pre className="coach-sees mono small" data-testid="coach-sees">
                {preview.sees}
              </pre>
              <details>
                <summary className="small">The instructions sent with it ({preview.chars} characters in all)</summary>
                <pre className="coach-sees mono small">{preview.instructions}</pre>
              </details>
              {preview.truncated && <p className="small muted">Some lines were left out to keep the question short.</p>}
            </>
          ) : (
            <p className="small muted">Preparing…</p>
          )}
        </section>

        {status && status.state === 'no-ollama' && (
          <Notice tone="info">Ollama is not running on this PC, so there is no AI explanation; the plain explanation above is what the app found.</Notice>
        )}
        {status && status.state === 'no-ollama' && <DependencyCard id="ollama" /> /* deps */}
        {status && status.state !== 'no-ollama' && (
          <section aria-label="Coach status" className="coach-model">
            <p className="small" style={{ margin: 0 }}>
              {status.message}
            </p>
            {status.models.length > 0 && (
              <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <Field label="Local model" htmlFor="coach-model">
                  <select id="coach-model" value={pick} onChange={(e) => setPick(e.target.value)}>
                    {status.models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </Field>
                <Button size="small" disabled={pick === '' || pick === status.model} onClick={() => void choose(pick)}>
                  Use this model
                </Button>
                {status.model !== null && (
                  <Button size="small" variant="ghost" onClick={() => void choose(null)}>
                    Turn the coach off
                  </Button>
                )}
              </div>
            )}
          </section>
        )}

        {error && (
          <Notice tone="danger" title="The coach could not answer">
            {error}
          </Notice>
        )}

        <div className="row" style={{ gap: 8 }}>
          <Button variant="primary" busy={asking} disabled={!ready || preview === null} onClick={() => void ask()}>
            Ask the coach
          </Button>
          {!ready && status && status.state !== 'no-ollama' && <span className="small muted">Choose a model first.</span>}
        </div>

        {result?.kind === 'cancelled' && <p className="small muted">Stopped. Nothing was changed.</p>}
        {result?.kind === 'answer' && (
          <section aria-label="The coach's answer" className="coach-answer" aria-live="polite">
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <Badge tone="warn">{COACH_AI_LABEL}</Badge>
              <span className="small muted">
                {result.model}
                {result.cached ? ', shown again from this session' : ''}
              </span>
            </div>
            <p style={{ margin: '8px 0' }}>{result.explanation}</p>
            {result.steps.length > 0 && (
              <>
                <h4 className="coach-h">Things to try, most useful first</h4>
                <ol className="coach-steps">
                  {result.steps.map((s, i) => (
                    <li key={`${i}-${s.text}`}>
                      <span>{s.text}</span>
                      {s.action !== null && (
                        <>
                          {' '}
                          <Button
                            size="small"
                            onClick={() => {
                              const a = s.action
                              if (a === null) return
                              onClose()
                              go(a)
                            }}
                          >
                            {COACH_ACTION_LABEL[s.action]}
                          </Button>
                        </>
                      )}
                    </li>
                  ))}
                </ol>
                <p className="faint small" style={{ margin: 0 }}>
                  The buttons only open the page; each page asks you before it changes anything. The coach itself never changes anything.
                </p>
              </>
            )}
            <details className="coach-evidence">
              <summary className="small">What this answer is based on ({result.evidence.length} lines)</summary>
              <ul className="small">
                {result.evidence.map((e, i) => (
                  <li key={`${i}-${e}`}>{e}</li>
                ))}
              </ul>
            </details>
          </section>
        )}
      </div>
    </Modal>
  )
}

/** "Explain this" for one finding: opens the coach dialog. Nothing is asked until the person clicks "Ask the coach". */
export function CoachExplain({ subject, label = 'Explain this' }: { subject: CoachSubject; label?: string }): ReactNode {
  // The subject is fixed when the dialog opens, so a page that re-renders does not restart the dialog.
  const [opened, setOpened] = useState<CoachSubject | null>(null)
  return (
    <>
      <Button size="small" variant="ghost" onClick={() => setOpened(tidy(subject))} aria-haspopup="dialog">
        {label}
      </Button>
      {opened && <CoachDialog subject={opened} onClose={() => setOpened(null)} />}
    </>
  )
}
// coach: end
