import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, FileDown, History, Lock, RotateCcw, ShieldCheck, Undo2 } from 'lucide-react'
import {
  JOURNAL_SOURCE_LABELS,
  buildTimeline,
  clockOf,
  isUndoable,
  weekdayClock,
  type JournalEntry,
  type PutBackPreview,
  type RestoreSnapshot,
  type ThreeWay,
  type UndoBatchResult,
  type UndoOutcome
} from '../../../shared/restore'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, EmptyState, Modal, Notice, Spinner } from './ui'
import './restore-history.css'

type Tone = 'default' | 'ok' | 'warn' | 'danger' | 'accent'

/** The chip for an entry, in words. */
export function chipFor(e: JournalEntry): { label: string; tone: Tone } {
  if (e.status === 'restored') return { label: 'Restored', tone: 'ok' }
  if (e.status === 'applied') return { label: 'Still applied', tone: 'warn' }
  if (e.status === 'persistent') return { label: 'Persistent', tone: 'accent' }
  if (e.status === 'pending') return { label: 'Not confirmed', tone: 'warn' }
  return e.failedAt === 'restore' ? { label: 'Failed to restore', tone: 'danger' } : { label: 'Did not apply', tone: 'default' }
}

function age(iso: string, now: number): string {
  const days = Math.floor((now - Date.parse(iso)) / 86_400_000)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  return `${days} days ago`
}

function ThreeWayView({ s }: { s: ThreeWay }): ReactNode {
  return (
    <dl className="rh-three" aria-label="Before, now and after">
      <div>
        <dt>Before the app changed it</dt>
        <dd>{s.before}</dd>
      </div>
      <div>
        <dt>Now</dt>
        <dd className={s.stillApplied ? '' : s.alreadyBack ? 'rh-ok' : 'rh-differs'}>{s.now ?? `unknown (${s.readProblem ?? 'could not be read'})`}</dd>
      </div>
      <div>
        <dt>What the app set</dt>
        <dd>{s.after}</dd>
      </div>
    </dl>
  )
}

function EntryRow({
  entry,
  busyId,
  refusal,
  onUndo
}: {
  entry: JournalEntry
  busyId: string | null
  refusal: UndoOutcome | undefined
  onUndo: (id: string, force: boolean) => Promise<void>
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<ThreeWay | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const chip = chipFor(entry)
  const undoable = isUndoable(entry)

  useEffect(() => {
    if (!open || !undoable) return
    let live = true
    invoke('restore:inspect', entry.id).then(
      (s) => live && setState(s),
      (e: unknown) => live && setProblem(errorMessage(e))
    )
    return () => {
      live = false
    }
  }, [open, undoable, entry.id, entry.status])

  const shown = refusal?.state ?? state
  return (
    <li className="rh-entry">
      <div className="rh-entry-head">
        <button type="button" className="rh-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}
          <span className="rh-time mono">{clockOf(entry.at)}</span>
          <span className="rh-what">{entry.what}</span>
        </button>
        <span className="rh-source small muted">{JOURNAL_SOURCE_LABELS[entry.source]}</span>
        <Badge tone={chip.tone}>{chip.label}</Badge>
        {undoable && entry.reversible !== 'no' && (
          <Button size="small" icon={Undo2} busy={busyId === entry.id} disabled={busyId !== null} onClick={() => void onUndo(entry.id, false)} aria-label={`Undo: ${entry.what}`}>
            Undo this change
          </Button>
        )}
      </div>
      <div className="rh-values small">
        <span className="muted">{entry.target}:</span> <span className="mono">{entry.before}</span> <span aria-hidden="true">{'→'}</span>
        <span className="sr-only"> changed to </span> <span className="mono">{entry.after}</span>
      </div>
      {refusal && refusal.result !== 'restored' && refusal.result !== 'already-back' && (
        <Notice tone={refusal.result === 'cannot' ? 'info' : 'warn'} title={refusal.result === 'refused' ? 'Not undone: it changed since' : refusal.result === 'failed' ? 'Could not put it back' : 'Not undone'}>
          <div className="stack">
            <span>{refusal.reason}</span>
            {refusal.result === 'refused' && (
              <div className="btn-row">
                <Button size="small" variant="danger" disabled={busyId !== null} onClick={() => void onUndo(entry.id, true)}>
                  Restore anyway
                </Button>
              </div>
            )}
          </div>
        </Notice>
      )}
      {open && (
        <div className="rh-detail">
          {entry.note && <p className="small">{entry.note}</p>}
          {entry.reversible !== 'yes' && !entry.note && <p className="small muted">{entry.reversible === 'no' ? 'This cannot be undone by the app.' : 'Only part of this can be undone.'}</p>}
          {entry.status === 'restored' && entry.settledAt && <p className="small muted">Put back at {weekdayClock(entry.settledAt)}.</p>}
          {undoable && !shown && !problem && <Spinner label="Reading the current value" />}
          {problem && <p className="small">{problem}</p>}
          {shown && <ThreeWayView s={shown} />}
        </div>
      )}
    </li>
  )
}

function PutBackDialog({ preview, onClose, onApply }: { preview: PutBackPreview; onClose: () => void; onApply: () => Promise<void> }): ReactNode {
  const will = preview.items.filter((i) => i.verdict === 'will-restore')
  const back = preview.items.filter((i) => i.verdict === 'already-back')
  const changed = preview.items.filter((i) => i.verdict === 'changed-since' || i.verdict === 'unreadable')
  const cannot = preview.items.filter((i) => i.verdict === 'cannot-undo')
  return (
    <Modal
      title="Put my PC back?"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <AsyncButton variant="primary" icon={RotateCcw} disabled={will.length + back.length === 0} onRun={onApply}>
            {will.length === 0 ? 'Mark the rest as restored' : `Put ${will.length} ${will.length === 1 ? 'change' : 'changes'} back`}
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        <p className="small muted">Nothing is changed until you press the button. Each change is put back by the feature that made it.</p>
        <section aria-label="Will be put back">
          <h3 className="rh-h3">Will be put back ({will.length})</h3>
          {will.length === 0 ? (
            <p className="small muted">Nothing needs putting back.</p>
          ) : (
            <ul className="rh-plain">
              {will.map((i) => (
                <li key={i.entryId}>
                  <strong>{i.what}</strong>
                  {i.state && (
                    <span className="small muted">
                      {' '}
                      now {i.state.now} {'→'} {i.state.before}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
        {back.length > 0 && (
          <section aria-label="Already as it was">
            <h3 className="rh-h3">Already as it was ({back.length})</h3>
            <ul className="rh-plain">
              {back.map((i) => (
                <li key={i.entryId}>{i.what}</li>
              ))}
            </ul>
          </section>
        )}
        {changed.length > 0 && (
          <section aria-label="Changed since, left alone">
            <h3 className="rh-h3">Changed since, so left alone ({changed.length})</h3>
            <ul className="rh-plain">
              {changed.map((i) => (
                <li key={i.entryId}>
                  <strong>{i.what}</strong>
                  <span className="small muted"> {i.reason} Use "Undo this change" then "Restore anyway" if you want it back.</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {cannot.length > 0 && (
          <section aria-label="Cannot be undone">
            <h3 className="rh-h3">Cannot be undone by the app ({cannot.length})</h3>
            <ul className="rh-plain">
              {cannot.map((i) => (
                <li key={i.entryId}>
                  <strong>{i.what}</strong>
                  <span className="small muted"> {i.reason}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </Modal>
  )
}

export function RestoreHistory(): ReactNode {
  const { run } = useApp()
  const [snap, setSnap] = useState<RestoreSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [refusals, setRefusals] = useState<Record<string, UndoOutcome>>({})
  const [preview, setPreview] = useState<PutBackPreview | null>(null)
  const [last, setLast] = useState<UndoBatchResult | null>(null)
  const [opened, setOpened] = useState<Record<string, boolean>>({})
  const [exported, setExported] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setSnap(await invoke('restore:get'))
      setError(null)
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  const days = useMemo(() => (snap ? buildTimeline(snap.entries) : []), [snap])
  const persistent = useMemo(() => (snap ? snap.entries.filter((e) => e.status === 'persistent' || (e.persistent && e.status === 'failed' && e.failedAt === 'restore')).reverse() : []), [snap])
  const stillOn = useMemo(() => (snap ? snap.entries.filter(isUndoable).length : 0), [snap])
  const now = Date.now()

  const applyResult = (r: UndoBatchResult): void => {
    setSnap(r.snapshot)
    setLast(r)
    const next: Record<string, UndoOutcome> = {}
    for (const o of r.outcomes) if (o.result !== 'restored' && o.result !== 'already-back') next[o.entryId] = o
    setRefusals(next)
  }

  const undo = async (ids: string[], force: boolean, busy: string | null): Promise<void> => {
    setBusyId(busy ?? '*')
    // The groups being undone stay open, so the result is seen where the click was.
    const keys = days.flatMap((d) => d.groups).filter((g) => g.entries.some((e) => ids.includes(e.id))).map((g) => g.key)
    setOpened((o) => ({ ...o, ...Object.fromEntries(keys.map((k) => [k, true])) }))
    try {
      const r = await run('Undo', () => invoke('restore:undo', ids, force))
      if (r) applyResult(r)
    } finally {
      setBusyId(null)
    }
  }

  const openPutBack = async (): Promise<void> => {
    const p = await run('Check what can be put back', () => invoke('restore:previewPutBack'))
    if (p) setPreview(p)
  }

  if (error) {
    return (
      <Notice tone="danger" title="The history could not be read">
        {error}
      </Notice>
    )
  }
  if (!snap) return <Spinner label="Reading the history" />

  return (
    <div className="stack rh">
      {snap.problem && (
        <Notice tone="danger" title="journal.json cannot be used">
          <div className="stack">
            <span>{snap.problem}. Until it is moved aside the app will not change anything on this PC, because it could not write the change down first.</span>
            <div className="btn-row">
              <AsyncButton
                variant="danger"
                onRun={async () => {
                  const s = await run('Start a fresh history', () => invoke('restore:resetBroken'), 'The old file was kept next to the new one')
                  if (s) setSnap(s)
                }}
              >
                Keep a copy and start fresh
              </AsyncButton>
            </div>
          </div>
        </Notice>
      )}

      <Card title="Put my PC back" icon={ShieldCheck}>
        <div className="rh-hero">
          <p style={{ margin: 0 }}>
            {stillOn === 0
              ? 'Everything the app changed has been put back. Nothing is waiting.'
              : `${stillOn} ${stillOn === 1 ? 'change the app made is' : 'changes the app made are'} still in effect. One button puts each of them back through the feature that made it, and shows you first what it will do.`}
          </p>
          <div className="btn-row">
            <AsyncButton variant="primary" icon={RotateCcw} disabled={stillOn === 0} onRun={openPutBack}>
              Put my PC back
            </AsyncButton>
            <AsyncButton
              icon={FileDown}
              onRun={async () => {
                const r = await run('Save the history', () => invoke('restore:export'))
                if (r) setExported(`${r.path} (${r.lines} lines)`)
              }}
            >
              Save the history as text
            </AsyncButton>
          </div>
        </div>
        {exported && (
          <Notice tone="ok" title="History saved">
            {exported}. User names, paths under your profile and the computer name were masked. Nothing was uploaded.
          </Notice>
        )}
        {last && (
          <Notice tone={last.failed > 0 ? 'warn' : 'ok'} title="Last undo">
            {last.restored} put back{last.failed > 0 ? `, ${last.failed} failed` : ''}
            {last.skipped > 0 ? `, ${last.skipped} left as they are (see the notes below)` : ''}.
          </Notice>
        )}
      </Card>

      {persistent.length > 0 && (
        <Card title="Changes that stay until you undo them" icon={Lock}>
          <p className="small muted">These are meant to stay: start-up choices, DNS, fullscreen flags, and anything the app could not undo by itself.</p>
          <ul className="rh-list" aria-label="Persistent changes">
            {persistent.map((e) => (
              <li key={e.id} className="rh-persist">
                <div className="rh-persist-text">
                  <strong>{e.what}</strong>
                  <span className="small muted">
                    {JOURNAL_SOURCE_LABELS[e.source]} - set {age(e.at, now)} - {e.target}: {e.before} {'→'} {e.after}
                  </span>
                  {e.reversible === 'no' && <span className="small muted">The app cannot undo this one.</span>}
                </div>
                {e.reversible !== 'no' && (
                  <Button size="small" icon={Undo2} busy={busyId === e.id} disabled={busyId !== null} onClick={() => void undo([e.id], false, e.id)} aria-label={`Revert: ${e.what}`}>
                    Revert
                  </Button>
                )}
                {refusals[e.id] && <p className="small rh-refusal">{refusals[e.id]?.reason}</p>}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card title="Timeline" icon={History}>
        {snap.entries.length === 0 ? (
          <EmptyState icon={History} title="Nothing recorded yet">
            When a boost, a start-up choice, a refresh rate, DNS, screen colours or a microphone preset changes something, it is written here first, with what it was before.
          </EmptyState>
        ) : (
          <div className="stack">
            {days.map((day) => (
              <section key={day.dayKey} className="rh-day" aria-label={day.dayKey}>
                <div className="row between rh-day-head">
                  <h3 className="rh-h3">{new Date(`${day.dayKey}T12:00:00`).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}</h3>
                  {day.undoable.length > 0 && (
                    <Button size="small" icon={Undo2} disabled={busyId !== null} onClick={() => void undo(day.undoable, false, '*')}>
                      Undo all from this day ({day.undoable.length})
                    </Button>
                  )}
                </div>
                {day.groups.map((g) => {
                  const ids = g.entries.filter(isUndoable).map((e) => e.id)
                  const isOpen = opened[g.key] ?? ids.length > 0
                  return (
                    <div key={g.key} className="rh-group">
                      <div className="rh-group-head">
                        <button type="button" className="rh-toggle" aria-expanded={isOpen} onClick={() => setOpened({ ...opened, [g.key]: !isOpen })}>
                          {isOpen ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}
                          <strong>{g.summary}</strong>
                        </button>
                        {ids.length > 0 && (
                          <Button size="small" disabled={busyId !== null} onClick={() => void undo(ids, false, '*')}>
                            {g.sessionId ? 'Undo all from this session' : 'Undo these'} ({ids.length})
                          </Button>
                        )}
                      </div>
                      {isOpen && (
                        <ul className="rh-list" aria-label={g.summary}>
                          {g.entries.map((e) => (
                            <EntryRow key={e.id} entry={e} busyId={busyId} refusal={refusals[e.id]} onUndo={(id, force) => undo([id], force, id)} />
                          ))}
                        </ul>
                      )}
                    </div>
                  )
                })}
              </section>
            ))}
            {snap.compacted > 0 && <p className="small muted">{snap.compacted} older entries were dropped to keep the file small.</p>}
          </div>
        )}
      </Card>

      {preview && (
        <PutBackDialog
          preview={preview}
          onClose={() => setPreview(null)}
          onApply={async () => {
            const r = await run('Put my PC back', () => invoke('restore:putBack'))
            setPreview(null)
            if (r) applyResult(r)
          }}
        />
      )}
    </div>
  )
}
