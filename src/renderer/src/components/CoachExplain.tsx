// coach: begin
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { MAX_FACT_CHARS, MAX_FACTS, MAX_TITLE_CHARS, type CoachPreview, type CoachResult, type CoachStatus, type CoachSubject } from '../../../shared/coach'
import type { Translate } from '../../../shared/i18n'
import { invoke } from '../api'
import { useT } from '../i18n'
import { errorMessage } from '../errors'
import { useApp } from '../state'
import { Badge, Button, Field, Modal, Notice } from './ui'
import { DependencyCard } from './DependencyCard' // deps
import './coach.css'

/** Trim what the page gave so it always passes the schema: empty lines out, long ones clipped. */
function tidy(s: CoachSubject, t: Translate): CoachSubject {
  const clip = (x: string, n: number): string => (x.length <= n ? x : `${x.slice(0, n - 1)}…`)
  return {
    ...s,
    title: clip(s.title.trim() || t('insights.coach.ui.finding'), MAX_TITLE_CHARS),
    facts: s.facts.map((f) => f.trim()).filter((f) => f !== '').slice(0, MAX_FACTS).map((f) => clip(f, MAX_FACT_CHARS))
  }
}

function CoachDialog({ subject, onClose }: { subject: CoachSubject; onClose: () => void }): ReactNode {
  const { go } = useApp()
  const t = useT()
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
      title={t('insights.coach.ui.explain')}
      onClose={onClose}
      footer={
        <>
          {asking && (
            <Button
              onClick={() => {
                void invoke('coach:cancel')
              }}
            >
              {t('insights.coach.ui.cancel')}
            </Button>
          )}
          <Button onClick={onClose}>{t('insights.coach.ui.close')}</Button>
        </>
      }
    >
      <div className="coach">
        <p className="coach-subject">
          <strong>{subject.title}</strong>
        </p>

        {subject.ruleBased && (
          <section aria-label={t('insights.coach.ui.found')}>
            <h4 className="coach-h">{t('insights.coach.ui.found')}</h4>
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

        <section aria-label={t('insights.coach.ui.sees')}>
          <h4 className="coach-h">{t('insights.coach.ui.sees')}</h4>
          <p className="small muted" style={{ margin: 0 }}>
            {t('insights.coach.ui.seesNote')}
          </p>
          {preview ? (
            <>
              <pre className="coach-sees mono small" data-testid="coach-sees">
                {preview.sees}
              </pre>
              <details>
                <summary className="small">{t('insights.coach.ui.instructions', { count: preview.chars })}</summary>
                <pre className="coach-sees mono small">{preview.instructions}</pre>
              </details>
              {preview.truncated && <p className="small muted">{t('insights.coach.ui.truncated')}</p>}
            </>
          ) : (
            <p className="small muted">{t('insights.coach.ui.preparing')}</p>
          )}
        </section>

        {status && status.state === 'no-ollama' && (
          <Notice tone="info">{t('insights.coach.ui.noOllama')}</Notice>
        )}
        {status && status.state === 'no-ollama' && <DependencyCard id="ollama" /> /* deps */}
        {status && status.state !== 'no-ollama' && (
          <section aria-label={t('insights.coach.ui.statusAria')} className="coach-model">
            <p className="small" style={{ margin: 0 }}>
              {status.message}
            </p>
            {status.models.length > 0 && (
              <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <Field label={t('insights.coach.ui.model')} htmlFor="coach-model">
                  <select id="coach-model" value={pick} onChange={(e) => setPick(e.target.value)}>
                    {status.models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </Field>
                <Button size="small" disabled={pick === '' || pick === status.model} onClick={() => void choose(pick)}>
                  {t('insights.coach.ui.useModel')}
                </Button>
                {status.model !== null && (
                  <Button size="small" variant="ghost" onClick={() => void choose(null)}>
                    {t('insights.coach.ui.turnOff')}
                  </Button>
                )}
              </div>
            )}
          </section>
        )}

        {error && (
          <Notice tone="danger" title={t('insights.coach.ui.error')}>
            {error}
          </Notice>
        )}

        <div className="row" style={{ gap: 8 }}>
          <Button variant="primary" busy={asking} disabled={!ready || preview === null} onClick={() => void ask()}>
            {t('insights.coach.ui.ask')}
          </Button>
          {!ready && status && status.state !== 'no-ollama' && <span className="small muted">{t('insights.coach.ui.chooseFirst')}</span>}
        </div>

        {result?.kind === 'cancelled' && <p className="small muted">{t('insights.coach.ui.stopped')}</p>}
        {result?.kind === 'answer' && (
          <section aria-label={t('insights.coach.ui.answer')} className="coach-answer" aria-live="polite">
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <Badge tone="warn">{result.label}</Badge>
              <span className="small muted">{result.cached ? t('insights.coach.ui.cached', { model: result.model }) : result.model}</span>
            </div>
            <p style={{ margin: '8px 0' }}>{result.explanation}</p>
            {result.steps.length > 0 && (
              <>
                <h4 className="coach-h">{t('insights.coach.ui.steps')}</h4>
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
                            {t(`insights.coach.action.${s.action}`)}
                          </Button>
                        </>
                      )}
                    </li>
                  ))}
                </ol>
                <p className="faint small" style={{ margin: 0 }}>
                  {t('insights.coach.ui.buttonsNote')}
                </p>
              </>
            )}
            <details className="coach-evidence">
              <summary className="small">{t('insights.coach.ui.basedOn', { count: result.evidence.length })}</summary>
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
export function CoachExplain({ subject, label }: { subject: CoachSubject; label?: string }): ReactNode {
  const t = useT()
  // The subject is fixed when the dialog opens, so a page that re-renders does not restart the dialog.
  const [opened, setOpened] = useState<CoachSubject | null>(null)
  return (
    <>
      <Button size="small" variant="ghost" onClick={() => setOpened(tidy(subject, t))} aria-haspopup="dialog">
        {label ?? t('insights.coach.ui.explain')}

      </Button>
      {opened && <CoachDialog subject={opened} onClose={() => setOpened(null)} />}
    </>
  )
}
// coach: end
