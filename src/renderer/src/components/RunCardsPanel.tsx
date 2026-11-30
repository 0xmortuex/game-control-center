// runcard: begin
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { compareCards, gameShown, hardwareText, HIST_EDGES_MS, oneDecimal, type CardPrepared, type StoredCard } from '../../../shared/runcard'
import { useI18n } from '../i18n'
import type { SessionRecord } from '../../../shared/sessions'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { AsyncButton, Badge, Button, Card, EmptyState, Field, Modal, Notice } from './ui'
import './runcard.css'

function Histogram({ mine, theirs }: { mine: number[]; theirs: number[] }): ReactNode {
  const { t } = useI18n()
  const W = 480
  const H = 150
  const pad = 22
  const n = mine.length
  const bw = W / n
  const max = Math.max(1, ...mine, ...theirs)
  const y = (v: number): number => H - pad - (v / max) * (H - pad - 8)
  const label = (i: number): string => (i === 0 ? `<${HIST_EDGES_MS[0]}` : i === n - 1 ? `${HIST_EDGES_MS[n - 2]}+` : String(HIST_EDGES_MS[i - 1]))
  return (
    <svg className="runcard-hist" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('runcard.cmp.histAria')}>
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
  const i18n = useI18n()
  const { t, locale } = i18n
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

  const cmp = useMemo(() => (mine ? compareCards(i18n, mine.card, theirs.envelope.card) : null), [i18n, mine, theirs])

  return (
    <Modal title={t('runcard.cmp.title')} onClose={onClose} footer={<Button onClick={onClose}>{t('runcard.close')}</Button>}>
      <div className="runcard-share">
        <dl className="kv" aria-label={t('runcard.cmp.otherAria')}>
          <dt>{t('runcard.cmp.theirCard')}</dt>
          <dd>{t('runcard.cmp.theirCardValue', { game: gameShown(t, theirs.envelope.card.game), date: theirs.envelope.card.date, min: t('runcard.min', { n: Math.round(theirs.envelope.card.durationSec / 60) }) })}</dd>
          <dt>{t('runcard.cmp.theirHardware')}</dt>
          <dd>{hardwareText(t, theirs.envelope.card)}</dd>
          <dt>{t('runcard.cmp.madeWith')}</dt>
          <dd>{t('runcard.cmp.madeWithValue', { version: theirs.envelope.appVersion, date: new Date(theirs.envelope.createdAt).toLocaleDateString(locale) })}</dd>
        </dl>
        {options.length === 0 ? (
          <Notice tone="warn" title={t('runcard.cmp.noRuns')}>
            {t('runcard.cmp.noRunsBody')}
          </Notice>
        ) : (
          <>
            {sameGame.length === 0 && (
              <Notice tone="warn" title={t('runcard.cmp.noSameGame')}>
                {t('runcard.cmp.noSameGameBody', { game: gameShown(t, theirs.envelope.card.game) })}
              </Notice>
            )}
            <Field label={t('runcard.cmp.yourRun')} htmlFor="rc-cmp-session">
              <select id="rc-cmp-session" className="input" value={sessionId} onChange={(e) => setSessionId(e.target.value)}>
                {options.map((s) => (
                  <option key={s.id} value={s.id}>
                    {t('runcard.cmp.runOption', { game: s.gameName, when: new Date(s.startedAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }), min: t('runcard.min', { n: Math.round(s.durationMs / 60000) }) })}
                  </option>
                ))}
              </select>
            </Field>
            <div className="runcard-fields">
              <Field label={t('runcard.cmp.yourRes')} htmlFor="rc-cmp-res">
                <input id="rc-cmp-res" className="input" maxLength={80} value={typed.resolution} onChange={(e) => setTyped({ ...typed, resolution: e.target.value })} />
              </Field>
              <Field label={t('runcard.cmp.yourPreset')} htmlFor="rc-cmp-preset">
                <input id="rc-cmp-preset" className="input" maxLength={80} value={typed.preset} onChange={(e) => setTyped({ ...typed, preset: e.target.value })} />
              </Field>
            </div>
          </>
        )}
        {error && (
          <Notice tone="danger" title={t('runcard.cmp.readError')}>
            {error}
          </Notice>
        )}
        {cmp && (
          <>
            <Notice tone={cmp.fair ? 'info' : 'warn'} title={cmp.fair ? t('runcard.cmp.fair') : t('runcard.cmp.unfair')}>
              <ul className="sessions-list">
                {cmp.cautions.map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
            </Notice>
            <table className="table runcard-table">
              <thead>
                <tr>
                  <th scope="col">{t('runcard.cmp.colWhat')}</th>
                  <th scope="col">{t('runcard.cmp.colYours')}</th>
                  <th scope="col">{t('runcard.cmp.colOther')}</th>
                  <th scope="col">{t('runcard.cmp.colDiff')}</th>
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
                <h3 className="runcard-h">{t('runcard.cmp.frameTimes')}</h3>
                <Histogram mine={cmp.histogram.mine} theirs={cmp.histogram.theirs} />
                <p className="faint small" style={{ margin: 0 }}>
                  {t('runcard.cmp.histNote')}
                </p>
              </div>
            )}
            {cmp.settingDifferences.length > 0 && (
              <div>
                <h3 className="runcard-h">{t('runcard.cmp.settingsDiff')}</h3>
                <ul className="sessions-list">
                  {cmp.settingDifferences.map((d, i) => (
                    <li key={i}>{d}</li>
                  ))}
                </ul>
              </div>
            )}
            {theirs.envelope.card.note && (
              <p className="small" style={{ margin: 0 }}>
                <strong>{t('runcard.cmp.theirNote')}</strong> {theirs.envelope.card.note}
              </p>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}

export function RunCardsPanel({ sessions }: { sessions: readonly SessionRecord[] }): ReactNode {
  const i18n = useI18n()
  const { t } = i18n
  const [cards, setCards] = useState<StoredCard[] | null>(null)
  const [text, setText] = useState('')
  const [message, setMessage] = useState<{ tone: 'ok' | 'warn' | 'danger'; title: string; text: string } | null>(null)
  const [comparing, setComparing] = useState<StoredCard | null>(null)
  const [deleting, setDeleting] = useState<StoredCard | null>(null)

  useEffect(() => {
    invoke('runcard:list').then(setCards, (err: unknown) => setMessage({ tone: 'danger', title: t('runcard.list.loadError'), text: errorMessage(err) }))
  }, [t])

  const afterImport = (r: { card: StoredCard; duplicate: boolean }): Promise<void> =>
    invoke('runcard:list').then((list) => {
      setCards(list)
      setComparing(r.card)
      setMessage(r.duplicate ? { tone: 'ok', title: t('runcard.list.already'), text: t('runcard.list.alreadyText') } : { tone: 'ok', title: t('runcard.list.imported'), text: t('runcard.list.importedText') })
    })

  const importText = async (): Promise<void> => {
    try {
      await afterImport(await invoke('runcard:importText', text))
      setText('')
    } catch (err) {
      setMessage({ tone: 'danger', title: t('runcard.list.refused'), text: errorMessage(err) })
    }
  }
  const importFile = async (): Promise<void> => {
    try {
      const r = await invoke('runcard:importFile')
      if (r) await afterImport(r)
    } catch (err) {
      setMessage({ tone: 'danger', title: t('runcard.list.refused'), text: errorMessage(err) })
    }
  }

  const card = (
    <Card title={t('runcard.list.title')}>
      <p className="muted small" style={{ margin: '0 0 10px' }}>
        {t('runcard.list.intro')}
      </p>
      <Field label={t('runcard.list.paste')} htmlFor="rc-paste">
        <textarea id="rc-paste" className="input mono" rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="GCC-RC1-..." spellCheck={false} />
      </Field>
      <div className="btn-row" style={{ marginTop: 8 }}>
        <AsyncButton variant="primary" disabled={text.trim() === ''} onRun={importText}>
          {t('runcard.list.read')}
        </AsyncButton>
        <AsyncButton onRun={importFile}>{t('runcard.list.openFile')}</AsyncButton>
      </div>
      {message && (
        <div style={{ marginTop: 10 }}>
          <Notice tone={message.tone} title={message.title}>
            {message.text}
          </Notice>
        </div>
      )}

      <h3 className="runcard-h">{t('runcard.list.importedTitle')}</h3>
      {cards === null ? null : cards.length === 0 ? (
        <EmptyState title={t('runcard.list.emptyTitle')}>{t('runcard.list.emptyBody')}</EmptyState>
      ) : (
        <ul className="runcard-list">
          {cards.map((c) => {
            const k = c.envelope.card
            return (
              <li key={c.id} className="runcard-item">
                <div className="runcard-item-main">
                  <strong>{gameShown(t, k.game)}</strong> <span className="muted small">{k.date}</span> <Badge>{c.via === 'code' ? t('runcard.list.fromCode') : t('runcard.list.fromFile')}</Badge>
                  <div className="muted small">
                    {k.avgFps === null ? t('runcard.list.noFps') : t('runcard.list.fpsAvg', { n: oneDecimal(i18n, k.avgFps) })}
                    {k.low1Fps !== null && t('runcard.list.low1', { n: oneDecimal(i18n, k.low1Fps) })}
                    {k.hardware.gpu ? `, ${k.hardware.gpu}` : t('runcard.list.hwOut')}
                  </div>
                </div>
                <div className="btn-row">
                  <Button size="small" onClick={() => setComparing(c)}>
                    {t('runcard.list.compare')}
                  </Button>
                  <Button size="small" variant="danger" onClick={() => setDeleting(c)}>
                    {t('runcard.list.delete')}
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
          title={t('runcard.list.deleteTitle')}
          onClose={() => setDeleting(null)}
          footer={
            <>
              <Button onClick={() => setDeleting(null)}>{t('runcard.list.keepIt')}</Button>
              <AsyncButton
                variant="danger"
                onRun={async () => {
                  setCards(await invoke('runcard:remove', deleting.id))
                  setDeleting(null)
                }}
              >
                {t('runcard.list.delete')}
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            {t('runcard.list.deleteBody', { game: gameShown(t, deleting.envelope.card.game), date: deleting.envelope.card.date })}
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
