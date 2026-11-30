// leaderboard: begin
import { useMemo, useState, type ReactNode } from 'react'
import { buildLeaderboard, gamesSentence, notEnoughText, rowSentence, summarySentence, type CulpritPage } from '../../../shared/culprits'
import type { SessionRecord } from '../../../shared/sessions'
import { invoke } from '../api'
import { useApp } from '../state'
import { useI18n } from '../i18n'
import { AsyncButton, Card, Notice } from './ui'
import './culprits.css'

export function CulpritLeaderboard({ sessions }: { sessions: SessionRecord[] }): ReactNode {
  const { t, fmt } = useI18n()
  const { run, go } = useApp()
  const board = useMemo(() => buildLeaderboard(t, sessions), [t, sessions])
  const [saved, setSaved] = useState<string | null>(null)
  const open = (page: CulpritPage): void => go(page)

  return (
    <Card
      title={t('sessions.cul.title')}
      actions={
        <AsyncButton
          disabled={!board.enough}
          onRun={async () => {
            const p = await run(t('sessions.cul.exportRun'), () => invoke('culprits:export'))
            if (p) setSaved(p)
          }}
        >
          {t('sessions.saveMd')}
        </AsyncButton>
      }
    >
      <p className="muted small" style={{ marginTop: 0 }}>
        {t('sessions.cul.intro')}
      </p>
      {saved && (
        <Notice tone="ok" title={t('sessions.saved')}>
          <span className="mono">{saved}</span>
        </Notice>
      )}
      <p className="small" style={{ margin: '0 0 8px' }}>
        {summarySentence(t, board)}
      </p>
      {!board.enough ? (
        <p className="muted small" style={{ margin: 0 }}>
          {notEnoughText(t)}
        </p>
      ) : board.rows.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>
          {t('sessions.cul.noneRanked')}
        </p>
      ) : (
        <ol className="culprit-list">
          {board.rows.map((r) => {
            const games = gamesSentence(t, r)
            const action = r.action
            return (
              <li key={r.key} className="culprit-row">
                <div className="culprit-head">
                  <strong>{r.isProgram ? r.label : t('sessions.cul.notOneProgram', { label: r.label })}</strong>
                  <span className="culprit-count mono">{t('sessions.cul.countOf', { count: r.count, total: board.incidents })}</span>
                </div>
                <div className="culprit-bar" aria-hidden="true">
                  <div className="culprit-fill" style={{ width: `${Math.max(2, Math.round(r.share * 100))}%` }} />
                </div>
                <p className="small" style={{ margin: '6px 0 0' }}>
                  {rowSentence(t, fmt.percent, r, board.incidents)}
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
          {t('sessions.cul.unexplained', { count: board.unexplained })}
        </p>
      )}
      <p className="faint small" style={{ margin: '10px 0 0' }}>
        {t('sessions.cul.countsNote')}
      </p>
    </Card>
  )
}
// leaderboard: end
