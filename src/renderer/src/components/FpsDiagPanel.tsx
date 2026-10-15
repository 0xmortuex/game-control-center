import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Activity, Gauge } from 'lucide-react'
import type { FpsDiagState, FpsStage, FpsTestResult } from '../../../shared/fps-diag'
import { invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Card, Notice } from './ui'
import './fps-diag.css'

const STAGE_LABEL: Record<FpsStage, string> = {
  hidden: 'Overlay hidden',
  'no-game': 'No game running',
  'safe-mode': 'Safe mode',
  'helper-missing': 'Helper not set up',
  'helper-waiting': 'Waiting for helper',
  'helper-error': 'Helper problem',
  'launch-failed': 'PresentMon did not start',
  starting: 'Starting',
  exited: 'PresentMon exited',
  'no-rows': 'No frames from any program',
  'no-match': 'Frames, but not from the game',
  'no-usable': 'Frame times unreadable',
  stalled: 'Frames stopped',
  ok: 'Working'
}

function stageTone(stage: FpsStage): 'ok' | 'warn' | 'danger' | 'default' {
  if (stage === 'ok') return 'ok'
  if (stage === 'launch-failed' || stage === 'exited' || stage === 'helper-error' || stage === 'no-rows' || stage === 'no-match' || stage === 'no-usable') return 'danger'
  if (stage === 'helper-missing' || stage === 'safe-mode' || stage === 'stalled') return 'warn'
  return 'default'
}

const VERDICT_LABEL: Record<FpsTestResult['verdict'], string> = {
  ok: 'Works',
  'not-started': 'PresentMon did not start',
  exited: 'PresentMon ended by itself',
  'no-rows': 'No frames from any program',
  'no-match': 'Frames, but not from the game',
  'no-usable': 'Frame times unreadable',
  'game-exited': 'The game closed'
}

function TestResult({ r }: { r: FpsTestResult }): ReactNode {
  const tone = r.verdict === 'ok' ? 'ok' : 'warn'
  return (
    <Notice tone={tone} title={`Test result: ${VERDICT_LABEL[r.verdict]}`}>
      <div className="stack tight">
        <span>{r.summary}</span>
        <ul className="fps-diag-facts">
          <li>Program: {r.exe}</li>
          <li>PresentMon started: {r.started ? 'yes' : 'no'}</li>
          <li>Exit code: {r.exitCode === null ? 'still running when the test stopped it' : r.exitCode}</li>
          <li>
            Rows received: {r.rows} ({r.bytes} bytes), frames counted for the game: {r.frames}
          </li>
          <li>Average FPS: {r.avgFps === null ? 'none measured' : Math.round(r.avgFps)}</li>
          <li>Programs seen presenting: {r.apps.length === 0 ? 'none' : r.apps.map((a) => `${a.name} (${a.rows})`).join(', ')}</li>
          {r.stderr.length > 0 && <li>PresentMon said: {r.stderr.join(' | ')}</li>}
        </ul>
        <span>
          <em>What to try:</em> {r.todo}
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
    <Card title="FPS capture" icon={Gauge}>
      <div className="stack">
        {error && <Notice tone="danger">{error}</Notice>}
        {d && (
          <div className="stack tight">
            <div className="row" style={{ gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
              <Badge tone={stageTone(d.stage)}>{STAGE_LABEL[d.stage]}</Badge>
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
                <em>What to try:</em> {d.todo}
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
              <strong> The overlay should be on screen but Windows says it is not: this is the problem.</strong>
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
              const r = await run('Test FPS capture', () => invoke('doctor:fpsTest'))
              if (r) setResult(r)
            }}
          >
            Test FPS capture (5 s)
          </AsyncButton>
          {state && !state.test.allowed && state.test.reason && <span className="small muted">{state.test.reason}</span>}
        </div>
        {result && <TestResult r={result} />}
        <details className="fps-diag-log">
          <summary>Capture log ({state?.log.length ?? 0} lines)</summary>
          {state && state.log.length > 0 ? <pre className="mono small">{state.log.join('\n')}</pre> : <p className="small muted">Nothing yet: the log fills when a capture starts. It is also part of the diagnostics report.</p>}
        </details>
      </div>
    </Card>
  )
}
