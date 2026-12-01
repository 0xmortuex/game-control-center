import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, FileDown, History, Lock, RotateCcw, ShieldCheck, Undo2 } from 'lucide-react'
import {
  buildTimeline,
  clockOf,
  isUndoable,
  weekdayClockText,
  type JournalEntry,
  type PutBackPreview,
  type RestoreSnapshot,
  type ThreeWay,
  type UndoBatchResult,
  type UndoOutcome
} from '../../../shared/restore'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { useI18n, useT } from '../i18n'
import type { Translate } from '../../../shared/i18n'
import { AsyncButton, Badge, Button, Card, EmptyState, Modal, Notice, Spinner } from './ui'
import './restore-history.css'

type Tone = 'default' | 'ok' | 'warn' | 'danger' | 'accent'

/** The chip for an entry, in words. */
export function chipFor(e: JournalEntry, t: Translate): { label: string; tone: Tone } {
  if (e.status === 'restored') return { label: t('doctor.history.chip.restored'), tone: 'ok' }
  if (e.status === 'applied') return { label: t('doctor.history.chip.applied'), tone: 'warn' }
  if (e.status === 'persistent') return { label: t('doctor.history.chip.persistent'), tone: 'accent' }
  if (e.status === 'pending') return { label: t('doctor.history.chip.pending'), tone: 'warn' }
  return e.failedAt === 'restore' ? { label: t('doctor.history.chip.failedRestore'), tone: 'danger' } : { label: t('doctor.history.chip.failedApply'), tone: 'default' }
}

function age(iso: string, now: number, t: Translate): string {
  const days = Math.floor((now - Date.parse(iso)) / 86_400_000)
  if (days <= 0) return t('doctor.history.today')
  if (days === 1) return t('doctor.history.yesterday')
  return t('doctor.history.daysAgo', { count: days })
}

function ThreeWayView({ s }: { s: ThreeWay }): ReactNode {
  const t = useT()
  return (
    <dl className="rh-three" aria-label={t('doctor.history.threeAria')}>
      <div>
        <dt>{t('doctor.history.before')}</dt>
        <dd>{s.before}</dd>
      </div>
      <div>
        <dt>{t('doctor.history.now')}</dt>
        <dd className={s.stillApplied ? '' : s.alreadyBack ? 'rh-ok' : 'rh-differs'}>{s.now ?? t('doctor.history.unknownNow', { problem: s.readProblem ?? t('doctor.history.couldNotRead') })}</dd>
      </div>
      <div>
        <dt>{t('doctor.history.after')}</dt>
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
  const t = useT()
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<ThreeWay | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const chip = chipFor(entry, t)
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
        <span className="rh-source small muted">{t(`doctor.source.${entry.source}`)}</span>
        <Badge tone={chip.tone}>{chip.label}</Badge>
        {undoable && entry.reversible !== 'no' && (
          <Button size="small" icon={Undo2} busy={busyId === entry.id} disabled={busyId !== null} onClick={() => void onUndo(entry.id, false)} aria-label={t('doctor.history.undoAria', { what: entry.what })}>
            {t('doctor.history.undoThis')}
          </Button>
        )}
      </div>
      <div className="rh-values small">
        <span className="muted">{entry.target}:</span> <span className="mono">{entry.before}</span> <span aria-hidden="true">{'→'}</span>
        <span className="sr-only"> {t('doctor.history.changedTo')} </span> <span className="mono">{entry.after}</span>
      </div>
      {refusal && refusal.result !== 'restored' && refusal.result !== 'already-back' && (
        <Notice tone={refusal.result === 'cannot' ? 'info' : 'warn'} title={refusal.result === 'refused' ? t('doctor.history.refused') : refusal.result === 'failed' ? t('doctor.history.failed') : t('doctor.history.notUndone')}>
          <div className="stack">
            <span>{refusal.reason}</span>
            {refusal.result === 'refused' && (
              <div className="btn-row">
                <Button size="small" variant="danger" disabled={busyId !== null} onClick={() => void onUndo(entry.id, true)}>
                  {t('doctor.history.restoreAnyway')}
                </Button>
              </div>
            )}
          </div>
        </Notice>
      )}
      {open && (
        <div className="rh-detail">
          {entry.note && <p className="small">{entry.note}</p>}
          {entry.reversible !== 'yes' && !entry.note && <p className="small muted">{entry.reversible === 'no' ? t('doctor.history.cannotUndo') : t('doctor.history.partly')}</p>}
          {entry.status === 'restored' && entry.settledAt && <p className="small muted">{t('doctor.history.putBackAt', { when: weekdayClockText(entry.settledAt, t) })}</p>}
          {undoable && !shown && !problem && <Spinner label={t('doctor.history.readingValue')} />}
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
  const t = useT()
  return (
    <Modal
      title={t('doctor.history.putBackTitle')}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('doctor.restore.cancel')}</Button>
          <AsyncButton variant="primary" icon={RotateCcw} disabled={will.length + back.length === 0} onRun={onApply}>
            {will.length === 0 ? t('doctor.history.markRest') : t('doctor.history.putNBack', { count: will.length })}
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        <p className="small muted">{t('doctor.history.putBackIntro')}</p>
        <section aria-label={t('doctor.history.willAria')}>
          <h3 className="rh-h3">{t('doctor.history.willHead', { n: will.length })}</h3>
          {will.length === 0 ? (
            <p className="small muted">{t('doctor.history.nothingNeeds')}</p>
          ) : (
            <ul className="rh-plain">
              {will.map((i) => (
                <li key={i.entryId}>
                  <strong>{i.what}</strong>
                  {i.state && (
                    <span className="small muted">
                      {' '}
                      {t('doctor.history.nowTo', { now: i.state.now ?? '?', before: i.state.before })}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
        {back.length > 0 && (
          <section aria-label={t('doctor.history.backAria')}>
            <h3 className="rh-h3">{t('doctor.history.backHead', { n: back.length })}</h3>
            <ul className="rh-plain">
              {back.map((i) => (
                <li key={i.entryId}>{i.what}</li>
              ))}
            </ul>
          </section>
        )}
        {changed.length > 0 && (
          <section aria-label={t('doctor.history.changedAria')}>
            <h3 className="rh-h3">{t('doctor.history.changedHead', { n: changed.length })}</h3>
            <ul className="rh-plain">
              {changed.map((i) => (
                <li key={i.entryId}>
                  <strong>{i.what}</strong>
                  <span className="small muted"> {t('doctor.history.changedHint', { reason: i.reason })}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {cannot.length > 0 && (
          <section aria-label={t('doctor.history.cannotAria')}>
            <h3 className="rh-h3">{t('doctor.history.cannotHead', { n: cannot.length })}</h3>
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
  const { t, fmt } = useI18n()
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

  const days = useMemo(() => (snap ? buildTimeline(snap.entries, t) : []), [snap, t])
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
      const r = await run(t('doctor.history.undoRun'), () => invoke('restore:undo', ids, force))
      if (r) applyResult(r)
    } finally {
      setBusyId(null)
    }
  }

  const openPutBack = async (): Promise<void> => {
    const p = await run(t('doctor.history.previewRun'), () => invoke('restore:previewPutBack'))
    if (p) setPreview(p)
  }

  if (error) {
    return (
      <Notice tone="danger" title={t('doctor.history.readFailed')}>
        {error}
      </Notice>
    )
  }
  if (!snap) return <Spinner label={t('doctor.history.reading')} />

  return (
    <div className="stack rh">
      {snap.problem && (
        <Notice tone="danger" title={t('doctor.history.brokenTitle')}>
          <div className="stack">
            <span>{t('doctor.history.brokenText', { problem: snap.problem })}</span>
            <div className="btn-row">
              <AsyncButton
                variant="danger"
                onRun={async () => {
                  const s = await run(t('doctor.history.freshRun'), () => invoke('restore:resetBroken'), t('doctor.history.freshDone'))
                  if (s) setSnap(s)
                }}
              >
                {t('dashboard.quickStrip.reset')}
              </AsyncButton>
            </div>
          </div>
        </Notice>
      )}

      <Card title={t('doctor.history.putBack')} icon={ShieldCheck}>
        <div className="rh-hero">
          <p style={{ margin: 0 }}>{stillOn === 0 ? t('doctor.history.allBack') : t('doctor.history.stillOn', { count: stillOn })}</p>
          <div className="btn-row">
            <AsyncButton variant="primary" icon={RotateCcw} disabled={stillOn === 0} onRun={openPutBack}>
              {t('doctor.history.putBack')}
            </AsyncButton>
            <AsyncButton
              icon={FileDown}
              onRun={async () => {
                const r = await run(t('doctor.history.saveRun'), () => invoke('restore:export'))
                if (r) setExported(t('doctor.history.savedText', { path: r.path, lines: fmt.number(r.lines) }))
              }}
            >
              {t('doctor.history.saveText')}
            </AsyncButton>
          </div>
        </div>
        {exported && (
          <Notice tone="ok" title={t('doctor.history.saved')}>
            {exported}
          </Notice>
        )}
        {last && (
          <Notice tone={last.failed > 0 ? 'warn' : 'ok'} title={t('doctor.history.lastUndo')}>
            {[
              t('doctor.history.lastRestored', { count: last.restored }),
              ...(last.failed > 0 ? [t('doctor.history.lastFailed', { count: last.failed })] : []),
              ...(last.skipped > 0 ? [t('doctor.history.lastSkipped', { count: last.skipped })] : [])
            ].join(', ')}
            .
          </Notice>
        )}
      </Card>

      {persistent.length > 0 && (
        <Card title={t('doctor.history.persistTitle')} icon={Lock}>
          <p className="small muted">{t('doctor.history.persistIntro')}</p>
          <ul className="rh-list" aria-label={t('doctor.history.persistAria')}>
            {persistent.map((e) => (
              <li key={e.id} className="rh-persist">
                <div className="rh-persist-text">
                  <strong>{e.what}</strong>
                  <span className="small muted">
                    {t('doctor.history.persistLine', { source: t(`doctor.source.${e.source}`), age: age(e.at, now, t), target: e.target, before: e.before, after: e.after })}
                  </span>
                  {e.reversible === 'no' && <span className="small muted">{t('doctor.history.cannotThis')}</span>}
                </div>
                {e.reversible !== 'no' && (
                  <Button size="small" icon={Undo2} busy={busyId === e.id} disabled={busyId !== null} onClick={() => void undo([e.id], false, e.id)} aria-label={t('doctor.history.revertAria', { what: e.what })}>
                    {t('doctor.history.revert')}
                  </Button>
                )}
                {refusals[e.id] && <p className="small rh-refusal">{refusals[e.id]?.reason}</p>}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card title={t('doctor.history.timeline')} icon={History}>
        {snap.entries.length === 0 ? (
          <EmptyState icon={History} title={t('doctor.history.emptyTitle')}>
            {t('doctor.history.emptyText')}
          </EmptyState>
        ) : (
          <div className="stack">
            {days.map((day) => (
              <section key={day.dayKey} className="rh-day" aria-label={day.dayKey}>
                <div className="row between rh-day-head">
                  <h3 className="rh-h3">{fmt.date(new Date(`${day.dayKey}T12:00:00`), { weekday: 'long', day: 'numeric', month: 'long' })}</h3>
                  {day.undoable.length > 0 && (
                    <Button size="small" icon={Undo2} disabled={busyId !== null} onClick={() => void undo(day.undoable, false, '*')}>
                      {t('doctor.history.undoDay', { n: day.undoable.length })}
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
                            {g.sessionId ? t('doctor.history.undoSession', { n: ids.length }) : t('doctor.history.undoThese', { n: ids.length })}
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
            {snap.compacted > 0 && <p className="small muted">{t('doctor.history.dropped', { count: snap.compacted })}</p>}
          </div>
        )}
      </Card>

      {preview && (
        <PutBackDialog
          preview={preview}
          onClose={() => setPreview(null)}
          onApply={async () => {
            const r = await run(t('doctor.history.putBack'), () => invoke('restore:putBack'))
            setPreview(null)
            if (r) applyResult(r)
          }}
        />
      )}
    </div>
  )
}
