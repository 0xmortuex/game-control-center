import { useEffect, useState, type ReactNode } from 'react'
import { Play, Square } from 'lucide-react'
import { dbToFraction, EMPTY_METERS, type MicSnapshot } from '../../../../shared/mic'
import type { SoundsSnapshot } from '../../../../shared/sounds'
import { invoke, on } from '../../api'
import { AsyncButton, Badge } from '../../components/ui'
import { useI18n, useT } from '../../i18n'
import type { Translate } from '../../../../shared/i18n'

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

/** The live input level. Owns its own subscription so only this small bar re-renders at 20 Hz. */
function StripMeter({ running }: { running: boolean }): ReactNode {
  const { t, fmt } = useI18n()
  const [db, setDb] = useState(EMPTY_METERS.mic_db)
  useEffect(() => on('mic:meters', (m) => setDb(m.mic_db)), [])
  useEffect(() => {
    if (!running) setDb(EMPTY_METERS.mic_db)
  }, [running])
  const shown = !running || db <= -119 ? t('audio.strip.silent') : t('audio.strip.db', { db: fmt.number(db, { maximumFractionDigits: 0 }) })
  const fill = running ? dbToFraction(db) : 0
  return (
    <div className="audio-strip-meter">
      <span className="mic-meter-label">{t('audio.strip.yourVoice')}</span>
      <div className="mic-bar" role="meter" aria-label={t('audio.strip.meterLabel')} aria-valuemin={-60} aria-valuemax={0} aria-valuenow={Math.max(-60, Math.min(0, db))} aria-valuetext={shown}>
        <div className={`mic-bar-fill${db > -3 && running ? ' warn' : ''}`} style={{ width: `${fill * 100}%` }} />
      </div>
      <span className="mic-meter-value">{shown}</span>
    </div>
  )
}

function engineBadge(status: MicSnapshot['status'], t: Translate): { tone: 'ok' | 'warn' | 'danger' | 'default'; text: string; live: boolean } {
  switch (status.phase) {
    case 'starting':
      return { tone: 'warn', text: t('audio.strip.starting'), live: true }
    case 'restarting':
      return { tone: 'warn', text: t('audio.strip.restarting'), live: true }
    case 'stopping':
      return { tone: 'warn', text: t('audio.strip.stopping'), live: true }
    case 'failed':
      return { tone: 'danger', text: t('audio.strip.failed'), live: false }
    case 'idle':
    case 'ready':
      break
  }
  if (status.running) return { tone: 'ok', text: t('audio.strip.on'), live: true }
  return { tone: 'default', text: t('audio.strip.off'), live: false }
}

/** On every tab: the engine's state with Start/Stop, the live input level, what the soundboard is doing, and Stop all sounds. */
export function AudioStrip({ mic, sounds, run }: { mic: MicSnapshot; sounds: SoundsSnapshot | null; run: Run }): ReactNode {
  const { status } = mic
  const t = useT()
  const busy = status.phase === 'starting' || status.phase === 'restarting' || status.phase === 'stopping'
  const blocked = (status.conflict?.processes.length ?? 0) > 0 && !status.safeMode
  const noEngine = status.engine.path === null
  const b = engineBadge(status, t)
  const playing = sounds?.playing.length ?? 0
  return (
    <div className="audio-strip" role="region" aria-label={t('audio.strip.region')}>
      <div className="audio-strip-group">
        <Badge tone={b.tone} live={b.live}>
          {b.text}
        </Badge>
        {status.running ? (
          <AsyncButton size="small" variant="danger" icon={Square} onRun={() => run(t('audio.strip.stopRun'), () => invoke('mic:stop'))} disabled={busy}>
            {t('audio.strip.stop')}
          </AsyncButton>
        ) : (
          <AsyncButton
            size="small"
            variant="primary"
            icon={Play}
            onRun={() => run(t('audio.strip.startRun'), () => invoke('mic:start'))}
            disabled={busy || blocked || noEngine}
            title={noEngine ? t('audio.strip.noEngine') : blocked ? t('audio.strip.blocked') : undefined}
          >
            {t('audio.strip.start')}
          </AsyncButton>
        )}
      </div>
      <StripMeter running={status.running} />
      <div className="audio-strip-group">
        {playing > 0 && (
          <Badge tone="ok" live>
            {t('audio.strip.playing', { count: playing })}
          </Badge>
        )}
        {sounds?.ducked && <Badge tone="accent">{t('audio.strip.micLowered')}</Badge>}
        <AsyncButton size="small" icon={Square} onRun={() => run(t('audio.strip.stopAll'), () => invoke('sounds:stop', null))}>
          {t('audio.strip.stopAll')}
        </AsyncButton>
      </div>
      {status.error && !busy && status.phase !== 'ready' && <p className="audio-strip-error">{status.error}</p>}
      <p className="sr-only" role="status" aria-live="polite">
        {playing > 0
          ? status.running
            ? t('audio.strip.srOnPlaying', { count: playing })
            : t('audio.strip.srOffPlaying', { count: playing })
          : status.running
            ? t('audio.strip.srOn')
            : t('audio.strip.srOff')}
      </p>
    </div>
  )
}
