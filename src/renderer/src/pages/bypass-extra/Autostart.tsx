import { useEffect, useState, type ReactNode } from 'react'
import { Power } from 'lucide-react'
import type { ZapretOverview } from '../../../../shared/zapret'
import { BYPASS_TASK_NAME } from '../../../../shared/zapret'
import { invoke } from '../../api'
import { useApp } from '../../state'
import { AsyncButton, Badge, Card, Field, Notice } from '../../components/ui'
import { describeAutostart } from './logic'

export function Autostart({ overview, reload }: { overview: ZapretOverview | null; reload: () => Promise<void> }): ReactNode {
  const { data, status, run } = useApp()
  const [profileId, setProfileId] = useState<string>('')

  const current = overview?.autostart ?? null
  useEffect(() => {
    setProfileId((cur) => cur || current?.profileId || data.bypassProfiles[0]?.id || '')
  }, [current?.profileId, data.bypassProfiles])

  const chosen = data.bypassProfiles.find((p) => p.id === (current?.profileId ?? profileId))
  const view = describeAutostart(current, status.helper.state, chosen?.name ?? null)
  const on = current?.registered === true

  return (
    <div className="stack">
      <Card
        title="Start the bypass at sign-in"
        icon={Power}
        actions={<Badge tone={view.tone === 'ok' ? 'ok' : view.tone === 'warn' ? 'warn' : 'default'}>{on ? 'On' : current?.registered === false ? 'Off' : 'Unknown'}</Badge>}
      >
        <div className="stack">
          <p style={{ margin: 0 }}>{view.headline}</p>
          {current?.detail && <p className="faint small" style={{ margin: 0 }}>{current.detail}</p>}
          <Field label="Profile to start" htmlFor="as-profile" hint={`Windows runs this app's helper when you sign in (task "${BYPASS_TASK_NAME}", highest privileges). The profile's arguments are checked again against the allow-list at that moment.`}>
            <select id="as-profile" className="input" value={on ? (current?.profileId ?? profileId) : profileId} disabled={on} onChange={(e) => setProfileId(e.target.value)}>
              {data.bypassProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          {view.blockedReason && (
            <Notice tone="warn" title="Not available right now">
              {view.blockedReason}
            </Notice>
          )}
          <div className="btn-row">
            {on ? (
              <AsyncButton
                variant="danger"
                disabled={!view.canToggle}
                onRun={() =>
                  run(
                    'Turn off autostart',
                    async () => {
                      await invoke('zapret:autostartSet', false, null)
                      await reload()
                    },
                    'Autostart turned off'
                  )
                }
              >
                Turn off
              </AsyncButton>
            ) : (
              <AsyncButton
                variant="primary"
                disabled={!view.canToggle || profileId === ''}
                onRun={() =>
                  run(
                    'Turn on autostart',
                    async () => {
                      await invoke('zapret:autostartSet', true, profileId)
                      await reload()
                    },
                    'Autostart turned on'
                  )
                }
              >
                Turn on
              </AsyncButton>
            )}
          </div>
          <p className="faint small" style={{ margin: 0 }}>
            One Windows admin prompt may appear the first time the helper starts; turning this on or off does not ask again while the helper is connected.
          </p>
        </div>
      </Card>

      <Notice tone="info" title="How the sign-in start behaves">
        The task starts winws through the helper without opening the app, and the helper stays alive as winws's owner (a second winws is never started). Because of that, the app shows it as "running outside the app" and its Stop button cannot stop it: turn autostart off and sign out, or end the task in Task Scheduler.
      </Notice>
      <Notice tone="info" title="Only need it for Roblox?">
        Leave sign-in start off and start the Roblox profile yourself when you play. Check the Hostlists tab: a Roblox list that holds Discord can break Discord screen sharing.
      </Notice>
      {overview && overview.bundle.record && !overview.bundle.settingsPointsHere && (
        <Notice tone="warn" title="Import first, then set up the helper again">
          The helper pins the Zapret folder it was set up with. Import into the app, then use "Set up admin helper again" so the sign-in start uses the app's copy.
        </Notice>
      )}
    </div>
  )
}
