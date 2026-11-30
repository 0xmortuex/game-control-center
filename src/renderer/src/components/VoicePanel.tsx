import type { ReactNode } from 'react'
import { Mic } from 'lucide-react'
import { MAX_THRESHOLD, MIN_THRESHOLD, PUSH_LISTEN_SECONDS, WAKE_PHRASES, type VoicePatch, type VoiceState } from '../../../shared/voice'
import { invoke } from '../api'
import { useVoiceState } from '../hooks'
import { useI18n, useT } from '../i18n'
import { useApp } from '../state'
import { Badge, Button, Card, Field, HotkeyInput, Notice, Segmented, SwitchRow } from './ui'
import { DependencyCard } from './DependencyCard' // deps

/** The shown-everywhere "microphone is open" mark (title bar). */
export function VoiceListeningBadge(): ReactNode {
  const { state } = useVoiceState()
  const t = useT()
  if (!state?.listening) return null
  return (
    <span className="badge danger" role="status" aria-live="polite">
      <Mic size={12} aria-hidden="true" /> {t('assist.vp.listeningBadge')}
    </span>
  )
}

const OUTCOME_KEY = {
  done: 'assist.vp.outcome.done',
  failed: 'assist.vp.outcome.failed',
  'low-confidence': 'assist.vp.outcome.lowConfidence',
  unknown: 'assist.vp.outcome.unknown',
  refused: 'assist.vp.outcome.refused'
} as const satisfies Record<VoiceState['log'][number]['outcome'], string>

export function VoicePanel(): ReactNode {
  const { run } = useApp()
  const { t, fmt } = useI18n()
  const { state, error } = useVoiceState()
  if (error) return <Notice tone="danger">{t('assist.vp.loadError', { error })}</Notice>
  if (!state) return null
  const f = state.file
  const set = (patch: VoicePatch): void => void run(t('assist.vp.title'), () => invoke('voice:set', patch))
  return (
    <Card
      title={t('assist.vp.title')}
      icon={Mic}
      className="span-all"
      actions={state.listening ? <Badge tone="danger" live>{t('assist.vp.micOpen')}</Badge> : <Badge>{f.enabled ? t('assist.vp.onNotListening') : t('assist.vp.off')}</Badge>}
    >
      <div className="stack">
        {state.loadError && (
          <Notice tone="danger">
            {state.loadError}{' '}
            <Button size="small" onClick={() => void run(t('assist.vp.resetRun'), () => invoke('voice:resetBroken'))}>
              {t('assist.vp.startOver')}
            </Button>
          </Notice>
        )}
        <p className="muted small" style={{ margin: 0 }}>
          {t('assist.vp.intro')}
        </p>
        {state.simulated && <Notice tone="warn">{t('assist.vp.simulated')}</Notice>}
        {state.unavailable && <Notice tone="danger">{state.unavailable}</Notice>}
        {state.unavailable && !state.safeMode && !state.simulated && <DependencyCard id="speech" /> /* deps */}
        {state.safeMode && !state.simulated && <Notice tone="info">{t('assist.vp.safeMode')}</Notice>}
        <SwitchRow
          title={t('assist.vp.title')}
          desc={t('assist.vp.switchDesc')}
          checked={f.enabled}
          disabled={state.safeMode && !state.simulated}
          onChange={(enabled) => set({ enabled })}
        />
        {f.enabled && (
          <>
            <Field label={t('assist.vp.howStart')}>
              <Segmented
                label={t('assist.vp.mode')}
                value={f.mode}
                options={[
                  { value: 'push', label: t('assist.vp.modePush') },
                  { value: 'wake', label: t('assist.vp.modeWake') }
                ]}
                onChange={(mode) => set({ mode })}
              />
            </Field>
            {f.mode === 'push' ? (
              <>
                <Field label={t('assist.vp.pushKey')} hint={t('assist.vp.pushHint', { seconds: PUSH_LISTEN_SECONDS })}>
                  <div className="row">
                    <div style={{ flex: 1 }}>
                      <HotkeyInput label={t('assist.vp.pushKey')} value={f.pushKey ?? ''} emptyText={t('assist.vp.noKey')} onChange={(a) => void run(t('assist.vp.saveKey'), () => invoke('voice:setKey', a))} />
                    </div>
                    {f.pushKey !== null && (
                      <Button variant="ghost" size="small" onClick={() => void run(t('assist.vp.clearKey'), () => invoke('voice:setKey', null))}>
                        {t('assist.vp.clear')}
                      </Button>
                    )}
                    <Button size="small" icon={Mic} disabled={state.listening ? false : state.unavailable !== null} onClick={() => void run(t('assist.vp.listenRun'), () => invoke('voice:listen'))}>
                      {state.listening ? t('assist.vp.stopListening') : t('assist.vp.listenNow')}
                    </Button>
                  </div>
                </Field>
                {state.keyProblem && f.pushKey !== null && <Notice tone="warn">{state.keyProblem}</Notice>}
              </>
            ) : (
              <Field label={t('assist.vp.modeWake')} hint={t('assist.vp.wakeHint')}>
                <Segmented
                  label={t('assist.vp.modeWake')}
                  value={f.wakePhrase}
                  options={WAKE_PHRASES.map((p) => ({ value: p, label: p }))}
                  onChange={(wakePhrase) => set({ wakePhrase })}
                />
              </Field>
            )}
            <Field label={t('assist.vp.sureness', { pct: fmt.percent(f.threshold * 100) })} hint={t('assist.vp.surenessHint')}>
              <input
                type="range"
                aria-label={t('assist.vp.surenessAria')}
                min={MIN_THRESHOLD}
                max={MAX_THRESHOLD}
                step={0.05}
                value={f.threshold}
                onChange={(e) => set({ threshold: Number(e.target.value) })}
              />
            </Field>
          </>
        )}
        <Field label={t('assist.vp.canSay')} hint={t('assist.vp.canSayHint')}>
          <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
            {state.commands.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </Field>
        <Field label={t('assist.vp.heard')}>
          {state.log.length === 0 ? (
            <span className="faint small">{t('assist.vp.nothingHeard')}</span>
          ) : (
            <ul className="small" aria-label={t('assist.vp.heard')} style={{ margin: 0, paddingLeft: 18 }}>
              {state.log.map((l, i) => (
                <li key={`${l.at}-${i}`}>
                  <strong>{t(OUTCOME_KEY[l.outcome])}</strong>
                  {l.heard ? ` ${t('assist.vp.heardText', { text: l.heard })}` : ''}
                  {l.confidence !== null ? ` (${fmt.percent(l.confidence * 100)})` : ''} {l.message}

                </li>
              ))}
            </ul>
          )}
        </Field>
      </div>
    </Card>
  )
}
