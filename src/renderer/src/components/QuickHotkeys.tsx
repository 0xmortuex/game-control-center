import type { ReactNode } from 'react'
import { QUICK_OWN_IDS } from '../../../shared/quick-actions'
import { invoke } from '../api'
import { pretty } from '../format'
import { useQuickState } from '../hooks'
import { useApp } from '../state'
import { useT } from '../i18n'
import { Button, Field, HotkeyInput, Notice } from './ui'

/**
 * The quick-action hotkeys that are new (the overlay, gamma, crosshair and Stop-all-sounds
 * hotkeys keep their own settings). Each says why it is not active, and a key another action
 * already uses, or Windows reserves, is refused with the reason.
 */
export function QuickHotkeys(): ReactNode {
  const { run } = useApp()
  const t = useT()
  const { state, error } = useQuickState()
  if (error) return <Notice tone="danger">{t('dashboard.quickHotkeys.loadFailed', { error })}</Notice>
  if (!state) return null
  return (
    <>
      {state.loadError && <Notice tone="danger">{state.loadError}</Notice>}
      {QUICK_OWN_IDS.map((id) => {
        const accel = state.file.hotkeys[id]
        const problem = state.problems[id]
        const title = t(`dashboard.quickHotkeys.title.${id}`)
        return (
          <div key={id} className="stack tight">
            <Field
              label={title}
              hint={id === 'mic' && state.mic === null ? t('dashboard.quickHotkeys.micOff') : id === 'mic' && !state.mic?.engineFound ? t('dashboard.quickHotkeys.micMissing') : undefined}
            >
              <div className="row">
                <div style={{ flex: 1 }}>
                  <HotkeyInput
                    label={t('dashboard.quickHotkeys.inputLabel', { action: title })}
                    value={accel ?? ''}
                    emptyText={t('dashboard.quickHotkeys.empty')}
                    onChange={(a) => void run(t('dashboard.quickHotkeys.saveRun'), () => invoke('quick:setHotkey', id, a))}
                  />
                </div>
                {accel !== null && (
                  <Button variant="ghost" size="small" onClick={() => void run(t('dashboard.quickHotkeys.clearRun'), () => invoke('quick:setHotkey', id, null))}>
                    {t('dashboard.quickHotkeys.clear')}
                  </Button>
                )}
              </div>
            </Field>
            {problem && accel !== null && <Notice tone="warn">{problem}</Notice>}
          </div>
        )
      })}
      <p className="faint small" style={{ margin: 0 }}>
        {state.sounds?.stopAllHotkey ? t('dashboard.quickHotkeys.noteNow', { keys: pretty(state.sounds.stopAllHotkey) }) : t('dashboard.quickHotkeys.note')}
      </p>
    </>
  )
}
