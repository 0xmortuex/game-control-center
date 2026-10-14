import type { ReactNode } from 'react'
import { QUICK_OWN_IDS, type QuickOwnId } from '../../../shared/quick-actions'
import { invoke } from '../api'
import { pretty } from '../format'
import { useQuickState } from '../hooks'
import { useApp } from '../state'
import { Button, Field, HotkeyInput, Notice } from './ui'

const TITLES: Record<QuickOwnId, string> = {
  bypass: 'Bypass start / stop',
  'boost-restore': 'Restore boost now',
  mic: 'Microphone start / stop'
}

/**
 * The quick-action hotkeys that are new (the overlay, gamma, crosshair and Stop-all-sounds
 * hotkeys keep their own settings). Each says why it is not active, and a key another action
 * already uses, or Windows reserves, is refused with the reason.
 */
export function QuickHotkeys(): ReactNode {
  const { run } = useApp()
  const { state, error } = useQuickState()
  if (error) return <Notice tone="danger">Quick action hotkeys could not load: {error}</Notice>
  if (!state) return null
  return (
    <>
      {state.loadError && <Notice tone="danger">{state.loadError}</Notice>}
      {QUICK_OWN_IDS.map((id) => {
        const accel = state.file.hotkeys[id]
        const problem = state.problems[id]
        return (
          <div key={id} className="stack tight">
            <Field label={TITLES[id]} hint={id === 'mic' && state.mic === null ? 'The microphone service is not running.' : id === 'mic' && !state.mic?.engineFound ? 'The microphone engine was not found, so this action is hidden until it is.' : undefined}>
              <div className="row">
                <div style={{ flex: 1 }}>
                  <HotkeyInput
                    label={`${TITLES[id]} hotkey`}
                    value={accel ?? ''}
                    emptyText="No hotkey (click to set)"
                    onChange={(a) => void run('Save hotkey', () => invoke('quick:setHotkey', id, a))}
                  />
                </div>
                {accel !== null && (
                  <Button variant="ghost" size="small" onClick={() => void run('Clear hotkey', () => invoke('quick:setHotkey', id, null))}>
                    Clear
                  </Button>
                )}
              </div>
            </Field>
            {problem && accel !== null && <Notice tone="warn">{problem}</Notice>}
          </div>
        )
      })}
      <p className="faint small" style={{ margin: 0 }}>
        Stop all sounds has its own hotkey on the Audio page (Hotkeys tab)
        {state.sounds?.stopAllHotkey ? ` (now ${pretty(state.sounds.stopAllHotkey)})` : ''}. Keys Windows or every program owns (Alt+F4, Ctrl+C, anything with the Windows key) are refused.
      </p>
    </>
  )
}
