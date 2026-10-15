// leaderboard: begin
import { useMemo, useState, type ReactNode } from 'react'
import { buildLeaderboard, COUNTS_ONLY_NOTE, gamesSentence, NOT_ENOUGH_TEXT, rowSentence, summarySentence, type CulpritPage } from '../../../shared/culprits'
import type { SessionRecord } from '../../../shared/sessions'
import { invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Card, Notice } from './ui'
import './culprits.css'

export function CulpritLeaderboard({ sessions }: { sessions: SessionRecord[] }): ReactNode {
  const { run, go } = useApp()
  const board = useMemo(() => buildLeaderboard(sessions), [sessions])
  const [saved, setSaved] = useState<string | null>(null)
  const open = (page: CulpritPage): void => go(page)

  return (
    <Card
      title="Culprits"
      actions={
        <AsyncButton
          disabled={!board.enough}
          onRun={async () => {
            const p = await run('Export culprits', () => invoke('culprits:export'))
            if (p) setSaved(p)
          }}
        >
          Save as Markdown
        </AsyncButton>
      }
    >
      <p className="muted small" style={{ marginTop: 0 }}>
        What ranked first when the lag detective explained a lag event, added up over your recent sessions. Read-only: it counts what is already stored and changes nothing.
      </p>
      {saved && (
        <Notice tone="ok" title="Saved">
          <span className="mono">{saved}</span>
        </Notice>
      )}
      <p className="small" style={{ margin: '0 0 8px' }}>
        {summarySentence(board)}
      </p>
      {!board.enough ? (
        <p className="muted small" style={{ margin: 0 }}>
          {NOT_ENOUGH_TEXT}
        </p>
      ) : board.rows.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>
          No program or cause ranked first in any of them.
        </p>
      ) : (
        <ol className="culprit-list">
          {board.rows.map((r) => {
            const games = gamesSentence(r)
            const action = r.action
            return (
              <li key={r.key} className="culprit-row">
                <div className="culprit-head">
                  <strong>{r.isProgram ? r.label : `${r.label} (not one program)`}</strong>
                  <span className="culprit-count mono">{`${r.count} of ${board.incidents}`}</span>
                </div>
                <div className="culprit-bar" aria-hidden="true">
                  <div className="culprit-fill" style={{ width: `${Math.max(2, Math.round(r.share * 100))}%` }} />
                </div>
                <p className="small" style={{ margin: '6px 0 0' }}>
                  {rowSentence(r, board.incidents)}
                </p>
                {games && (
                  <p className="muted small" style={{ margin: '2px 0 0' }}>
                    {games}
                  </p>
                )}
                <p className="small culprit-advice">{r.suggestion}</p>
                {action && (
                  <button type="button" className="btn ghost small" onClick={() => open(action.page)}>
                    {action.label}
                  </button>
                )}
              </li>
            )
          })}
        </ol>
      )}
      {board.enough && board.unexplained > 0 && (
        <p className="faint small" style={{ margin: '10px 0 0' }}>
          {`${board.unexplained} ${board.unexplained === 1 ? 'event' : 'events'} had no program or cause that ranked first.`}
        </p>
      )}
      <p className="faint small" style={{ margin: '10px 0 0' }}>
        {COUNTS_ONLY_NOTE}
      </p>
    </Card>
  )
}
// leaderboard: end
