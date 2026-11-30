// storagechat: begin
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { MessageSquare, ScanSearch } from 'lucide-react'
import type { CoachStatus } from '../../../shared/coach'
import type { StorageAction, StorageAnswer, StoragePreview, StorageStatus } from '../../../shared/storage-chat'
import { errorMessage, invoke } from '../api'
import { Badge, Button, Card, Field, Notice } from '../components/ui'
import { DependencyCard } from '../components/DependencyCard' // deps
import { bytes, plural } from './tools-format'
import './storage-chat.css'

interface Entry {
  id: number
  question: string
  pending: boolean
  answer: StorageAnswer | null
  error: string | null
  stopped: boolean
}

function hours(ms: number): string {
  const h = Math.floor(ms / 3600_000)
  return h < 1 ? 'under an hour' : h < 48 ? plural(h, 'hour') : plural(Math.floor(h / 24), 'day')
}

/**
 * The chat panel of the Space viewer. It only reads the scan. Its buttons open the Space viewer's own
 * folder view or the Disk cleaner, whose own confirmations do any change.
 */
export function StorageChat({
  scanKey,
  scanning,
  onScan,
  onOpenFolder,
  onOpenCleaner
}: {
  scanKey: number
  scanning: boolean
  onScan: () => void
  onOpenFolder: (nodeId: number) => void
  onOpenCleaner: () => void
}): ReactNode {
  const [status, setStatus] = useState<StorageStatus | null>(null)
  const [coach, setCoach] = useState<CoachStatus | null>(null)
  const [preview, setPreview] = useState<StoragePreview | null>(null)
  const [seen, setSeen] = useState(false)
  const [pick, setPick] = useState('')
  const [text, setText] = useState('')
  const [entries, setEntries] = useState<Entry[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const nextId = useRef(1)
  const alive = useRef(true)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const [s, c] = await Promise.all([invoke('storage:status'), invoke('coach:status')])
      if (!alive.current) return
      setStatus(s)
      setCoach(c)
      setPick((cur) => (cur !== '' ? cur : (c.model ?? c.models[0] ?? '')))
    } catch (e) {
      if (alive.current) setError(errorMessage(e))
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void refresh()
    return () => {
      alive.current = false
    }
  }, [refresh, scanKey])

  const loadPreview = async (): Promise<void> => {
    if (preview) return
    try {
      setPreview(await invoke('storage:preview'))
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const act = (a: StorageAction): void => {
    if (a.kind === 'folder') onOpenFolder(a.nodeId)
    else onOpenCleaner()
  }

  const push = (question: string): number => {
    const id = nextId.current++
    setEntries((es) => [...es, { id, question, pending: true, answer: null, error: null, stopped: false }].slice(-30))
    return id
  }
  const settle = (id: number, patch: Partial<Entry>): void => setEntries((es) => es.map((e) => (e.id === id ? { ...e, pending: false, ...patch } : e)))

  const ruleAsk = async (id: StorageStatus['questions'][number]['id'], label: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    const eid = push(label)
    try {
      settle(eid, { answer: await invoke('storage:rule', id) })
    } catch (e) {
      settle(eid, { error: errorMessage(e) })
    } finally {
      setBusy(false)
    }
  }

  const ask = async (): Promise<void> => {
    const q = text.trim()
    if (q === '' || busy) return
    setBusy(true)
    setText('')
    const eid = push(q)
    try {
      const r = await invoke('storage:ask', q)
      if (r.kind === 'cancelled') settle(eid, { stopped: true })
      else settle(eid, { answer: r })
    } catch (e) {
      settle(eid, { error: errorMessage(e) })
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const choose = async (model: string | null): Promise<void> => {
    setError(null)
    try {
      setCoach(await invoke('coach:setModel', model))
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const clear = async (): Promise<void> => {
    setEntries([])
    try {
      await invoke('storage:clear')
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const scan = status?.scan
  const noScan = scan?.state === 'none'
  const ready = coach?.state === 'ready'
  const facts = status?.facts ?? null
  const cats = facts ? facts.categories.filter((c) => (c.found || c.bytes > 0) && c.bytes > 0) : []
  const maxCat = Math.max(1, ...cats.map((c) => c.bytes))
  const chatOff = !ready ? (coach?.state === 'no-ollama' ? 'Chat is off: Ollama is not running on this PC. The one-click questions above still work, with no AI.' : coach?.state === 'off' ? 'Chat is off until you choose a local model below. The one-click questions above still work, with no AI.' : coach?.state === 'model-missing' ? 'Chat is off: the chosen model is gone from Ollama. Choose another below.' : 'Chat is off: checking for a local model.') : null

  return (
    <Card title="Ask about your storage" icon={MessageSquare}>
      <div className="stack storage-chat">
        <p className="small muted" style={{ margin: 0 }}>
          Answers come from the scan below. The chat can only read it: it never deletes or moves anything, and it never scans by itself.
        </p>
        {error && <Notice tone="danger">{error}</Notice>}
        {noScan && (
          <Notice tone="info" title="Nothing is scanned yet">
            <div className="stack">
              <span>
                Scan a drive or folder to ask about it.
                {status?.lastRecorded
                  ? ` The last scan recorded was ${status.lastRecorded.rootLabel}, ${bytes(status.lastRecorded.totalBytes)}, on ${new Date(status.lastRecorded.at).toLocaleString()}.`
                  : ''}
              </span>
              <div>
                <Button variant="primary" icon={ScanSearch} busy={scanning} onClick={onScan}>
                  Scan now
                </Button>
              </div>
            </div>
          </Notice>
        )}
        {scan?.state === 'old' && scan.ageMs !== null && (
          <Notice tone="warn" title="This scan is old">
            <div className="stack">
              <span>It was made {hours(scan.ageMs)} ago, so the sizes may have moved.</span>
              <div>
                <Button icon={ScanSearch} busy={scanning} onClick={onScan}>
                  Scan again
                </Button>
              </div>
            </div>
          </Notice>
        )}
        {status?.historyError && <Notice tone="warn">The scan history file could not be used: {status.historyError} The chat still works, but "what changed" has nothing to compare with.</Notice>}

        {facts && (
          <section aria-label="Breakdown of the scan">
            <h4 className="storage-chat-h">
              What the scan found ({bytes(facts.totalBytes)} in {facts.scannedFiles.toLocaleString('en-US')} files
              {facts.drive ? `; ${bytes(facts.drive.freeBytes)} free of ${bytes(facts.drive.totalBytes)}` : ''})
            </h4>
            <ul className="storage-chat-bars">
              {cats.map((c) => (
                <li key={c.id}>
                  <span className="storage-chat-label" title={c.note ?? undefined}>
                    {c.label}
                    {c.kind === 'overlap' ? ' *' : ''}
                  </span>
                  <span className="storage-chat-bar" aria-hidden="true">
                    <span style={{ width: `${(c.bytes / maxCat) * 100}%` }} />
                  </span>
                  <span className="small num">{bytes(c.bytes)}</span>
                </li>
              ))}
            </ul>
            <p className="small muted" style={{ margin: '4px 0 0' }}>
              * overlaps the others (games and caches live inside Program Files, AppData and so on).
            </p>
          </section>
        )}

        <section aria-label="One-click questions">
          <h4 className="storage-chat-h">One-click questions (no AI)</h4>
          <div className="btn-row" style={{ flexWrap: 'wrap' }}>
            {(status?.questions ?? []).map((q) => (
              <Button key={q.id} size="small" disabled={noScan || busy || scanning} onClick={() => void ruleAsk(q.id, q.label)}>
                {q.label}
              </Button>
            ))}
          </div>
        </section>

        <section aria-label="Ask in your own words">
          <h4 className="storage-chat-h">Ask in your own words</h4>
          {coach && coach.state !== 'no-ollama' && coach.models.length > 0 && (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 8 }}>
              <Field label="Local model" htmlFor="storage-model">
                <select id="storage-model" value={pick} onChange={(e) => setPick(e.target.value)}>
                  {coach.models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </Field>
              <Button size="small" disabled={pick === '' || pick === coach.model} onClick={() => void choose(pick)}>
                Use this model
              </Button>
              {coach.model !== null && (
                <Button size="small" variant="ghost" onClick={() => void choose(null)}>
                  Turn the model off
                </Button>
              )}
            </div>
          )}
          <details onToggle={(e) => (e.currentTarget.open ? void loadPreview() : undefined)} open={ready && !seen}>
            <summary className="small">What is sent to the model (it runs on this PC; nothing leaves it)</summary>
            {preview ? (
              <>
                <pre className="storage-chat-sees mono small">{preview.instructions}</pre>
                <p className="small muted" style={{ margin: '4px 0' }}>
                  A sample of the first thing it is shown:
                </p>
                <pre className="storage-chat-sees mono small">{preview.sample}</pre>
              </>
            ) : (
              <p className="small muted">Loading...</p>
            )}
          </details>
          {ready && (
            <label className="row small" style={{ gap: 6, margin: '8px 0' }}>
              <input
                type="checkbox"
                checked={seen}
                onChange={(e) => {
                  setSeen(e.target.checked)
                  if (e.target.checked) void loadPreview()
                }}
              />
              <span>I have seen what is sent to the model.</span>
            </label>
          )}
          <div className="row" style={{ gap: 8 }}>
            <input
              className="input"
              style={{ flex: 1 }}
              aria-label="Ask a question about your storage"
              placeholder={chatOff ? 'Chat is off' : 'For example: what is taking the most space in AppData?'}
              value={text}
              disabled={!ready || noScan || !seen}
              maxLength={300}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void ask()
              }}
            />
            <Button variant="primary" busy={busy && entries.some((e) => e.pending && e.answer === null)} disabled={!ready || noScan || !seen || text.trim() === '' || busy} onClick={() => void ask()}>
              Ask
            </Button>
            {busy && (
              <Button onClick={() => void invoke('storage:cancel')}>Cancel</Button>
            )}
          </div>
          {chatOff && (
            <p className="small muted" style={{ margin: '6px 0 0' }} data-testid="storage-chat-off">
              {chatOff}
            </p>
          )}
          {coach?.state === 'no-ollama' && <DependencyCard id="ollama" /> /* deps */}
        </section>

        {entries.length > 0 && (
          <section aria-label="Conversation" className="storage-chat-log" aria-live="polite">
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <h4 className="storage-chat-h">This session</h4>
              <Button size="small" variant="ghost" onClick={() => void clear()}>
                Clear chat
              </Button>
            </div>
            {entries.map((e) => (
              <div key={e.id} className="storage-chat-entry">
                <div className="storage-chat-q">{e.question}</div>
                {e.pending && <p className="small muted">Working on it...</p>}
                {e.stopped && <p className="small muted">Stopped. Nothing was changed.</p>}
                {e.error && <Notice tone="danger">{e.error}</Notice>}
                {e.answer && (
                  <div className="storage-chat-a">
                    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                      <Badge tone={e.answer.ai ? 'warn' : 'accent'}>{e.answer.ai ? 'AI-written, may be wrong' : 'Worked out by the app, no AI'}</Badge>
                      {e.answer.model && <span className="small muted">{e.answer.model}</span>}
                    </div>
                    <p style={{ margin: '8px 0' }} data-testid="storage-answer">
                      {e.answer.text}
                    </p>
                    {e.answer.notes.map((n) => (
                      <p key={n} className="small muted" style={{ margin: '4px 0' }}>
                        {n}
                      </p>
                    ))}
                    <div className="small" data-testid="storage-based-on">
                      <strong>Based on:</strong>
                      <ul className="storage-chat-based">
                        {e.answer.basedOn.length === 0 && <li className="muted">No query result.</li>}
                        {e.answer.basedOn.map((b, i) => (
                          <li key={`${i}-${b.call}`}>
                            <code>{b.call}</code>
                            <div className="muted">{b.lines.slice(0, 6).join('; ')}</div>
                          </li>
                        ))}
                      </ul>
                    </div>
                    {e.answer.actions.length > 0 && (
                      <div className="btn-row" style={{ flexWrap: 'wrap' }}>
                        {e.answer.actions.map((a, i) => (
                          <Button key={`${i}-${a.label}`} size="small" onClick={() => act(a)}>
                            {a.label}
                          </Button>
                        ))}
                      </div>
                    )}
                    {e.answer.actions.length > 0 && (
                      <p className="faint small" style={{ margin: '4px 0 0' }}>
                        These buttons only open the folder or the Disk cleaner; each asks you before anything is changed.
                      </p>
                    )}
                  </div>
                )}
              </div>
            ))}
          </section>
        )}

        <details>
          <summary className="small">What this can and cannot see</summary>
          <ul className="small">
            {(status?.limits ?? []).map((l) => (
              <li key={l}>{l}</li>
            ))}
            {facts && facts.unreadableDirs > 0 && <li>{plural(facts.unreadableDirs, 'folder')} in this scan could not be read.</li>}
          </ul>
        </details>
      </div>
    </Card>
  )
}
// storagechat: end
