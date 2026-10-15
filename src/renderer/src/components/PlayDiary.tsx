// diary: begin
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { bestAndWorst, buildTimeline, MAX_NOTE_CHARS, MAX_TAG_CHARS, weeklyHours, type DiaryItem, type DiarySnapshot } from '../../../shared/diary'
import type { SessionRecord } from '../../../shared/sessions'
import { formatDuration } from '../../../shared/sessions-logic'
import { invoke } from '../api'
import { useApp, useNow } from '../state'
import { AsyncButton, Badge, Card, Field, Notice, Segmented } from './ui'
import './diary.css'

const FEEL: { value: string; label: string }[] = [
  { value: '', label: 'No rating' },
  { value: '1', label: '1' },
  { value: '2', label: '2' },
  { value: '3', label: '3' },
  { value: '4', label: '4' },
  { value: '5', label: '5' }
]

function day(iso: string): string {
  return new Date(iso).toLocaleDateString([], { dateStyle: 'medium' })
}

function fps(n: number | null): string {
  return n === null ? 'no FPS data' : `${Math.round(n)} FPS`
}

function Editor({ item, onSaved }: { item: DiaryItem; onSaved: (s: DiarySnapshot) => void }): ReactNode {
  const { run } = useApp()
  const [note, setNote] = useState(item.note)
  const [tag, setTag] = useState(item.tag ?? '')
  const [mood, setMood] = useState(item.mood === null ? '' : String(item.mood))
  const dirty = note !== item.note || tag !== (item.tag ?? '') || mood !== (item.mood === null ? '' : String(item.mood))
  return (
    <div className="diary-editor">
      <Field label="Note" htmlFor={`dn-${item.sessionId}`} hint={`${note.length} of ${MAX_NOTE_CHARS}`}>
        <input id={`dn-${item.sessionId}`} className="input" value={note} maxLength={MAX_NOTE_CHARS} placeholder="What changed, how it felt" onChange={(e) => setNote(e.target.value)} />
      </Field>
      <Field label="Tag" htmlFor={`dt-${item.sessionId}`}>
        <input id={`dt-${item.sessionId}`} className="input" value={tag} maxLength={MAX_TAG_CHARS} placeholder="for example: new driver" onChange={(e) => setTag(e.target.value)} />
      </Field>
      <div className="field">
        <span className="diary-label">How it felt (1 rough, 5 great)</span>
        <Segmented value={mood} options={FEEL} label="How it felt" onChange={setMood} />
      </div>
      <div className="btn-row">
        <AsyncButton
          disabled={!dirty}
          onRun={() => run('Diary', async () => onSaved(await invoke('diary:set', { sessionId: item.sessionId, note, tag: tag.trim() === '' ? null : tag, mood: mood === '' ? null : Number(mood) })))}
        >
          Save
        </AsyncButton>
      </div>
    </div>
  )
}

export function PlayDiary({ sessions }: { sessions: SessionRecord[] }): ReactNode {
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
  const items = useMemo(() => (snap && selected !== '' ? buildTimeline(snap.entries, sessions, selected) : []), [snap, sessions, selected])
  const bw = useMemo(() => bestAndWorst(items), [items])
  const weeks = useMemo(() => weeklyHours(items, now), [items, now])
  const maxHours = Math.max(1, ...weeks.map((w) => w.hours))
  const newestFirst = [...items].reverse()

  if (error) {
    return (
      <Card title="Play diary">
        <Notice tone="danger" title="Could not load the diary">
          {error}
        </Notice>
      </Card>
    )
  }
  if (!snap) return <Card title="Play diary">Loading</Card>

  return (
    <Card
      title="Play diary"
      actions={
        <AsyncButton
          disabled={items.length === 0}
          onRun={async () => {
            const p = await run('Export diary', () => invoke('diary:export', { gameId: selected === '' ? null : selected }))
            if (p) setExported(p)
          }}
        >
          Save as Markdown
        </AsyncButton>
      }
    >
      <p className="muted small" style={{ marginTop: 0 }}>
        Your own notes per game, kept in diary.json on this PC only. Beside each session it lists what changed since the one before (driver, refresh rate, power plan, boost, what was switched on). A note outlives the history cap: a session that ages out keeps a short line while it has a note.
      </p>
      {snap.loadError && (
        <Notice tone="danger" title="The diary file could not be used">
          {snap.loadError}
          <div className="btn-row" style={{ marginTop: 10 }}>
            <AsyncButton onRun={() => run('Diary', async () => setSnap(await invoke('diary:resetBroken')), 'Started an empty diary; the old file was kept as a copy.')}>Keep a copy and start fresh</AsyncButton>
          </div>
        </Notice>
      )}
      {exported && (
        <Notice tone="ok" title="Diary saved">
          <span className="mono">{exported}</span>
        </Notice>
      )}
      {games.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>
          Nothing to write about yet. Play one of your games and its session shows up here.
        </p>
      ) : (
        <>
          <Field label="Game" htmlFor="diary-game">
            <select id="diary-game" className="input" value={selected} onChange={(e) => setGameId(e.target.value)}>
              {games.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </Field>

          <h3 className="diary-h">Hours per week</h3>
          <div className="diary-weeks" role="img" aria-label={`Hours per week, last ${weeks.length} weeks: ${weeks.map((w) => w.hours).join(', ')}`}>
            {weeks.map((w) => (
              <div key={w.weekStart} className="diary-week">
                <div className="diary-bar-wrap">
                  <div className="diary-bar" style={{ height: `${Math.round((w.hours / maxHours) * 100)}%` }} />
                </div>
                <span className="small">{w.hours}</span>
                <span className="faint small">{new Date(w.weekStart).toLocaleDateString([], { month: 'short', day: 'numeric' })}</span>
              </div>
            ))}
          </div>

          <h3 className="diary-h">Best and worst session</h3>
          {bw ? (
            <div className="diary-bw">
              <p style={{ margin: 0 }}>
                <Badge tone="ok">Best</Badge> {day(bw.best.startedAt)}, {fps(bw.best.avgFps)} on average. <Badge tone="warn">Worst</Badge> {day(bw.worst.startedAt)}, {fps(bw.worst.avgFps)} on average.
              </p>
              <p className="muted small" style={{ margin: '8px 0 4px' }}>
                What differed (worst to best):
              </p>
              <ul className="sessions-list small">
                {bw.differed.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="muted small" style={{ margin: 0 }}>
              Needs two sessions of this game with FPS numbers (the overlay shown while playing).
            </p>
          )}

          <h3 className="diary-h">Timeline</h3>
          <ul className="diary-timeline">
            {newestFirst.map((it) => (
              <li key={it.sessionId} className="diary-item">
                <div className="diary-item-head">
                  <strong>{day(it.startedAt)}</strong>
                  <span className="mono">{formatDuration(it.durationMs)}</span>
                  <span className="muted small">{fps(it.avgFps)}</span>
                  {it.mood !== null && <Badge tone="accent">{`Felt ${it.mood} of 5`}</Badge>}
                  {it.tag !== null && <Badge>{it.tag}</Badge>}
                  {!it.inHistory && <Badge>Kept note</Badge>}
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
                    {it.note === '' && it.tag === null && it.mood === null ? 'Add a note' : 'Edit note'}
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
