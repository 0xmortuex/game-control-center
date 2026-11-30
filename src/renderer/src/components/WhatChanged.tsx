// regress: begin
import { useEffect, useState, type ReactNode } from 'react'
import type { ChangePointReport, MetricResult, Overall, RegressionReport } from '../../../shared/regression'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { useI18n } from '../i18n'
import type { Formatter, Translate } from '../../../shared/i18n'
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

const fixed = (fmt: Formatter, v: number, digits: number): string => fmt.number(v, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false })

function value(fmt: Formatter, v: number | null, m: MetricResult): string {
  if (v === null) return '-'
  return m.unit === '%' ? fmt.percent(v, m.digits) : `${fixed(fmt, v, m.digits)} ${m.unit}`
}

function change(t: Translate, fmt: Formatter, m: MetricResult): string {
  if (m.delta === null) return t('sessions.wc.notEnough')
  const sign = m.delta > 0 ? '+' : ''
  const rel = m.deltaRel === null ? '' : ` (${sign}${fmt.percent(m.deltaRel * 100)})`
  return `${sign}${fixed(fmt, m.delta, m.digits)}${rel}`
}

function dirText(t: Translate, m: MetricResult): string {
  if (m.direction === 'worse') return t('sessions.wc.dir.worse')
  if (m.direction === 'better') return t('sessions.wc.dir.better')
  if (m.direction === 'same') return t('sessions.wc.dir.same')
  return ''
}

function Point({ p }: { p: ChangePointReport }): ReactNode {
  const { t, fmt, locale } = useI18n()
  const day = (iso: string): string => new Date(iso).toLocaleDateString(locale, { dateStyle: 'medium' })
  return (
    <li className="wc-point">
      <div className="wc-head">
        <strong>{day(p.at)}</strong>
        <Badge tone={OVERALL_TONE[p.overall]}>{t(`sessions.wc.overall.${p.overall}`)}</Badge>
        <span className="muted small">{p.label}</span>
      </div>
      <ul className="wc-facts">
        {p.facts.map((f, i) => (
          <li key={i}>{f.text}</li>
        ))}
      </ul>
      {p.sameMoment && <p className="muted small">{t('sessions.wc.sameMoment')}</p>}
      <p className="wc-sentence">{p.sentence}</p>
      <table className="table wc-table">
        <thead>
          <tr>
            <th scope="col">{t('sessions.wc.colMeasure')}</th>
            <th scope="col">{t('sessions.wc.colBefore')}</th>
            <th scope="col">{t('sessions.wc.colAfter')}</th>
            <th scope="col">{t('sessions.wc.colChange')}</th>
            <th scope="col">{t('sessions.wc.colReadAs')}</th>
          </tr>
        </thead>
        <tbody>
          {p.metrics.map((m) => (
            <tr key={m.id}>
              <th scope="row">{m.label}</th>
              <td>
                {value(fmt, m.beforeMedian, m)} <span className="muted">({m.beforeN})</span>
              </td>
              <td>
                {value(fmt, m.afterMedian, m)} <span className="muted">({m.afterN})</span>
              </td>
              <td>{change(t, fmt, m)}</td>
              <td className={m.direction === 'worse' ? 'wc-worse' : m.direction === 'better' ? 'wc-better' : ''}>
                {m.confidence === 'not-enough' ? t('sessions.wc.overall.not-enough') : t('sessions.wc.readAs', { dir: dirText(t, m), conf: t(`sessions.wc.conf.${m.confidence}`) })}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {(p.limit.before !== null || p.limit.after !== null) && (
        <p className="muted small">
          {t('sessions.wc.limit', { before: p.limit.before ?? t('sessions.wc.notKnown'), after: p.limit.after ?? t('sessions.wc.notKnown') })}
        </p>
      )}
      <p className="faint small">
        {t('sessions.wc.beforeAfter', {
          before: t(p.before.limitedByChange ? 'sessions.wc.beforeLimited' : 'sessions.wc.before', { n: p.before.sessions }),
          after: t(p.after.limitedByChange ? 'sessions.wc.afterLimited' : 'sessions.wc.after', { n: p.after.sessions })
        })}
      </p>
    </li>
  )
}

export function WhatChanged({ games, initialGameId, refreshKey }: { games: { id: string; name: string }[]; initialGameId: string; refreshKey: string }): ReactNode {
  const { t } = useI18n()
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
    <Card title={t('sessions.wc.title')}>
      <p className="muted small" style={{ marginTop: 0 }}>
        {t('sessions.wc.intro')}
      </p>
      <Field label={t('sessions.colGame')} htmlFor="wc-game">
        <select id="wc-game" className="input" value={gameId} onChange={(e) => setGameId(e.target.value)}>
          {games.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
      </Field>
      {error && (
        <Notice tone="danger" title={t('sessions.wc.compareError')}>
          {error}
        </Notice>
      )}
      {report && !error && (
        <div className="wc-body">
          <p className="faint small">
            {[
              t('sessions.wc.usable', { usable: report.usable, total: report.sessionsTotal }),
              ...(report.tooShort > 0 ? [t('sessions.wc.leftShort', { n: report.tooShort })] : []),
              ...(report.noFrameData > 0 ? [t('sessions.wc.leftNoFrames', { n: report.noFrameData })] : []),
              ...(report.clockWarnings > 0 ? [t('sessions.wc.leftClock', { n: report.clockWarnings })] : [])
            ].join(', ')}
            .{' '}
            {report.withContext === 0 ? t('sessions.wc.noContext') : t('sessions.wc.withContext', { n: report.withContext })}
          </p>
          {!report.lagCounted && <p className="faint small">{t('sessions.wc.lagNotCompared')}</p>}
          {report.empty !== null ? (
            <p className="muted">{report.empty}</p>
          ) : (
            <>
              <ul className="wc-points">
                {report.points.map((p) => (
                  <Point key={p.id} p={p} />
                ))}
              </ul>
              {report.points.length > 1 && <p className="faint small">{t('sessions.wc.several')}</p>}
            </>
          )}
        </div>
      )}
    </Card>
  )
}
// regress: end
