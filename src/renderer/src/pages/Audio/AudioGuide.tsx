import { useState, type ReactNode } from 'react'
import { CircleHelp, Copy, ShieldCheck } from 'lucide-react'
import type { DoctorCheck } from '../../../../shared/doctor'
import { errorMessage, invoke } from '../../api'
import { AsyncButton, Badge, Button, Card, Notice } from '../../components/ui'
import { useT } from '../../i18n'
import { keep, rich } from './rich'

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
// The status words are the catalog keys audio.guide.status.<status>.

/**
 * The first-visit explanation: how a voice gets from your microphone to a call, what to pick in
 * Discord or a game, and a "Check my setup" button that runs the Doctor's microphone and cable
 * checks (read only) and shows them here.
 */
export function AudioGuide({ run, onDismissed }: { run: <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>; onDismissed?: () => void }): ReactNode {
  const t = useT()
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
    <Card title={t('audio.page.howItWorks')} icon={CircleHelp}>
      <ol className="audio-flow">
        <li>
          <span className="audio-step" aria-hidden="true">
            1
          </span>
          <span>{t('audio.guide.step1')}</span>
        </li>
        <li>
          <span className="audio-step" aria-hidden="true">
            2
          </span>
          <span>{t('audio.guide.step2')}</span>
        </li>
        <li>
          <span className="audio-step" aria-hidden="true">
            3
          </span>
          <span>
            {rich(t('audio.guide.step3', keep('device')), {
              device: (
                <span className="audio-copy">
                  <strong className="mono">{CABLE_MIC_NAME}</strong>
                  <Button
                    size="small"
                    icon={Copy}
                    onClick={() => void run(t('audio.guide.copyRun'), () => invoke('crosshair:copy', CABLE_MIC_NAME), t('audio.guide.copyDone'))}
                  >
                    {t('audio.guide.copyName')}
                  </Button>
                </span>
              )
            })}
          </span>
        </li>
      </ol>
      <div className="btn-row" style={{ marginTop: 12 }}>
        <AsyncButton icon={ShieldCheck} onRun={check}>
          {t('audio.guide.check')}
        </AsyncButton>
        {onDismissed && (
          <Button
            variant="ghost"
            onClick={() => {
              writeDismissed(true)
              onDismissed()
            }}
          >
            {t('audio.guide.hide')}
          </Button>
        )}
      </div>
      {checkError && (
        <div style={{ marginTop: 12 }}>
          <Notice tone="danger" title={t('audio.guide.checkError')}>
            {checkError}
          </Notice>
        </div>
      )}
      {checks && (
        <div className="stack" style={{ marginTop: 12 }}>
          {checks.length === 0 && <p className="small muted">{t('audio.guide.checkEmpty')}</p>}
          {checks.map((c) => (
            <div key={c.id} className="audio-result">
              <div className="row between">
                <strong>{c.title}</strong>
                <Badge tone={TONE[c.status]}>{t(`audio.guide.status.${c.status}`)}</Badge>
              </div>
              <span className="small">{c.detail}</span>
              {c.todo && <span className="small muted">{t('audio.guide.next', { todo: c.todo })}</span>}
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
