import { useState, type ReactNode } from 'react'
import { CircleHelp, Copy, ShieldCheck } from 'lucide-react'
import type { DoctorCheck } from '../../../../shared/doctor'
import { errorMessage, invoke } from '../../api'
import { AsyncButton, Badge, Button, Card, Notice } from '../../components/ui'

/** The name to pick as the microphone in Discord or a game: the cable's other end. */
export const CABLE_MIC_NAME = 'CABLE Output (VB-Audio Virtual Cable)'

const KEY = 'gcc.audio.guideDismissed'

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

function writeDismissed(v: boolean): void {
  try {
    if (v) window.localStorage.setItem(KEY, '1')
    else window.localStorage.removeItem(KEY)
  } catch {
    // Storage can be unavailable; the card then simply shows again next time.
  }
}

const TONE: Record<DoctorCheck['status'], 'ok' | 'warn' | 'danger'> = { pass: 'ok', warn: 'warn', fail: 'danger' }
const WORD: Record<DoctorCheck['status'], string> = { pass: 'OK', warn: 'Needs a look', fail: 'Problem' }

/**
 * The first-visit explanation: how a voice gets from your microphone to a call, what to pick in
 * Discord or a game, and a "Check my setup" button that runs the Doctor's microphone and cable
 * checks (read only) and shows them here.
 */
export function AudioGuide({ run, onDismissed }: { run: <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>; onDismissed?: () => void }): ReactNode {
  const [checks, setChecks] = useState<DoctorCheck[] | null>(null)
  const [checkError, setCheckError] = useState<string | null>(null)

  const check = async (): Promise<void> => {
    try {
      const report = await invoke('doctor:run')
      setChecks(report.checks.filter((c) => c.group === 'audio'))
      setCheckError(null)
    } catch (e) {
      setChecks(null)
      setCheckError(errorMessage(e))
    }
  }

  return (
    <Card title="How this works" icon={CircleHelp}>
      <ol className="audio-flow">
        <li>
          <span className="audio-step" aria-hidden="true">
            1
          </span>
          <span>Your voice goes through GCC. It is cleaned up and levelled by the microphone engine.</span>
        </li>
        <li>
          <span className="audio-step" aria-hidden="true">
            2
          </span>
          <span>GCC then sends it into the virtual cable (CABLE Input). Your soundboard sounds go into the same cable, so people hear your voice and the sound together.</span>
        </li>
        <li>
          <span className="audio-step" aria-hidden="true">
            3
          </span>
          <span>
            In Discord or your game, set the microphone to{' '}
            <span className="audio-copy">
              <strong className="mono">{CABLE_MIC_NAME}</strong>
              <Button
                size="small"
                icon={Copy}
                onClick={() => void run('Copy', () => invoke('crosshair:copy', CABLE_MIC_NAME), 'Copied the device name.')}
              >
                Copy name
              </Button>
            </span>
          </span>
        </li>
      </ol>
      <div className="btn-row" style={{ marginTop: 12 }}>
        <AsyncButton icon={ShieldCheck} onRun={check}>
          Check my setup
        </AsyncButton>
        {onDismissed && (
          <Button
            variant="ghost"
            onClick={() => {
              writeDismissed(true)
              onDismissed()
            }}
          >
            Got it, hide this
          </Button>
        )}
      </div>
      {checkError && (
        <div style={{ marginTop: 12 }}>
          <Notice tone="danger" title="The check could not run">
            {checkError}
          </Notice>
        </div>
      )}
      {checks && (
        <div className="stack" style={{ marginTop: 12 }}>
          {checks.length === 0 && <p className="small muted">The check returned nothing about audio.</p>}
          {checks.map((c) => (
            <div key={c.id} className="audio-result">
              <div className="row between">
                <strong>{c.title}</strong>
                <Badge tone={TONE[c.status]}>{WORD[c.status]}</Badge>
              </div>
              <span className="small">{c.detail}</span>
              {c.todo && <span className="small muted">Next: {c.todo}</span>}
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}

export function guideDismissed(): boolean {
  return readDismissed()
}

export function showGuideAgain(): void {
  writeDismissed(false)
}
