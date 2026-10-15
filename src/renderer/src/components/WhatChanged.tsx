// regress: begin
import { useEffect, useState, type ReactNode } from 'react'
import type { ChangePointReport, MetricResult, Overall, RegressionReport } from '../../../shared/regression'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { Badge, Card, Field, Notice } from './ui'
import './whatchanged.css'

const OVERALL_TONE: Record<Overall, 'ok' | 'warn' | 'danger' | 'default'> = {
  worse: 'danger',
  better: 'ok',
  mixed: 'warn',
  'weak-signal': 'warn',
  'no-clear-change': 'default',
  'not-enough': 'default'
}

const OVERALL_TEXT: Record<Overall, string> = {
  worse: 'Looks worse after',
  better: 'Looks better after',
  mixed: 'Mixed',
  'weak-signal': 'Weak hint only',
  'no-clear-change': 'No clear change',
  'not-enough': 'Not enough sessions yet'
}

function day(iso: string): string {
  return new Date(iso).toLocaleDateString([], { dateStyle: 'medium' })
}

function value(v: number | null, m: MetricResult): string {
  if (v === null) return '-'
  return `${v.toFixed(m.digits)}${m.unit === '%' ? '%' : ` ${m.unit}`}`
}

function change(m: MetricResult): string {
  if (m.delta === null) return 'not enough sessions yet'
  const sign = m.delta > 0 ? '+' : ''
  const rel = m.deltaRel === null ? '' : ` (${sign}${(m.deltaRel * 100).toFixed(0)}%)`
  return `${sign}${m.delta.toFixed(m.digits)}${rel}`
}

function dirText(m: MetricResult): string {
  if (m.direction === 'worse') return 'worse'
  if (m.direction === 'better') return 'better'
  if (m.direction === 'same') return 'about the same'
  return ''
}

function Point({ p }: { p: ChangePointReport }): ReactNode {
  return (
    <li className="wc-point">
      <div className="wc-head">
        <strong>{day(p.at)}</strong>
        <Badge tone={OVERALL_TONE[p.overall]}>{OVERALL_TEXT[p.overall]}</Badge>
        <span className="muted small">{p.label}</span>
      </div>
      <ul className="wc-facts">
        {p.facts.map((f, i) => (
          <li key={i}>{f.text}</li>
        ))}
      </ul>
      {p.sameMoment && <p className="muted small">These happened at the same time, so they cannot be told apart.</p>}
      <p className="wc-sentence">{p.sentence}</p>
      <table className="table wc-table">
        <thead>
          <tr>
            <th scope="col">Measure</th>
            <th scope="col">Before (sessions)</th>
            <th scope="col">After (sessions)</th>
            <th scope="col">Change</th>
            <th scope="col">Read as</th>
          </tr>
        </thead>
        <tbody>
          {p.metrics.map((m) => (
            <tr key={m.id}>
              <th scope="row">{m.label}</th>
              <td>
                {value(m.beforeMedian, m)} <span className="muted">({m.beforeN})</span>
              </td>
              <td>
                {value(m.afterMedian, m)} <span className="muted">({m.afterN})</span>
              </td>
              <td>{change(m)}</td>
              <td className={m.direction === 'worse' ? 'wc-worse' : m.direction === 'better' ? 'wc-better' : ''}>
                {m.confidence === 'not-enough' ? 'Not enough sessions yet' : `${dirText(m)}, ${m.confidence === 'noise' ? 'normal ups and downs' : m.confidence === 'weak' ? 'weak hint' : m.confidence === 'likely' ? 'likely real' : 'strong evidence'}`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {(p.limit.before !== null || p.limit.after !== null) && (
        <p className="muted small">
          What mostly limited the game: before, {p.limit.before ?? 'not known'}; after, {p.limit.after ?? 'not known'}.
        </p>
      )}
      <p className="faint small">
        {p.before.sessions} sessions before{p.before.limitedByChange ? ' (back to the previous change)' : ''}, {p.after.sessions} after{p.after.limitedByChange ? ' (up to the next change)' : ''}. Medians are shown, so one odd session does not move them.
      </p>
    </li>
  )
}

export function WhatChanged({ games, initialGameId, refreshKey }: { games: { id: string; name: string }[]; initialGameId: string; refreshKey: string }): ReactNode {
  const first = games[0]?.id ?? ''
  const [gameId, setGameId] = useState(initialGameId || first)
  const [report, setReport] = useState<RegressionReport | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (initialGameId) setGameId(initialGameId)
  }, [initialGameId])

  useEffect(() => {
    if (gameId === '') return
    let cancelled = false
    invoke('regression:get', gameId).then(
      (r) => {
        if (cancelled) return
        setReport(r)
        setError(null)
      },
      (err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      }
    )
    return () => {
      cancelled = true
    }
  }, [gameId, refreshKey])

  return (
    <Card title="What changed?">
      <p className="muted small" style={{ marginTop: 0 }}>
        Did a game get worse after something changed? This compares your sessions before and after each change it noticed (graphics driver, Windows build, the game&apos;s own file, power plan, refresh rate, a boost or bypass switch, an Advanced boost tweak, an Auto-tune decision). A change that lines up in time is a lead, not proof it was the cause.
      </p>
      <Field label="Game" htmlFor="wc-game">
        <select id="wc-game" className="input" value={gameId} onChange={(e) => setGameId(e.target.value)}>
          {games.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
      </Field>
      {error && (
        <Notice tone="danger" title="Could not compare the sessions">
          {error}
        </Notice>
      )}
      {report && !error && (
        <div className="wc-body">
          <p className="faint small">
            {report.usable} usable of {report.sessionsTotal} sessions
            {report.tooShort > 0 ? `, ${report.tooShort} under 5 minutes left out` : ''}
            {report.noFrameData > 0 ? `, ${report.noFrameData} without frame data left out` : ''}
            {report.clockWarnings > 0 ? `, ${report.clockWarnings} with a clock change left out` : ''}.{' '}
            {report.withContext === 0
              ? 'The driver, Windows build, game file, power plan and refresh rate are recorded from now on, each time the game starts; until then only Black Box notes of driver and Windows updates are used.'
              : `${report.withContext} sessions recorded the PC's facts at their start.`}
          </p>
          {!report.lagCounted && <p className="faint small">Lag events are not compared: older sessions may have had theirs trimmed to save space.</p>}
          {report.empty !== null ? (
            <p className="muted">{report.empty}</p>
          ) : (
            <>
              <ul className="wc-points">
                {report.points.map((p) => (
                  <Point key={p.id} p={p} />
                ))}
              </ul>
              {report.points.length > 1 && <p className="faint small">Several changes were compared. A single &quot;likely&quot; among many can still be chance; the more changes listed, the more careful to be.</p>}
            </>
          )}
        </div>
      )}
    </Card>
  )
}
// regress: end
