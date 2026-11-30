import { useEffect, useState, type ReactNode } from 'react'
import { Power } from 'lucide-react'
import type { ZapretOverview } from '../../../../shared/zapret'
import { BYPASS_TASK_NAME } from '../../../../shared/zapret'
import { invoke } from '../../api'
import { useApp } from '../../state'
import { useT } from '../../i18n'
import { AsyncButton, Badge, Card, Field, Notice } from '../../components/ui'
import { describeAutostart } from './logic'

export function Autostart({ overview, reload }: { overview: ZapretOverview | null; reload: () => Promise<void> }): ReactNode {
  const { data, status, run } = useApp()
  const t = useT()
  const [profileId, setProfileId] = useState<string>('')

  const current = overview?.autostart ?? null
  useEffect(() => {
    setProfileId((cur) => cur || current?.profileId || data.bypassProfiles[0]?.id || '')
  }, [current?.profileId, data.bypassProfiles])

  const chosen = data.bypassProfiles.find((p) => p.id === (current?.profileId ?? profileId))
  const view = describeAutostart(current, status.helper.state, chosen?.name ?? null, t)
  const on = current?.registered === true

  return (
    <div className="stack">
      <Card
        title={t('bypass.autostart.title')}
        icon={Power}
        actions={<Badge tone={view.tone === 'ok' ? 'ok' : view.tone === 'warn' ? 'warn' : 'default'}>{on ? t('bypass.autostart.on') : current?.registered === false ? t('bypass.autostart.off') : t('bypass.autostart.unknown')}</Badge>}
      >
        <div className="stack">
          <p style={{ margin: 0 }}>{view.headline}</p>
          {current?.detail && <p className="faint small" style={{ margin: 0 }}>{current.detail}</p>}
          <Field label={t('bypass.autostart.profile')} htmlFor="as-profile" hint={t('bypass.autostart.profileHint', { task: BYPASS_TASK_NAME })}>
            <select id="as-profile" className="input" value={on ? (current?.profileId ?? profileId) : profileId} disabled={on} onChange={(e) => setProfileId(e.target.value)}>
              {data.bypassProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          {view.blockedReason && (
            <Notice tone="warn" title={t('bypass.autostart.notAvailable')}>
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
                    t('bypass.autostart.turnOffRun'),
                    async () => {
                      await invoke('zapret:autostartSet', false, null)
                      await reload()
                    },
                    t('bypass.autostart.turnedOff')
                  )
                }
              >
                {t('bypass.autostart.turnOff')}
              </AsyncButton>
            ) : (
              <AsyncButton
                variant="primary"
                disabled={!view.canToggle || profileId === ''}
                onRun={() =>
                  run(
                    t('bypass.autostart.turnOnRun'),
                    async () => {
                      await invoke('zapret:autostartSet', true, profileId)
                      await reload()
                    },
                    t('bypass.autostart.turnedOn')
                  )
                }
              >
                {t('bypass.autostart.turnOn')}
              </AsyncButton>
            )}
          </div>
          <p className="faint small" style={{ margin: 0 }}>
            {t('bypass.autostart.promptNote')}
          </p>
        </div>
      </Card>

      <Notice tone="info" title={t('bypass.autostart.howTitle')}>
        {t('bypass.autostart.howText')}
      </Notice>
      <Notice tone="info" title={t('bypass.autostart.robloxTitle')}>
        {t('bypass.autostart.robloxText')}
      </Notice>
      {overview && overview.bundle.record && !overview.bundle.settingsPointsHere && (
        <Notice tone="warn" title={t('bypass.autostart.importFirstTitle')}>
          {t('bypass.autostart.importFirstText')}
        </Notice>
      )}
    </div>
  )
}
