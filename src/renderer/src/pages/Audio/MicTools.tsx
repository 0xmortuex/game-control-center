import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Gamepad2, Mic, Wand2 } from 'lucide-react'
import type { MicTestResult, MicVerdict } from '../../../../shared/audio-test'
import { MIC_PRESET_NAMES, type MicPresetName, type MicSnapshot } from '../../../../shared/mic'
import { errorMessage, invoke } from '../../api'
import { AsyncButton, Badge, Button, Card, Field, Notice } from '../../components/ui'
import { useApp } from '../../state'

const TEST_SECONDS = 5

const VERDICT_TONE: Record<MicVerdict, 'ok' | 'warn' | 'danger'> = { good: 'ok', quiet: 'warn', noisy: 'warn', clipping: 'warn', silent: 'danger' }
const VERDICT_WORD: Record<MicVerdict, string> = { good: 'Good', quiet: 'Too quiet', noisy: 'Noisy room', clipping: 'Too loud', silent: 'Nothing heard' }

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

/** "Test my mic": about five seconds of the engine's level meters, then a plain verdict and a preset to try. Nothing is recorded. */
export function TestMicCard({ snap, run }: { snap: MicSnapshot; run: Run }): ReactNode {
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
  return (
    <Card title="Test my mic" icon={Mic}>
      <p className="small muted" style={{ marginTop: 0 }}>
        Say a sentence in your normal voice for {TEST_SECONDS} seconds. GCC reads how loud you are and how noisy the room is, and tells you what to change. Nothing is recorded.
      </p>
      <div className="btn-row">
        <AsyncButton variant="primary" icon={Mic} disabled={unavailable || left !== null} onRun={start}>
          {left !== null ? `Listening... ${left}` : 'Test my mic'}
        </AsyncButton>
        {!status.running && !unavailable && <span className="small muted">The microphone is off; it is switched on for the test and off again.</span>}
      </div>
      <p className="sr-only" role="status" aria-live="polite">
        {left !== null ? 'Listening to your microphone' : result ? result.headline : ''}
      </p>
      {error && (
        <div style={{ marginTop: 12 }}>
          <Notice tone="danger" title="The test could not run">
            {error}
          </Notice>
        </div>
      )}
      {result && s && (
        <div className="stack" style={{ marginTop: 12 }}>
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <Badge tone={VERDICT_TONE[result.verdict]}>{VERDICT_WORD[result.verdict]}</Badge>
            <strong>{result.headline}</strong>
          </div>
          <p className="small" style={{ margin: 0 }}>
            {result.advice}
          </p>
          <div className="audio-stats">
            <div className="audio-stat">
              <span className="small muted">Your voice</span>
              <b>{s.speechAvgDb === null ? 'not heard' : `${s.speechAvgDb} dB`}</b>
            </div>
            <div className="audio-stat">
              <span className="small muted">Loudest moment</span>
              <b>{s.peakDb} dB</b>
            </div>
            <div className="audio-stat">
              <span className="small muted">Room noise</span>
              <b>{s.floorDb} dB</b>
            </div>
            <div className="audio-stat">
              <span className="small muted">Clipped</span>
              <b>{s.clippedCount === 0 ? 'never' : `${s.clippedCount} times`}</b>
            </div>
          </div>
          {result.suggestedPreset && result.suggestedPreset !== snap.settings.preset && (
            <div className="btn-row">
              <Button icon={Wand2} variant="primary" onClick={() => void run('Preset', () => invoke('mic:preset', result.suggestedPreset as MicPresetName), `Preset ${result.suggestedPreset} is on. Test again to hear the difference in the numbers.`)}>
                Try the {result.suggestedPreset} preset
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
  const chosen = snap.app.gamePresets
  const set = (gameId: string, preset: MicPresetName | ''): void => {
    const next: Record<string, MicPresetName> = Object.fromEntries(Object.entries(chosen).filter(([id]) => id !== gameId))
    if (preset !== '') next[gameId] = preset
    void run('Microphone preset for a game', () => invoke('mic:saveApp', { gamePresets: next }))
  }
  const names = new Set(data.games.map((g) => g.id))
  const orphans = Object.keys(chosen).filter((id) => !names.has(id))
  return (
    <Card title="A preset per game" icon={Gamepad2}>
      <p className="small muted" style={{ marginTop: 0 }}>
        Pick a microphone preset for a game. It is switched on when GCC sees the game start and your own settings come back exactly when the game exits.
      </p>
      {data.games.length === 0 ? (
        <div className="stack">
          <p className="small muted" style={{ margin: 0 }}>
            You have no games yet. Add a game on the Games page, then choose its preset here.
          </p>
          <div className="btn-row">
            <Button size="small" onClick={() => go('games')}>
              Open Games
            </Button>
          </div>
        </div>
      ) : (
        <div className="stack">
          {data.games.map((g) => (
            <Field key={g.id} label={g.name} htmlFor={`gp-${g.id}`}>
              <select id={`gp-${g.id}`} className="input" value={chosen[g.id] ?? ''} onChange={(e) => set(g.id, e.target.value as MicPresetName | '')}>
                <option value="">No change when it starts</option>
                {MIC_PRESET_NAMES.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </Field>
          ))}
          {orphans.length > 0 && (
            <p className="small muted" style={{ margin: 0 }}>
              {orphans.length} saved choice{orphans.length === 1 ? '' : 's'} belong to games you removed; they do nothing.
            </p>
          )}
        </div>
      )}
    </Card>
  )
}
