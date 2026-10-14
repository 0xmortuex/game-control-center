import { useEffect, useState, type ReactNode } from 'react'
import { History } from 'lucide-react'
import type { BlackBoxEvents, BlackBoxSnapshot } from '../../../shared/blackbox'
import { describeEvent, kindLabel, KIND_LABELS, rangeFor, type RangeChoice } from '../../../shared/blackbox-logic'
import { errorMessage, invoke } from '../api'
import { Badge, Card, EmptyState, Field, Notice, Spinner } from './ui'

function when(iso: string): string {
  return new Date(iso).toLocaleString([], { dateStyle: 'short', timeStyle: 'medium' })
}

/**
 * The Black Box timeline: every recorded event, newest first, one vertical list. A row that points
 * into the session history or the change journal says so and takes you there (the facts stay in
 * those files; the timeline only links to them).
 */
export function BlackBoxTimeline({ refreshKey, onOpenSession, onOpenJournal }: { refreshKey: unknown; onOpenSession: (id: string) => void; onOpenJournal: () => void }): ReactNode {
  const [snap, setSnap] = useState<BlackBoxSnapshot | null>(null)
  const [data, setData] = useState<BlackBoxEvents | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [range, setRange] = useState<RangeChoice>('7')
  const [game, setGame] = useState('')
  const [kind, setKind] = useState('')

  useEffect(() => {
    let alive = true
    const { from, to } = rangeFor(range, Date.now())
    Promise.all([invoke('blackbox:get'), invoke('blackbox:events', { from, to, game: game || null, kinds: kind ? [kind] : [], limit: 300 })]).then(
      ([s, e]) => {
        if (!alive) return
        setSnap(s)
        setData(e)
        setError(null)
      },
      (err: unknown) => alive && setError(errorMessage(err))
    )
    return () => {
      alive = false
    }
  }, [range, game, kind, refreshKey])

  return (
    <Card title="Timeline" icon={History}>
      <p className="muted small" style={{ margin: '0 0 12px' }}>
        Everything this app noticed, in order: games starting and ending, changes made and put back, network checks, Windows updates. It lives in a folder on this PC and nothing is sent anywhere. Settings has the switch and the folder.
      </p>
      {error && (
        <Notice tone="danger" title="Could not read the timeline">
          {error}
        </Notice>
      )}
      {snap && !snap.settings.enabled && (
        <Notice tone="warn" title="The Black Box is switched off">
          Nothing new is recorded. What is already there stays until you clear it in Settings.
        </Notice>
      )}
      {snap?.writeProblem && (
        <Notice tone="warn" title="An event could not be written">
          {snap.writeProblem}
        </Notice>
      )}
      <div className="sessions-filters">
        <Field label="When" htmlFor="bb-range">
          <select id="bb-range" className="input" value={range} onChange={(e) => setRange(e.target.value)}>
            <option value="7">Last 7 days</option>
            <option value="30">Last 30 days</option>
            <option value="all">Everything kept</option>
            {(snap?.days ?? []).slice(0, 30).map((d) => (
              <option key={d} value={d}>
                Only {d} (UTC day)
              </option>
            ))}
          </select>
        </Field>
        <Field label="Game" htmlFor="bb-game">
          <select id="bb-game" className="input" value={game} onChange={(e) => setGame(e.target.value)}>
            <option value="">All games</option>
            {(data?.games ?? []).map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        </Field>
        <Field label="What" htmlFor="bb-kind">
          <select id="bb-kind" className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">Everything</option>
            {Object.entries(KIND_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {!data && !error && <Spinner label="Loading" />}
      {data && data.events.length === 0 && (
        <EmptyState title="Nothing recorded for this choice yet.">Start one of your games, or change a filter. New events appear here as they happen.</EmptyState>
      )}
      {data && data.events.length > 0 && (
        <>
          <p className="muted small" role="status">
            {data.events.length} event(s){data.truncated ? ', newest first (older ones are hidden: narrow the filter)' : ''}
            {data.skipped > 0 ? `; ${data.skipped} unreadable line(s) skipped` : ''}.
          </p>
          <ol className="bb-timeline" aria-label="Black Box timeline">
            {data.events.map((e) => {
              const line = describeEvent(e)
              return (
                <li key={e.id} className={`bb-item bb-${line.tone}`}>
                  <span className="bb-dot" aria-hidden="true" />
                  <div className="bb-body">
                    <div className="bb-head">
                      <span className="bb-title">{line.title}</span>
                      <Badge tone={line.tone === 'default' ? 'default' : line.tone}>{kindLabel(e.kind)}</Badge>
                    </div>
                    <div className="muted small">
                      {when(e.t)}
                      {e.src !== 'gcc' ? ` - from ${e.src}` : ''}
                      {line.detail ? ` - ${line.detail}` : ''}
                    </div>
                    {e.ref?.file === 'sessions.json' && (
                      <button type="button" className="btn ghost small" onClick={() => onOpenSession((e.ref as { id: string }).id)}>
                        Show this session
                      </button>
                    )}
                    {e.ref?.file === 'journal.json' && (
                      <button type="button" className="btn ghost small" onClick={onOpenJournal}>
                        Open the change history
                      </button>
                    )}
                  </div>
                </li>
              )
            })}
          </ol>
        </>
      )}
    </Card>
  )
}
