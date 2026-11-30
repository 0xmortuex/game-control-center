import type { ReactNode } from 'react'
import type { SessionSummary } from '../../../shared/sessions'
import { useI18n } from '../i18n'

/** The frame and load summary of one finished session (sessions.json version 2). Nothing when there is none. */
export function SummaryBlock({ summary }: { summary: SessionSummary | null }): ReactNode {
  const { t, fmt } = useI18n()
  const fps = (v: number | null): string => (v === null ? t('sessions.sum.notEnoughFrames') : t('sessions.fps', { n: fmt.number(Math.round(v)) }))
  const load = (v: number | null): string => (v === null ? t('sessions.sum.notRead') : fmt.percent(Math.round(v)))
  if (!summary) {
    return (
      <p className="muted small" style={{ margin: '8px 0' }}>
        {t('sessions.sum.noFrames')}
      </p>
    )
  }
  return (
    <dl className="kv" aria-label={t('sessions.sum.aria')}>
      <dt>{t('sessions.sum.avgFps')}</dt>
      <dd>{fps(summary.avgFps)}</dd>
      <dt>{t('sessions.sum.low1')}</dt>
      <dd>{fps(summary.low1Fps)}</dd>
      <dt>{t('sessions.sum.low01')}</dt>
      <dd>{fps(summary.low01Fps)}</dd>
      <dt>{t('sessions.sum.spikes')}</dt>
      <dd>
        {summary.spikes}
        {summary.maxFrametimeMs !== null && (
          <span className="muted"> {t('sessions.sum.longestFrame', { ms: fmt.number(summary.maxFrametimeMs, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })}</span>
        )}
      </dd>
      <dt>{t('sessions.sum.avgLoad')}</dt>
      <dd>{t('sessions.sum.load', { cpu: load(summary.avgCpuLoad), gpu: load(summary.avgGpuLoad) })}</dd>
      <dt>{t('sessions.sum.basedOn')}</dt>
      <dd>{t('sessions.sum.frames', { n: fmt.number(summary.frames) })}</dd>
    </dl>
  )
}
