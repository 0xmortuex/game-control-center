import { useMemo, useState, type ReactNode } from 'react'
import { Keyboard, Mic, Search } from 'lucide-react'
import type { SoundsSnapshot } from '../../../../shared/sounds'
import { invoke } from '../../api'
import { Button, Card, Field, HotkeyInput, Notice } from '../../components/ui'
import { useQuickState } from '../../hooks'
import { useT } from '../../i18n'
import { SoundHotkeysCard, useSoundSettings } from '../Sounds/Outputs'

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

/**
 * Every audio hotkey in one list: the sound hotkeys and their switches, the microphone's
 * start/stop key, and each sound and category key with the reason when one is not active.
 * A key another action already uses, or Windows reserves, is refused with the reason (the main
 * process checks; the message comes back as the error).
 */
export function HotkeysTab({ sounds, onSounds, run }: { sounds: SoundsSnapshot; onSounds: (s: SoundsSnapshot) => void; run: Run }): ReactNode {
  const t = useT()
  const save = useSoundSettings(onSounds, run)
  const quick = useQuickState()
  const [query, setQuery] = useState('')
  const [onlyKeyed, setOnlyKeyed] = useState(false)
  const file = sounds.file
  const q = query.trim().toLowerCase()
  const shown = useMemo(
    () => file.sounds.filter((s) => (!onlyKeyed || s.hotkey !== null) && (q === '' || s.name.toLowerCase().includes(q))),
    [file.sounds, onlyKeyed, q]
  )
  const micKey = quick.state?.file.hotkeys['mic'] ?? null
  const micProblem = quick.state?.problems['mic'] ?? null

  const setSound = (id: string, hotkey: string | null): void => {
    void run(t('audio.hotkeys.soundRun'), () => invoke('sounds:update', id, { hotkey })).then((n) => n && onSounds(n))
  }
  const setCategory = (id: string, patch: { nextHotkey: string | null } | { randomHotkey: string | null }): void => {
    void run(t('audio.hotkeys.categoryRun'), () => invoke('sounds:categoryUpdate', id, patch)).then((n) => n && onSounds(n))
  }

  return (
    <div className="stack" style={{ gap: 16 }}>
      <SoundHotkeysCard snap={sounds} save={save} />

      <Card title={t('audio.hotkeys.micTitle')} icon={Mic}>
        {quick.error && <Notice tone="danger">{t('audio.hotkeys.quickError', { error: quick.error })}</Notice>}
        <Field label={t('audio.hotkeys.micField')} hint={t('audio.hotkeys.micHint')}>
          <div className="row" style={{ gap: 8 }}>
            <div style={{ flex: 1 }}>
              <HotkeyInput
                label={t('audio.hotkeys.micInput')}
                value={micKey ?? ''}
                emptyText={t('audio.hotkeys.empty')}
                onChange={(a) => void run(t('audio.hotkeys.saveRun'), () => invoke('quick:setHotkey', 'mic', a))}
              />
            </div>
            <Button size="small" variant="ghost" disabled={micKey === null} onClick={() => void run(t('audio.hotkeys.clearRun'), () => invoke('quick:setHotkey', 'mic', null))}>
              {t('audio.hotkeys.clear')}
            </Button>
          </div>
        </Field>
        {micProblem && micKey !== null && (
          <div style={{ marginTop: 10 }}>
            <Notice tone="warn" title={t('audio.hotkeys.notActive')}>
              {micProblem}
            </Notice>
          </div>
        )}
      </Card>

      {file.categories.length > 0 && (
        <Card title={t('audio.hotkeys.categoryTitle')} icon={Keyboard}>
          <div className="audio-keylist">
            {file.categories.map((c) => (
              <div key={c.id} className="stack tight" style={{ padding: '6px 0' }}>
                <strong>{c.name}</strong>
                <div className="grid cols-2">
                  <Field label={t('audio.hotkeys.playNext')}>
                    <div className="row" style={{ gap: 6 }}>
                      <div style={{ flex: 1 }}>
                        <HotkeyInput value={c.nextHotkey ?? t('audio.hotkeys.none')} label={t('audio.hotkeys.playNextInput', { name: c.name })} onChange={(a) => setCategory(c.id, { nextHotkey: a })} />
                      </div>
                      <Button size="small" variant="ghost" disabled={c.nextHotkey === null} onClick={() => setCategory(c.id, { nextHotkey: null })}>
                        {t('audio.hotkeys.clear')}
                      </Button>
                    </div>
                  </Field>
                  <Field label={t('audio.hotkeys.playRandom')}>
                    <div className="row" style={{ gap: 6 }}>
                      <div style={{ flex: 1 }}>
                        <HotkeyInput value={c.randomHotkey ?? t('audio.hotkeys.none')} label={t('audio.hotkeys.playRandomInput', { name: c.name })} onChange={(a) => setCategory(c.id, { randomHotkey: a })} />
                      </div>
                      <Button size="small" variant="ghost" disabled={c.randomHotkey === null} onClick={() => setCategory(c.id, { randomHotkey: null })}>
                        {t('audio.hotkeys.clear')}
                      </Button>
                    </div>
                  </Field>
                </div>
                {[`category-next:${c.id}`, `category-random:${c.id}`].map((k) =>
                  sounds.hotkeyProblems[k] && sounds.hotkeysActive ? (
                    <span key={k} className="small" style={{ color: 'var(--warn)' }}>
                      {sounds.hotkeyProblems[k]}
                    </span>
                  ) : null
                )}
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card title={t('audio.hotkeys.perSoundTitle')} icon={Keyboard}>
        <div className="row" style={{ gap: 12, flexWrap: 'wrap', marginBottom: 8 }}>
          <div className="lib-search" style={{ flex: '1 1 180px', maxWidth: 320 }}>
            <Search size={16} aria-hidden="true" />
            <input className="input" type="search" role="searchbox" aria-label={t('audio.hotkeys.search')} placeholder={t('audio.hotkeys.search')} value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <label className="row small" style={{ gap: 6 }}>
            <input type="checkbox" checked={onlyKeyed} onChange={(e) => setOnlyKeyed(e.target.checked)} />
            {t('audio.hotkeys.onlyKeyed')}
          </label>
        </div>
        {file.sounds.length === 0 ? (
          <p className="small muted" style={{ margin: 0 }}>
            {t('audio.hotkeys.noSounds')}
          </p>
        ) : shown.length === 0 ? (
          <p className="small muted" style={{ margin: 0 }}>
            {t('audio.hotkeys.noMatch')}
          </p>
        ) : (
          <div className="audio-keylist">
            {shown.map((s) => {
              const problem = sounds.hotkeyProblems[`sound:${s.id}`] ?? null
              return (
                <div key={s.id} className="audio-keyrow">
                  <span>{s.name}</span>
                  <HotkeyInput value={s.hotkey ?? t('audio.hotkeys.none')} label={t('audio.hotkeys.soundInput', { name: s.name })} onChange={(a) => setSound(s.id, a)} />
                  <Button size="small" variant="ghost" disabled={s.hotkey === null} onClick={() => setSound(s.id, null)}>
                    {t('audio.hotkeys.clear')}
                  </Button>
                  {problem && s.hotkey !== null && sounds.hotkeysActive && (
                    <span className="small" style={{ gridColumn: '1 / -1', color: 'var(--warn)' }}>
                      {problem}
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </Card>
    </div>
  )
}
