// runcard: begin
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { compareCards, hardwareText, HIST_EDGES_MS, type CardPrepared, type StoredCard } from '../../../shared/runcard'
import type { SessionRecord } from '../../../shared/sessions'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { AsyncButton, Badge, Button, Card, EmptyState, Field, Modal, Notice } from './ui'
import './runcard.css'

function Histogram({ mine, theirs }: { mine: number[]; theirs: number[] }): ReactNode {
  const W = 480
  const H = 150
  const pad = 22
  const n = mine.length
  const bw = W / n
  const max = Math.max(1, ...mine, ...theirs)
  const y = (v: number): number => H - pad - (v / max) * (H - pad - 8)
  const label = (i: number): string => (i === 0 ? `<${HIST_EDGES_MS[0]}` : i === n - 1 ? `${HIST_EDGES_MS[n - 2]}+` : String(HIST_EDGES_MS[i - 1]))
  return (
    <svg className="runcard-hist" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Frame-time histogram: your run as filled bars, the other card as outlined bars. Left is fast frames, right is slow frames.">
      {mine.map((v, i) => (
        <rect key={`m${i}`} className="runcard-bar-mine" x={i * bw + 2} y={y(v)} width={bw - 4} height={H - pad - y(v)} />
      ))}
      {theirs.map((v, i) => (
        <rect key={`t${i}`} className="runcard-bar-theirs" x={i * bw + 2} y={y(v)} width={bw - 4} height={H - pad - y(v)} />
      ))}
      {mine.map((_v, i) =>
        i % 3 === 0 || i === n - 1 ? (
          <text key={`l${i}`} className="runcard-axis" x={i * bw + bw / 2} y={H - 6} textAnchor="middle">
            {label(i)}
          </text>
        ) : null
      )}
    </svg>
  )
}

function Compare({ theirs, sessions, onClose }: { theirs: StoredCard; sessions: readonly SessionRecord[]; onClose: () => void }): ReactNode {
  const game = theirs.envelope.card.game.toLowerCase()
  const withData = sessions.filter((s) => s.summary !== null)
  const sameGame = withData.filter((s) => s.gameName.toLowerCase() === game)
  const options = sameGame.length > 0 ? sameGame : withData
  const [sessionId, setSessionId] = useState(options[0]?.id ?? '')
  const [typed, setTyped] = useState({ resolution: '', preset: '', note: '' })
  const [mine, setMine] = useState<CardPrepared | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (sessionId === '') return
    let cancelled = false
    const timer = window.setTimeout(() => {
      invoke('runcard:prepare', sessionId, typed).then(
        (p) => {
          if (!cancelled) {
            setMine(p)
            setError(null)
          }
        },
        (err: unknown) => {
          if (!cancelled) setError(errorMessage(err))
        }
      )
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [sessionId, typed])

  const cmp = useMemo(() => (mine ? compareCards(mine.card, theirs.envelope.card) : null), [mine, theirs])

  return (
    <Modal title="Compare with one of your runs" onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      <div className="runcard-share">
        <dl className="kv" aria-label="The other card">
          <dt>Their card</dt>
          <dd>
            {theirs.envelope.card.game}, {theirs.envelope.card.date}, {Math.round(theirs.envelope.card.durationSec / 60)} min
          </dd>
          <dt>Their hardware</dt>
          <dd>{hardwareText(theirs.envelope.card)}</dd>
          <dt>Made with</dt>
          <dd>Game Control Center {theirs.envelope.appVersion}, {new Date(theirs.envelope.createdAt).toLocaleDateString()}</dd>
        </dl>
        {options.length === 0 ? (
          <Notice tone="warn" title="You have no run with frame data to compare">
            Play a game with the overlay or FPS capture set up, then come back.
          </Notice>
        ) : (
          <>
            {sameGame.length === 0 && (
              <Notice tone="warn" title="No run of the same game">
                You have no recorded run of {theirs.envelope.card.game}. You can still pick another run, but the numbers will not say much about each other.
              </Notice>
            )}
            <Field label="Your run" htmlFor="rc-cmp-session">
              <select id="rc-cmp-session" className="input" value={sessionId} onChange={(e) => setSessionId(e.target.value)}>
                {options.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.gameName}, {new Date(s.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}, {Math.round(s.durationMs / 60000)} min
                  </option>
                ))}
              </select>
            </Field>
            <div className="runcard-fields">
              <Field label="Your resolution (optional, to compare settings)" htmlFor="rc-cmp-res">
                <input id="rc-cmp-res" className="input" maxLength={80} value={typed.resolution} onChange={(e) => setTyped({ ...typed, resolution: e.target.value })} />
              </Field>
              <Field label="Your in-game preset (optional)" htmlFor="rc-cmp-preset">
                <input id="rc-cmp-preset" className="input" maxLength={80} value={typed.preset} onChange={(e) => setTyped({ ...typed, preset: e.target.value })} />
              </Field>
            </div>
          </>
        )}
        {error && (
          <Notice tone="danger" title="Could not read your run">
            {error}
          </Notice>
        )}
        {cmp && (
          <>
            <Notice tone={cmp.fair ? 'info' : 'warn'} title={cmp.fair ? 'Reasonably comparable, with a caveat' : 'Not a fair comparison'}>
              <ul className="sessions-list">
                {cmp.cautions.map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
            </Notice>
            <table className="table runcard-table">
              <thead>
                <tr>
                  <th scope="col">What</th>
                  <th scope="col">Yours</th>
                  <th scope="col">The other card</th>
                  <th scope="col">Difference</th>
                </tr>
              </thead>
              <tbody>
                {cmp.rows.map((r) => (
                  <tr key={r.label}>
                    <th scope="row">{r.label}</th>
                    <td>{r.mine}</td>
                    <td>{r.theirs}</td>
                    <td className="muted">{r.note ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {cmp.histogram && (
              <div>
                <h3 className="runcard-h">Frame times</h3>
                <Histogram mine={cmp.histogram.mine} theirs={cmp.histogram.theirs} />
                <p className="faint small" style={{ margin: 0 }}>
                  Filled bars are your run, outlined bars are the other card. Milliseconds per frame run from fast (left) to slow (right); a tall bar further left means a smoother run.
                </p>
              </div>
            )}
            {cmp.settingDifferences.length > 0 && (
              <div>
                <h3 className="runcard-h">What differs in settings</h3>
                <ul className="sessions-list">
                  {cmp.settingDifferences.map((d, i) => (
                    <li key={i}>{d}</li>
                  ))}
                </ul>
              </div>
            )}
            {theirs.envelope.card.note && (
              <p className="small" style={{ margin: 0 }}>
                <strong>Their note:</strong> {theirs.envelope.card.note}
              </p>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}

export function RunCardsPanel({ sessions }: { sessions: readonly SessionRecord[] }): ReactNode {
  const [cards, setCards] = useState<StoredCard[] | null>(null)
  const [text, setText] = useState('')
  const [message, setMessage] = useState<{ tone: 'ok' | 'warn' | 'danger'; title: string; text: string } | null>(null)
  const [comparing, setComparing] = useState<StoredCard | null>(null)
  const [deleting, setDeleting] = useState<StoredCard | null>(null)

  useEffect(() => {
    invoke('runcard:list').then(setCards, (err: unknown) => setMessage({ tone: 'danger', title: 'Could not load imported cards', text: errorMessage(err) }))
  }, [])

  const afterImport = (r: { card: StoredCard; duplicate: boolean }): Promise<void> =>
    invoke('runcard:list').then((list) => {
      setCards(list)
      setComparing(r.card)
      setMessage(r.duplicate ? { tone: 'ok', title: 'Already imported', text: 'You already have this exact card.' } : { tone: 'ok', title: 'Card imported', text: 'It is kept on this PC only and does not change any of your settings.' })
    })

  const importText = async (): Promise<void> => {
    try {
      await afterImport(await invoke('runcard:importText', text))
      setText('')
    } catch (err) {
      setMessage({ tone: 'danger', title: 'This card was not accepted', text: errorMessage(err) })
    }
  }
  const importFile = async (): Promise<void> => {
    try {
      const r = await invoke('runcard:importFile')
      if (r) await afterImport(r)
    } catch (err) {
      setMessage({ tone: 'danger', title: 'This card was not accepted', text: errorMessage(err) })
    }
  }

  const card = (
    <Card title="Friend exchange: Run Cards">
      <p className="muted small" style={{ margin: '0 0 10px' }}>
        Paste a Run Card code (it starts with GCC-RC1-) or open a card file a friend sent, and compare it with one of your own runs. No account and no upload: cards only travel as the file or text you copy yourself.
      </p>
      <Field label="Paste a code or the text of a card file" htmlFor="rc-paste">
        <textarea id="rc-paste" className="input mono" rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="GCC-RC1-..." spellCheck={false} />
      </Field>
      <div className="btn-row" style={{ marginTop: 8 }}>
        <AsyncButton variant="primary" disabled={text.trim() === ''} onRun={importText}>
          Read this card
        </AsyncButton>
        <AsyncButton onRun={importFile}>Open a card file</AsyncButton>
      </div>
      {message && (
        <div style={{ marginTop: 10 }}>
          <Notice tone={message.tone} title={message.title}>
            {message.text}
          </Notice>
        </div>
      )}

      <h3 className="runcard-h">Imported cards</h3>
      {cards === null ? null : cards.length === 0 ? (
        <EmptyState title="No imported cards.">A card you read above is kept here (up to 50) until you delete it.</EmptyState>
      ) : (
        <ul className="runcard-list">
          {cards.map((c) => {
            const k = c.envelope.card
            return (
              <li key={c.id} className="runcard-item">
                <div className="runcard-item-main">
                  <strong>{k.game}</strong> <span className="muted small">{k.date}</span> <Badge>{c.via === 'code' ? 'from a code' : 'from a file'}</Badge>
                  <div className="muted small">
                    {k.avgFps === null ? 'no FPS recorded' : `${k.avgFps.toFixed(1)} FPS average`}
                    {k.low1Fps !== null && `, 1% low ${k.low1Fps.toFixed(1)}`}
                    {k.hardware.gpu ? `, ${k.hardware.gpu}` : ', hardware left out'}
                  </div>
                </div>
                <div className="btn-row">
                  <Button size="small" onClick={() => setComparing(c)}>
                    Compare
                  </Button>
                  <Button size="small" variant="danger" onClick={() => setDeleting(c)}>
                    Delete
                  </Button>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )

  // The dialogs sit outside the card: a card is its own layer, and a dialog inside it would be covered by later cards.
  const dialogs = (
    <>
      {comparing && <Compare theirs={comparing} sessions={sessions} onClose={() => setComparing(null)} />}
      {deleting && (
        <Modal
          title="Delete this card?"
          onClose={() => setDeleting(null)}
          footer={
            <>
              <Button onClick={() => setDeleting(null)}>Keep it</Button>
              <AsyncButton
                variant="danger"
                onRun={async () => {
                  setCards(await invoke('runcard:remove', deleting.id))
                  setDeleting(null)
                }}
              >
                Delete
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            This removes the card of {deleting.envelope.card.game} ({deleting.envelope.card.date}) from this PC. Your own runs and settings are not touched.
          </p>
        </Modal>
      )}
    </>
  )

  return (
    <>
      {card}
      {dialogs}
    </>
  )
}
// runcard: end
