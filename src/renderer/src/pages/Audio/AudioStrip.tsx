import { useEffect, useState, type ReactNode } from 'react'
import { Play, Square } from 'lucide-react'
import { dbToFraction, EMPTY_METERS, type MicSnapshot } from '../../../../shared/mic'
import type { SoundsSnapshot } from '../../../../shared/sounds'
import { invoke, on } from '../../api'
import { AsyncButton, Badge } from '../../components/ui'

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

/** The live input level. Owns its own subscription so only this small bar re-renders at 20 Hz. */
function StripMeter({ running }: { running: boolean }): ReactNode {
  const [db, setDb] = useState(EMPTY_METERS.mic_db)
  useEffect(() => on('mic:meters', (m) => setDb(m.mic_db)), [])
  useEffect(() => {
    if (!running) setDb(EMPTY_METERS.mic_db)
  }, [running])
  const shown = !running || db <= -119 ? 'silent' : `${db.toFixed(0)} dB`
  const fill = running ? dbToFraction(db) : 0
  return (
    <div className="audio-strip-meter">
      <span className="mic-meter-label">Your voice</span>
      <div className="mic-bar" role="meter" aria-label="Microphone input level" aria-valuemin={-60} aria-valuemax={0} aria-valuenow={Math.max(-60, Math.min(0, db))} aria-valuetext={shown}>
        <div className={`mic-bar-fill${db > -3 && running ? ' warn' : ''}`} style={{ width: `${fill * 100}%` }} />
      </div>
      <span className="mic-meter-value">{shown}</span>
    </div>
  )
}

function engineBadge(status: MicSnapshot['status']): { tone: 'ok' | 'warn' | 'danger' | 'default'; text: string; live: boolean } {
  switch (status.phase) {
    case 'starting':
      return { tone: 'warn', text: 'Microphone starting', live: true }
    case 'restarting':
      return { tone: 'warn', text: 'Microphone restarting', live: true }
    case 'stopping':
      return { tone: 'warn', text: 'Microphone stopping', live: true }
    case 'failed':
      return { tone: 'danger', text: 'Microphone engine failed', live: false }
    case 'idle':
    case 'ready':
      break
  }
  if (status.running) return { tone: 'ok', text: 'Microphone on', live: true }
  return { tone: 'default', text: 'Microphone off', live: false }
}

/** On every tab: the engine's state with Start/Stop, the live input level, what the soundboard is doing, and Stop all sounds. */
export function AudioStrip({ mic, sounds, run }: { mic: MicSnapshot; sounds: SoundsSnapshot | null; run: Run }): ReactNode {
  const { status } = mic
  const busy = status.phase === 'starting' || status.phase === 'restarting' || status.phase === 'stopping'
  const blocked = (status.conflict?.processes.length ?? 0) > 0 && !status.safeMode
  const noEngine = status.engine.path === null
  const b = engineBadge(status)
  const playing = sounds?.playing.length ?? 0
  return (
    <div className="audio-strip" role="region" aria-label="Audio status">
      <div className="audio-strip-group">
        <Badge tone={b.tone} live={b.live}>
          {b.text}
        </Badge>
        {status.running ? (
          <AsyncButton size="small" variant="danger" icon={Square} onRun={() => run('Stop microphone', () => invoke('mic:stop'))} disabled={busy}>
            Stop
          </AsyncButton>
        ) : (
          <AsyncButton
            size="small"
            variant="primary"
            icon={Play}
            onRun={() => run('Start microphone', () => invoke('mic:start'))}
            disabled={busy || blocked || noEngine}
            title={noEngine ? 'The microphone engine was not found' : blocked ? 'micboost.exe is already running' : undefined}
          >
            Start
          </AsyncButton>
        )}
      </div>
      <StripMeter running={status.running} />
      <div className="audio-strip-group">
        {playing > 0 && (
          <Badge tone="ok" live>
            Playing {playing}
          </Badge>
        )}
        {sounds?.ducked && <Badge tone="accent">Mic lowered</Badge>}
        <AsyncButton size="small" icon={Square} onRun={() => run('Stop all sounds', () => invoke('sounds:stop', null))}>
          Stop all sounds
        </AsyncButton>
      </div>
      {status.error && !busy && status.phase !== 'ready' && <p className="audio-strip-error">{status.error}</p>}
      <p className="sr-only" role="status" aria-live="polite">
        {status.running ? 'Microphone processing is on' : 'Microphone processing is off'}
        {playing > 0 ? `, ${playing} sound${playing === 1 ? '' : 's'} playing` : ''}
      </p>
    </div>
  )
}
