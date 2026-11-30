// storagechat: begin
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { MessageSquare, ScanSearch } from 'lucide-react'
import type { CoachStatus } from '../../../shared/coach'
import type { Formatter, Translate } from '../../../shared/i18n'
import type { StorageAction, StorageAnswer, StoragePreview, StorageStatus } from '../../../shared/storage-chat'
import { errorMessage, invoke } from '../api'
import { Badge, Button, Card, Field, Notice } from '../components/ui'
import { DependencyCard } from '../components/DependencyCard' // deps
import { useI18n } from '../i18n'
import { bytes, count } from './tools-format'
import './storage-chat.css'

interface Entry {
  id: number
  question: string
  pending: boolean
  answer: StorageAnswer | null
  error: string | null
  stopped: boolean
}

function hours(t: Translate, fmt: Formatter, ms: number): string {
  const h = Math.floor(ms / 3600_000)
  if (h < 1) return t('space.chat.underHour')
  if (h < 48) return t('space.chat.hours', { count: h, n: count(fmt, h) })
  const d = Math.floor(h / 24)
  return t('space.chat.days', { count: d, n: count(fmt, d) })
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
  const { t, fmt, locale } = useI18n()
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
  const chatOff = !ready ? (coach?.state === 'no-ollama' ? t('space.chat.offNoOllama') : coach?.state === 'off' ? t('space.chat.offNone') : coach?.state === 'model-missing' ? t('space.chat.offMissing') : t('space.chat.offChecking')) : null

  return (
    <Card title={t('space.chat.title')} icon={MessageSquare}>
      <div className="stack storage-chat">
        <p className="small muted" style={{ margin: 0 }}>
          {t('space.chat.intro')}
        </p>
        {error && <Notice tone="danger">{error}</Notice>}
        {noScan && (
          <Notice tone="info" title={t('space.chat.noScanTitle')}>
            <div className="stack">
              <span>
                {t('space.chat.noScanBody')}
                {status?.lastRecorded
                  ? ` ${t('space.chat.lastRecorded', { label: status.lastRecorded.rootLabel, size: bytes(fmt, status.lastRecorded.totalBytes), when: new Date(status.lastRecorded.at).toLocaleString(locale) })}`
                  : ''}
              </span>
              <div>
                <Button variant="primary" icon={ScanSearch} busy={scanning} onClick={onScan}>
                  {t('space.chat.scanNow')}
                </Button>
              </div>
            </div>
          </Notice>
        )}
        {scan?.state === 'old' && scan.ageMs !== null && (
          <Notice tone="warn" title={t('space.chat.oldTitle')}>
            <div className="stack">
              <span>{t('space.chat.oldBody', { age: hours(t, fmt, scan.ageMs) })}</span>
              <div>
                <Button icon={ScanSearch} busy={scanning} onClick={onScan}>
                  {t('tools.clean.scanAgain')}
                </Button>
              </div>
            </div>
          </Notice>
        )}
        {status?.historyError && <Notice tone="warn">{t('space.chat.historyError', { error: status.historyError })}</Notice>}

        {facts && (
          <section aria-label={t('space.chat.breakdownAria')}>
            <h4 className="storage-chat-h">
              {facts.drive
                ? t('space.chat.foundDrive', { size: bytes(fmt, facts.totalBytes), files: count(fmt, facts.scannedFiles), free: bytes(fmt, facts.drive.freeBytes), total: bytes(fmt, facts.drive.totalBytes) })
                : t('space.chat.found', { size: bytes(fmt, facts.totalBytes), files: count(fmt, facts.scannedFiles) })}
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
                  <span className="small num">{bytes(fmt, c.bytes)}</span>
                </li>
              ))}
            </ul>
            <p className="small muted" style={{ margin: '4px 0 0' }}>
              {t('space.chat.overlapNote')}
            </p>
          </section>
        )}

        <section aria-label={t('space.chat.oneClickAria')}>
          <h4 className="storage-chat-h">{t('space.chat.oneClickTitle')}</h4>
          <div className="btn-row" style={{ flexWrap: 'wrap' }}>
            {(status?.questions ?? []).map((q) => (
              <Button key={q.id} size="small" disabled={noScan || busy || scanning} onClick={() => void ruleAsk(q.id, q.label)}>
                {q.label}
              </Button>
            ))}
          </div>
        </section>

        <section aria-label={t('space.chat.ownWords')}>
          <h4 className="storage-chat-h">{t('space.chat.ownWords')}</h4>
          {coach && coach.state !== 'no-ollama' && coach.models.length > 0 && (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 8 }}>
              <Field label={t('space.chat.localModel')} htmlFor="storage-model">
                <select id="storage-model" value={pick} onChange={(e) => setPick(e.target.value)}>
                  {coach.models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </Field>
              <Button size="small" disabled={pick === '' || pick === coach.model} onClick={() => void choose(pick)}>
                {t('space.chat.useModel')}
              </Button>
              {coach.model !== null && (
                <Button size="small" variant="ghost" onClick={() => void choose(null)}>
                  {t('space.chat.modelOff')}
                </Button>
              )}
            </div>
          )}
          <details onToggle={(e) => (e.currentTarget.open ? void loadPreview() : undefined)} open={ready && !seen}>
            <summary className="small">{t('space.chat.sentSummary')}</summary>
            {preview ? (
              <>
                <pre className="storage-chat-sees mono small">{preview.instructions}</pre>
                <p className="small muted" style={{ margin: '4px 0' }}>
                  {t('space.chat.sample')}
                </p>
                <pre className="storage-chat-sees mono small">{preview.sample}</pre>
              </>
            ) : (
              <p className="small muted">{t('space.chat.loading')}</p>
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
              <span>{t('space.chat.seen')}</span>
            </label>
          )}
          <div className="row" style={{ gap: 8 }}>
            <input
              className="input"
              style={{ flex: 1 }}
              aria-label={t('space.chat.askAria')}
              placeholder={chatOff ? t('space.chat.placeholderOff') : t('space.chat.placeholder')}
              value={text}
              disabled={!ready || noScan || !seen}
              maxLength={300}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void ask()
              }}
            />
            <Button variant="primary" busy={busy && entries.some((e) => e.pending && e.answer === null)} disabled={!ready || noScan || !seen || text.trim() === '' || busy} onClick={() => void ask()}>
              {t('space.chat.ask')}
            </Button>
            {busy && (
              <Button onClick={() => void invoke('storage:cancel')}>{t('tools.cancel')}</Button>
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
          <section aria-label={t('space.chat.conversationAria')} className="storage-chat-log" aria-live="polite">
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <h4 className="storage-chat-h">{t('space.chat.session')}</h4>
              <Button size="small" variant="ghost" onClick={() => void clear()}>
                {t('space.chat.clear')}
              </Button>
            </div>
            {entries.map((e) => (
              <div key={e.id} className="storage-chat-entry">
                <div className="storage-chat-q">{e.question}</div>
                {e.pending && <p className="small muted">{t('space.chat.working')}</p>}
                {e.stopped && <p className="small muted">{t('space.chat.stopped')}</p>}
                {e.error && <Notice tone="danger">{e.error}</Notice>}
                {e.answer && (
                  <div className="storage-chat-a">
                    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                      <Badge tone={e.answer.ai ? 'warn' : 'accent'}>{e.answer.ai ? t('space.chat.badgeAi') : t('space.chat.badgeRule')}</Badge>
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
                      <strong>{t('space.chat.basedOn')}</strong>
                      <ul className="storage-chat-based">
                        {e.answer.basedOn.length === 0 && <li className="muted">{t('space.chat.noQuery')}</li>}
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
                        {t('space.chat.buttonsNote')}
                      </p>
                    )}
                  </div>
                )}
              </div>
            ))}
          </section>
        )}

        <details>
          <summary className="small">{t('space.chat.limitsSummary')}</summary>
          <ul className="small">
            {(status?.limits ?? []).map((l) => (
              <li key={l}>{l}</li>
            ))}
            {facts && facts.unreadableDirs > 0 && <li>{t('space.chat.unreadableLimit', { folders: t('tools.folders', { count: facts.unreadableDirs, n: count(fmt, facts.unreadableDirs) }) })}</li>}
          </ul>
        </details>
      </div>
    </Card>
  )
}
// storagechat: end
