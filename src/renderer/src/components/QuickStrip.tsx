import type { ReactNode } from 'react'
import { buildQuickActions, quickBypassProfile, type QuickActionView } from '../../../shared/quick-actions'
import { invoke } from '../api'
import { pretty } from '../format'
import { useQuickState } from '../hooks'
import { useApp } from '../state'
import { AsyncButton, Badge } from './ui'
import './QuickStrip.css'

function HotkeyNote({ v }: { v: QuickActionView['hotkey'] }): ReactNode {
  const where = v.where === 'sounds' ? 'Audio > Hotkeys' : 'Settings > Hotkeys'
  if (v.accelerator === null) {
    return <span className="quick-key faint small">No hotkey ({where})</span>
  }
  return (
    <span className="quick-key faint small">
      Hotkey <span className="mono">{pretty(v.accelerator)}</span>
    </span>
  )
}

/**
 * The quick actions: one compact strip of what the app already does, each with its state, a button
 * and its hotkey. The buttons call the same code as the pages, the tray and the hotkeys.
 */
export function QuickStrip(): ReactNode {
  const { data, status, run } = useApp()
  const { state, error } = useQuickState()
  if (error) {
    return (
      <p className="quick-error" role="alert">
        Quick actions could not load: {error}
      </p>
    )
  }
  if (!state) return null
  const views = buildQuickActions({ status, data, state })
  const profile = quickBypassProfile(data, state.file)
  const bypassRunning = status.bypass.state === 'running'
  return (
    <section className="quick-strip" aria-label="Quick actions">
      {state.loadError && (
        <p className="quick-error" role="alert">
          {state.loadError}{' '}
          <AsyncButton size="small" onRun={() => run('Quick actions', () => invoke('quick:resetBroken'), 'Started a fresh quick.json; the old file was kept as a copy.')}>
            Keep a copy and start fresh
          </AsyncButton>
        </p>
      )}
      <ul className="quick-list">
        {views.map((v) => (
          <li key={v.id} className="quick-item" data-on={v.on === null ? undefined : String(v.on)}>
            <div className="quick-head">
              <span className="quick-label">{v.label}</span>
              {v.on === null ? <Badge>{v.stateText}</Badge> : <Badge tone={v.on ? 'ok' : 'default'}>{v.stateText}</Badge>}
            </div>
            {v.id === 'bypass' && !bypassRunning && data.bypassProfiles.length > 1 && (
              <select
                className="input quick-select"
                aria-label="Bypass profile the quick Start uses"
                value={profile?.id ?? ''}
                onChange={(e) => void run('Quick actions', () => invoke('quick:setBypassProfile', e.target.value || null))}
              >
                {data.bypassProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
            <div className="quick-foot">
              <AsyncButton
                size="small"
                variant={v.on === true && v.id === 'bypass' ? 'danger' : 'default'}
                disabled={!v.available}
                title={v.unavailableReason ?? undefined}
                onRun={() => run(v.label, () => invoke('quick:run', v.id))}
              >
                {v.verb}
              </AsyncButton>
              <HotkeyNote v={v.hotkey} />
            </div>
            {!v.available && v.unavailableReason && <p className="quick-why faint small">{v.unavailableReason}</p>}
            {v.hotkey.problem && <p className="quick-problem small">Hotkey not active: {v.hotkey.problem}</p>}
          </li>
        ))}
      </ul>
    </section>
  )
}
