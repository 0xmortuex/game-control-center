// diary: begin
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { bestAndWorst, buildTimeline, MAX_NOTE_CHARS, MAX_TAG_CHARS, weeklyHours, type DiaryItem, type DiarySnapshot } from '../../../shared/diary'
import type { SessionRecord } from '../../../shared/sessions'
import { durationText } from '../../../shared/sessions-logic'
import { invoke } from '../api'
import { useApp, useNow } from '../state'
import { useI18n } from '../i18n'
import { AsyncButton, Badge, Card, Field, Notice, Segmented } from './ui'
import './diary.css'

const FEEL_VALUES = ['1', '2', '3', '4', '5'] as const

function Editor({ item, onSaved }: { item: DiaryItem; onSaved: (s: DiarySnapshot) => void }): ReactNode {
  const { t } = useI18n()
  const { run } = useApp()
  const feel = [{ value: '', label: t('sessions.diary.noRating') }, ...FEEL_VALUES.map((v) => ({ value: v, label: v }))]
  const [note, setNote] = useState(item.note)
  const [tag, setTag] = useState(item.tag ?? '')
  const [mood, setMood] = useState(item.mood === null ? '' : String(item.mood))
  const dirty = note !== item.note || tag !== (item.tag ?? '') || mood !== (item.mood === null ? '' : String(item.mood))
  return (
    <div className="diary-editor">
      <Field label={t('sessions.diary.note')} htmlFor={`dn-${item.sessionId}`} hint={t('sessions.diary.noteHint', { n: note.length, max: MAX_NOTE_CHARS })}>
        <input id={`dn-${item.sessionId}`} className="input" value={note} maxLength={MAX_NOTE_CHARS} placeholder={t('sessions.diary.notePh')} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <Field label={t('sessions.diary.tag')} htmlFor={`dt-${item.sessionId}`}>
        <input id={`dt-${item.sessionId}`} className="input" value={tag} maxLength={MAX_TAG_CHARS} placeholder={t('sessions.diary.tagPh')} onChange={(e) => setTag(e.target.value)} />
      </Field>
      <div className="field">
        <span className="diary-label">{t('sessions.diary.felt')}</span>
        <Segmented value={mood} options={feel} label={t('sessions.diary.feltLabel')} onChange={setMood} />
      </div>
      <div className="btn-row">
        <AsyncButton
          disabled={!dirty}
          onRun={() => run(t('sessions.diary.run'), async () => onSaved(await invoke('diary:set', { sessionId: item.sessionId, note, tag: tag.trim() === '' ? null : tag, mood: mood === '' ? null : Number(mood) })))}
        >
          {t('common.save')}
        </AsyncButton>
      </div>
    </div>
  )
}

export function PlayDiary({ sessions }: { sessions: SessionRecord[] }): ReactNode {
  const { t, fmt, locale } = useI18n()
  const day = (iso: string): string => new Date(iso).toLocaleDateString(locale, { dateStyle: 'medium' })
  const fps = (n: number | null): string => (n === null ? t('sessions.diary.noFps') : t('sessions.fps', { n: fmt.number(Math.round(n)) }))
  const { run } = useApp()
  const now = useNow(60000)
  const [snap, setSnap] = useState<DiarySnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [gameId, setGameId] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [exported, setExported] = useState<string | null>(null)

  // The history changed (a session ended): the diary copies its numbers in, so ask again.
  useEffect(() => {
    let alive = true
    invoke('diary:get').then(
      (s) => alive && setSnap(s),
      (e: unknown) => alive && setError(e instanceof Error ? e.message : String(e))
    )
    return () => {
      alive = false
    }
  }, [sessions])

  const games = useMemo(() => {
    const m = new Map<string, string>()
    for (const e of snap?.entries ?? []) m.set(e.gameId, e.gameName)
    for (const s of sessions) m.set(s.gameId, s.gameName)
    return [...m.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  }, [snap, sessions])
  const selected = gameId !== '' && games.some((g) => g.id === gameId) ? gameId : (games[0]?.id ?? '')
  const items = useMemo(() => (snap && selected !== '' ? buildTimeline(t, snap.entries, sessions, selected) : []), [t, snap, sessions, selected])
  const bw = useMemo(() => bestAndWorst(t, items), [t, items])
  const weeks = useMemo(() => weeklyHours(items, now), [items, now])
  const maxHours = Math.max(1, ...weeks.map((w) => w.hours))
  const newestFirst = [...items].reverse()

  if (error) {
    return (
      <Card title={t('sessions.diary.title')}>
        <Notice tone="danger" title={t('sessions.diary.loadError')}>
          {error}
        </Notice>
      </Card>
    )
  }
  if (!snap) return <Card title={t('sessions.diary.title')}>{t('common.loading')}</Card>

  return (
    <Card
      title={t('sessions.diary.title')}
      actions={
        <AsyncButton
          disabled={items.length === 0}
          onRun={async () => {
            const p = await run(t('sessions.diary.exportRun'), () => invoke('diary:export', { gameId: selected === '' ? null : selected }))
            if (p) setExported(p)
          }}
        >
          {t('sessions.saveMd')}
        </AsyncButton>
      }
    >
      <p className="muted small" style={{ marginTop: 0 }}>
        {t('sessions.diary.intro')}
      </p>
      {snap.loadError && (
        <Notice tone="danger" title={t('sessions.diary.brokenTitle')}>
          {snap.loadError}
          <div className="btn-row" style={{ marginTop: 10 }}>
            <AsyncButton onRun={() => run(t('sessions.diary.run'), async () => setSnap(await invoke('diary:resetBroken')), t('sessions.diary.freshDone'))}>{t('sessions.keepCopy')}</AsyncButton>
          </div>
        </Notice>
      )}
      {exported && (
        <Notice tone="ok" title={t('sessions.diary.savedTitle')}>
          <span className="mono">{exported}</span>
        </Notice>
      )}
      {games.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>
          {t('sessions.diary.nothing')}
        </p>
      ) : (
        <>
          <Field label={t('sessions.colGame')} htmlFor="diary-game">
            <select id="diary-game" className="input" value={selected} onChange={(e) => setGameId(e.target.value)}>
              {games.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </Field>

          <h3 className="diary-h">{t('sessions.diary.hoursTitle')}</h3>
          <div className="diary-weeks" role="img" aria-label={t('sessions.diary.hoursAria', { n: weeks.length, list: weeks.map((w) => fmt.number(w.hours)).join(', ') })}>
            {weeks.map((w) => (
              <div key={w.weekStart} className="diary-week">
                <div className="diary-bar-wrap">
                  <div className="diary-bar" style={{ height: `${Math.round((w.hours / maxHours) * 100)}%` }} />
                </div>
                <span className="small">{fmt.number(w.hours)}</span>
                <span className="faint small">{new Date(w.weekStart).toLocaleDateString(locale, { month: 'short', day: 'numeric' })}</span>
              </div>
            ))}
          </div>

          <h3 className="diary-h">{t('sessions.diary.bwTitle')}</h3>
          {bw ? (
            <div className="diary-bw">
              <p style={{ margin: 0 }}>
                <Badge tone="ok">{t('sessions.diary.best')}</Badge> {t('sessions.diary.onAverage', { day: day(bw.best.startedAt), fps: fps(bw.best.avgFps) })} <Badge tone="warn">{t('sessions.diary.worst')}</Badge>{' '}
                {t('sessions.diary.onAverage', { day: day(bw.worst.startedAt), fps: fps(bw.worst.avgFps) })}
              </p>
              <p className="muted small" style={{ margin: '8px 0 4px' }}>
                {t('sessions.diary.differed')}
              </p>
              <ul className="sessions-list small">
                {bw.differed.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="muted small" style={{ margin: 0 }}>
              {t('sessions.diary.needsTwo')}
            </p>
          )}

          <h3 className="diary-h">{t('sessions.diary.timeline')}</h3>
          <ul className="diary-timeline">
            {newestFirst.map((it) => (
              <li key={it.sessionId} className="diary-item">
                <div className="diary-item-head">
                  <strong>{day(it.startedAt)}</strong>
                  <span className="mono">{durationText(t, it.durationMs)}</span>
                  <span className="muted small">{fps(it.avgFps)}</span>
                  {it.mood !== null && <Badge tone="accent">{t('sessions.diary.feltN', { n: it.mood })}</Badge>}
                  {it.tag !== null && <Badge>{it.tag}</Badge>}
                  {!it.inHistory && <Badge>{t('sessions.diary.keptNote')}</Badge>}
                </div>
                {it.note !== '' && <p className="diary-note">{it.note}</p>}
                {it.changes.length > 0 && (
                  <ul className="diary-changes small">
                    {it.changes.map((c, i) => (
                      <li key={i}>{c}</li>
                    ))}
                  </ul>
                )}
                {editing === it.sessionId ? (
                  <Editor
                    item={it}
                    onSaved={(s) => {
                      setSnap(s)
                      setEditing(null)
                    }}
                  />
                ) : (
                  <button type="button" className="btn ghost small" onClick={() => setEditing(it.sessionId)}>
                    {it.note === '' && it.tag === null && it.mood === null ? t('sessions.diary.addNote') : t('sessions.diary.editNote')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  )
}
// diary: end
