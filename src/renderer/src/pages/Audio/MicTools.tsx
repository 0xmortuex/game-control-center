import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Gamepad2, Mic, Wand2 } from 'lucide-react'
import type { MicTestResult, MicVerdict } from '../../../../shared/audio-test'
import { MIC_PRESET_NAMES, micPresetLabel, type MicPresetName, type MicSnapshot } from '../../../../shared/mic'
import { errorMessage, invoke } from '../../api'
import { AsyncButton, Badge, Button, Card, Field, Notice } from '../../components/ui'
import { useApp } from '../../state'
import { useI18n, useT } from '../../i18n'

const TEST_SECONDS = 5

const VERDICT_TONE: Record<MicVerdict, 'ok' | 'warn' | 'danger'> = { good: 'ok', quiet: 'warn', noisy: 'warn', clipping: 'warn', silent: 'danger' }
// The verdict words are the catalog keys audio.test.verdict.<verdict>.

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

/** "Test my mic": about five seconds of the engine's level meters, then a plain verdict and a preset to try. Nothing is recorded. */
export function TestMicCard({ snap, run }: { snap: MicSnapshot; run: Run }): ReactNode {
  const { t, fmt } = useI18n()
  const [result, setResult] = useState<MicTestResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [left, setLeft] = useState<number | null>(null)
  const timer = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearInterval(timer.current)
    },
    []
  )

  const start = async (): Promise<void> => {
    setError(null)
    setResult(null)
    setLeft(TEST_SECONDS)
    timer.current = window.setInterval(() => setLeft((s) => (s === null || s <= 1 ? s : s - 1)), 1000)
    try {
      setResult(await invoke('audio:testMic'))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      if (timer.current !== null) window.clearInterval(timer.current)
      timer.current = null
      setLeft(null)
    }
  }

  const status = snap.status
  const unavailable = status.engine.path === null || ((status.conflict?.processes.length ?? 0) > 0 && !status.safeMode)
  const s = result?.stats
  const db = (v: number): string => t('audio.test.db', { db: fmt.number(v) })
  return (
    <Card title={t('audio.test.title')} icon={Mic}>
      <p className="small muted" style={{ marginTop: 0 }}>
        {t('audio.test.intro', { seconds: String(TEST_SECONDS) })}
      </p>
      <div className="btn-row">
        <AsyncButton variant="primary" icon={Mic} disabled={unavailable || left !== null} onRun={start}>
          {left !== null ? t('audio.test.listening', { left: String(left) }) : t('audio.test.title')}
        </AsyncButton>
        {!status.running && !unavailable && <span className="small muted">{t('audio.test.offNote')}</span>}
      </div>
      <p className="sr-only" role="status" aria-live="polite">
        {left !== null ? t('audio.test.srListening') : result ? result.headline : ''}
      </p>
      {error && (
        <div style={{ marginTop: 12 }}>
          <Notice tone="danger" title={t('audio.test.error')}>
            {error}
          </Notice>
        </div>
      )}
      {result && s && (
        <div className="stack" style={{ marginTop: 12 }}>
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <Badge tone={VERDICT_TONE[result.verdict]}>{t(`audio.test.verdict.${result.verdict}`)}</Badge>
            <strong>{result.headline}</strong>
          </div>
          <p className="small" style={{ margin: 0 }}>
            {result.advice}
          </p>
          <div className="audio-stats">
            <div className="audio-stat">
              <span className="small muted">{t('audio.test.yourVoice')}</span>
              <b>{s.speechAvgDb === null ? t('audio.test.notHeard') : db(s.speechAvgDb)}</b>
            </div>
            <div className="audio-stat">
              <span className="small muted">{t('audio.test.loudest')}</span>
              <b>{db(s.peakDb)}</b>
            </div>
            <div className="audio-stat">
              <span className="small muted">{t('audio.test.roomNoise')}</span>
              <b>{db(s.floorDb)}</b>
            </div>
            <div className="audio-stat">
              <span className="small muted">{t('audio.test.clipped')}</span>
              <b>{s.clippedCount === 0 ? t('audio.test.never') : t('audio.test.times', { count: s.clippedCount })}</b>
            </div>
          </div>
          {result.suggestedPreset && result.suggestedPreset !== snap.settings.preset && (
            <div className="btn-row">
              <Button icon={Wand2} variant="primary" onClick={() => void run(t('audio.test.presetRun'), () => invoke('mic:preset', result.suggestedPreset as MicPresetName), t('audio.test.presetDone', { preset: micPresetLabel(result.suggestedPreset as MicPresetName, t) }))}>
                {t('audio.test.tryPreset', { preset: micPresetLabel(result.suggestedPreset, t) })}
              </Button>
            </div>
          )}
        </div>
      )}
    </Card>
  )
}

/** A microphone preset per game: applied when the game starts and put back (exactly) when it exits. */
export function GamePresetsCard({ snap, run }: { snap: MicSnapshot; run: Run }): ReactNode {
  const { data, go } = useApp()
  const t = useT()
  const chosen = snap.app.gamePresets
  const set = (gameId: string, preset: MicPresetName | ''): void => {
    const next: Record<string, MicPresetName> = Object.fromEntries(Object.entries(chosen).filter(([id]) => id !== gameId))
    if (preset !== '') next[gameId] = preset
    void run(t('audio.gamePresets.run'), () => invoke('mic:saveApp', { gamePresets: next }))
  }
  const names = new Set(data.games.map((g) => g.id))
  const orphans = Object.keys(chosen).filter((id) => !names.has(id))
  return (
    <Card title={t('audio.gamePresets.title')} icon={Gamepad2}>
      <p className="small muted" style={{ marginTop: 0 }}>
        {t('audio.gamePresets.intro')}
      </p>
      {data.games.length === 0 ? (
        <div className="stack">
          <p className="small muted" style={{ margin: 0 }}>
            {t('audio.gamePresets.noGames')}
          </p>
          <div className="btn-row">
            <Button size="small" onClick={() => go('games')}>
              {t('audio.gamePresets.openGames')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="stack">
          {data.games.map((g) => (
            <Field key={g.id} label={g.name} htmlFor={`gp-${g.id}`}>
              <select id={`gp-${g.id}`} className="input" value={chosen[g.id] ?? ''} onChange={(e) => set(g.id, e.target.value as MicPresetName | '')}>
                <option value="">{t('audio.gamePresets.noChange')}</option>
                {MIC_PRESET_NAMES.map((p) => (
                  <option key={p} value={p}>
                    {micPresetLabel(p, t)}
                  </option>
                ))}
              </select>
            </Field>
          ))}
          {orphans.length > 0 && (
            <p className="small muted" style={{ margin: 0 }}>
              {t('audio.gamePresets.orphans', { count: orphans.length })}
            </p>
          )}
        </div>
      )}
    </Card>
  )
}
