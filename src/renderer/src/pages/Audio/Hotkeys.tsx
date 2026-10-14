import { useMemo, useState, type ReactNode } from 'react'
import { Keyboard, Mic, Search } from 'lucide-react'
import type { SoundsSnapshot } from '../../../../shared/sounds'
import { invoke } from '../../api'
import { Button, Card, Field, HotkeyInput, Notice } from '../../components/ui'
import { useQuickState } from '../../hooks'
import { SoundHotkeysCard, useSoundSettings } from '../Sounds/Outputs'

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

/**
 * Every audio hotkey in one list: the sound hotkeys and their switches, the microphone's
 * start/stop key, and each sound and category key with the reason when one is not active.
 * A key another action already uses, or Windows reserves, is refused with the reason (the main
 * process checks; the message comes back as the error).
 */
export function HotkeysTab({ sounds, onSounds, run }: { sounds: SoundsSnapshot; onSounds: (s: SoundsSnapshot) => void; run: Run }): ReactNode {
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
    void run('Sound hotkey', () => invoke('sounds:update', id, { hotkey })).then((n) => n && onSounds(n))
  }
  const setCategory = (id: string, patch: { nextHotkey: string | null } | { randomHotkey: string | null }): void => {
    void run('Category hotkey', () => invoke('sounds:categoryUpdate', id, patch)).then((n) => n && onSounds(n))
  }

  return (
    <div className="stack" style={{ gap: 16 }}>
      <SoundHotkeysCard snap={sounds} save={save} />

      <Card title="Microphone hotkey" icon={Mic}>
        {quick.error && <Notice tone="danger">Quick action hotkeys could not load: {quick.error}</Notice>}
        <Field label="Microphone start / stop" hint="One key that starts the microphone when it is off and stops it when it is on. It is a switch, not push-to-talk: Windows reports a key press, not a release.">
          <div className="row" style={{ gap: 8 }}>
            <div style={{ flex: 1 }}>
              <HotkeyInput
                label="Microphone start or stop hotkey"
                value={micKey ?? ''}
                emptyText="No hotkey (click to set)"
                onChange={(a) => void run('Save hotkey', () => invoke('quick:setHotkey', 'mic', a))}
              />
            </div>
            <Button size="small" variant="ghost" disabled={micKey === null} onClick={() => void run('Clear hotkey', () => invoke('quick:setHotkey', 'mic', null))}>
              Clear
            </Button>
          </div>
        </Field>
        {micProblem && micKey !== null && (
          <div style={{ marginTop: 10 }}>
            <Notice tone="warn" title="This hotkey is not active">
              {micProblem}
            </Notice>
          </div>
        )}
      </Card>

      {file.categories.length > 0 && (
        <Card title="Category hotkeys" icon={Keyboard}>
          <div className="audio-keylist">
            {file.categories.map((c) => (
              <div key={c.id} className="stack tight" style={{ padding: '6px 0' }}>
                <strong>{c.name}</strong>
                <div className="grid cols-2">
                  <Field label="Play next">
                    <div className="row" style={{ gap: 6 }}>
                      <div style={{ flex: 1 }}>
                        <HotkeyInput value={c.nextHotkey ?? 'None'} label={`${c.name}: play next hotkey`} onChange={(a) => setCategory(c.id, { nextHotkey: a })} />
                      </div>
                      <Button size="small" variant="ghost" disabled={c.nextHotkey === null} onClick={() => setCategory(c.id, { nextHotkey: null })}>
                        Clear
                      </Button>
                    </div>
                  </Field>
                  <Field label="Play random">
                    <div className="row" style={{ gap: 6 }}>
                      <div style={{ flex: 1 }}>
                        <HotkeyInput value={c.randomHotkey ?? 'None'} label={`${c.name}: play random hotkey`} onChange={(a) => setCategory(c.id, { randomHotkey: a })} />
                      </div>
                      <Button size="small" variant="ghost" disabled={c.randomHotkey === null} onClick={() => setCategory(c.id, { randomHotkey: null })}>
                        Clear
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

      <Card title="Hotkey per sound" icon={Keyboard}>
        <div className="row" style={{ gap: 12, flexWrap: 'wrap', marginBottom: 8 }}>
          <div className="lib-search" style={{ flex: '1 1 180px', maxWidth: 320 }}>
            <Search size={16} aria-hidden="true" />
            <input className="input" type="search" role="searchbox" aria-label="Search sounds" placeholder="Search sounds" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <label className="row small" style={{ gap: 6 }}>
            <input type="checkbox" checked={onlyKeyed} onChange={(e) => setOnlyKeyed(e.target.checked)} />
            Only sounds that have a hotkey
          </label>
        </div>
        {file.sounds.length === 0 ? (
          <p className="small muted" style={{ margin: 0 }}>
            No sounds yet. Add some on the Soundboard tab.
          </p>
        ) : shown.length === 0 ? (
          <p className="small muted" style={{ margin: 0 }}>
            No sound matches.
          </p>
        ) : (
          <div className="audio-keylist">
            {shown.map((s) => {
              const problem = sounds.hotkeyProblems[`sound:${s.id}`] ?? null
              return (
                <div key={s.id} className="audio-keyrow">
                  <span>{s.name}</span>
                  <HotkeyInput value={s.hotkey ?? 'None'} label={`Hotkey for ${s.name}`} onChange={(a) => setSound(s.id, a)} />
                  <Button size="small" variant="ghost" disabled={s.hotkey === null} onClick={() => setSound(s.id, null)}>
                    Clear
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
