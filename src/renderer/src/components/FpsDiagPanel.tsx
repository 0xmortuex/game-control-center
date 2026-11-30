import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Activity, Gauge } from 'lucide-react'
import type { FpsDiagState, FpsStage, FpsTestResult } from '../../../shared/fps-diag'
import { invoke } from '../api'
import { useI18n } from '../i18n'
import { useApp } from '../state'
import { AsyncButton, Badge, Card, Notice } from './ui'
import './fps-diag.css'

function stageTone(stage: FpsStage): 'ok' | 'warn' | 'danger' | 'default' {
  if (stage === 'ok') return 'ok'
  if (stage === 'launch-failed' || stage === 'exited' || stage === 'helper-error' || stage === 'no-rows' || stage === 'no-match' || stage === 'no-usable') return 'danger'
  if (stage === 'helper-missing' || stage === 'safe-mode' || stage === 'stalled') return 'warn'
  return 'default'
}

function TestResult({ r }: { r: FpsTestResult }): ReactNode {
  const { t, fmt } = useI18n()
  const tone = r.verdict === 'ok' ? 'ok' : 'warn'
  return (
    <Notice tone={tone} title={t('overlay.diagPanel.testResult', { verdict: t(`overlay.verdict.${r.verdict}`) })}>
      <div className="stack tight">
        <span>{r.summary}</span>
        <ul className="fps-diag-facts">
          <li>{t('overlay.diagPanel.program', { exe: r.exe })}</li>
          <li>{r.started ? t('overlay.diagPanel.startedYes') : t('overlay.diagPanel.startedNo')}</li>
          <li>{r.exitCode === null ? t('overlay.diagPanel.exitCodeRunning') : t('overlay.diagPanel.exitCode', { code: r.exitCode })}</li>
          <li>{t('overlay.diagPanel.rows', { rows: fmt.number(r.rows), bytes: fmt.number(r.bytes), frames: fmt.number(r.frames) })}</li>
          <li>{r.avgFps === null ? t('overlay.diagPanel.avgFpsNone') : t('overlay.diagPanel.avgFps', { fps: fmt.number(Math.round(r.avgFps)) })}</li>
          <li>
            {r.apps.length === 0
              ? t('overlay.diagPanel.appsNone')
              : t('overlay.diagPanel.apps', { list: r.apps.map((a) => t('overlay.diag.appRows', { name: a.name, count: a.rows })).join(', ') })}
          </li>
          {r.stderr.length > 0 && <li>{t('overlay.diagPanel.stderr', { text: r.stderr.join(' | ') })}</li>}
        </ul>
        <span>
          <em>{t('overlay.diagPanel.whatToTry')}</em> {r.todo}
        </span>
      </div>
    </Notice>
  )
}

/**
 * What the FPS capture is doing right now, why there is no number, a "Test FPS capture" button
 * and the capture log. Used on the Doctor page and on the Overlay page.
 */
export function FpsDiagPanel(): ReactNode {
  const { t } = useI18n()
  const { run } = useApp()
  const [state, setState] = useState<FpsDiagState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<FpsTestResult | null>(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    const read = (): void => {
      invoke('doctor:fpsDiag').then(
        (s) => {
          if (!alive.current) return
          setState(s)
          setError(null)
        },
        (e: unknown) => {
          if (alive.current) setError(e instanceof Error ? e.message : String(e))
        }
      )
    }
    read()
    const timer = setInterval(read, 2000)
    return () => {
      alive.current = false
      clearInterval(timer)
    }
  }, [])

  const d = state?.diagnosis
  return (
    <Card title={t('overlay.diagPanel.title')} icon={Gauge}>
      <div className="stack">
        {error && <Notice tone="danger">{error}</Notice>}
        {d && (
          <div className="stack tight">
            <div className="row" style={{ gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
              <Badge tone={stageTone(d.stage)}>{t(`overlay.stage.${d.stage}`)}</Badge>
            </div>
            <p className="small" style={{ margin: 0 }}>
              {d.headline}
            </p>
            {d.details.length > 0 && (
              <ul className="fps-diag-facts">
                {d.details.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            )}
            {d.todo && (
              <p className="small" style={{ margin: 0 }}>
                <em>{t('overlay.diagPanel.whatToTry')}</em> {d.todo}
              </p>
            )}
          </div>
        )}
        {state?.libraryHints?.map((h) => (
          <p key={h} className="small" style={{ margin: 0 }}>
            {h}
          </p>
        ))}
        {state?.overlayWindow && (
          <p className="small" style={{ margin: 0 }}>
            {state.overlayWindow.summary}
            {state.overlayWindow.wanted && (state.overlayWindow.isVisible === false || state.overlayWindow.onScreen === false) && (
              <strong>{t('overlay.diagPanel.windowProblem')}</strong>
            )}
          </p>
        )}
        {state?.overlayWindow?.exclusiveNotice && (
          <p className="small" style={{ margin: 0 }}>
            <strong>{state.overlayWindow.exclusiveNotice}</strong>
          </p>
        )}
        <div className="btn-row">
          <AsyncButton
            icon={Activity}
            disabled={!state || !state.test.allowed}
            onRun={async () => {
              setResult(null)
              const r = await run(t('overlay.diagPanel.test'), () => invoke('doctor:fpsTest'))
              if (r) setResult(r)
            }}
          >
            {t('overlay.diagPanel.testButton')}
          </AsyncButton>
          {state && !state.test.allowed && state.test.reason && <span className="small muted">{state.test.reason}</span>}
        </div>
        {result && <TestResult r={result} />}
        <details className="fps-diag-log">
          <summary>{t('overlay.diagPanel.log', { count: state?.log.length ?? 0 })}</summary>
          {state && state.log.length > 0 ? <pre className="mono small">{state.log.join('\n')}</pre> : <p className="small muted">{t('overlay.diagPanel.logEmpty')}</p>}
        </details>
      </div>
    </Card>
  )
}
