import { useState, type ReactNode } from 'react'
import { Gauge } from 'lucide-react'
import { LAG_SENSITIVITIES, type LagLive, type LagSettings } from '../../../shared/lag'
import { invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, Modal, Notice, Segmented, SwitchRow } from './ui'
import { useI18n } from '../i18n'
import './lag.css'

/** Settings of the lag detective: on or off, how easily it reports, and clearing what it stored. */
export function LagSettingsCard({ settings, live, incidentCount }: { settings: LagSettings; live: LagLive | null; incidentCount: number }): ReactNode {
  const { t, fmt } = useI18n()
  const ms = (v: number, digits: number): string => fmt.number(v, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false })
  const { run } = useApp()
  const [confirm, setConfirm] = useState(false)
  const save = (patch: Partial<LagSettings>): void => {
    void run(t('blackbox.det.title'), () => invoke('lag:setSettings', { ...settings, ...patch }))
  }
  const cost = live?.overheadMs ?? null
  return (
    <Card title={t('blackbox.det.title')} icon={Gauge}>
      <div className="lag-settings">
        <SwitchRow
          title={t('blackbox.det.explain')}
          desc={t('blackbox.det.explainDesc')}
          checked={settings.enabled}
          onChange={(enabled) => save({ enabled })}
        />
        <div>
          <span className="label" id="lag-sens-label">
            {t('blackbox.det.sensLabel')}
          </span>
          <Segmented
            label={t('blackbox.det.sensAria')}
            value={settings.sensitivity}
            options={LAG_SENSITIVITIES.map((s) => ({ value: s, label: t(`blackbox.sens.${s}`) }))}
            onChange={(sensitivity) => save({ sensitivity })}
          />
          <p className="muted small" style={{ margin: '6px 0 0' }}>
            {t(`blackbox.sensHint.${settings.sensitivity}`)}
          </p>
        </div>
        <p className="faint small" style={{ margin: 0 }}>
          {cost
            ? t('blackbox.det.cost', { avg: ms(cost.avg, 2), max: ms(cost.max, 1) })
            : t('blackbox.det.noCost')}
        </p>
        {live?.problem && (
          <Notice tone="warn" title={t('blackbox.det.missing')}>
            {live.problem}
          </Notice>
        )}
        <div className="btn-row">
          <Button variant="danger" disabled={incidentCount === 0} onClick={() => setConfirm(true)}>
            {t('blackbox.det.clear')}
          </Button>
        </div>
      </div>
      {confirm && (
        <Modal
          title={t('blackbox.det.clearTitle')}
          onClose={() => setConfirm(false)}
          footer={
            <>
              <Button onClick={() => setConfirm(false)}>{t('blackbox.det.keepThem')}</Button>
              <AsyncButton
                variant="danger"
                onRun={() =>
                  run(t('blackbox.det.clear'), async () => {
                    await invoke('lag:clear')
                    setConfirm(false)
                  })
                }
              >
                {t('blackbox.det.delete', { count: incidentCount })}
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>{t('blackbox.det.clearBody')}</p>
        </Modal>
      )}
    </Card>
  )
}

/** "2 lag events this session" for the Overlay page, per running game. */
export function LagLiveBadge({ live }: { live: LagLive | null }): ReactNode {
  const { t } = useI18n()
  if (!live || !live.enabled) {
    return live ? (
      <p className="muted small" style={{ margin: 0 }}>
        {t('blackbox.live.off')}
      </p>
    ) : null
  }
  if (live.games.length === 0) {
    return (
      <p className="muted small" style={{ margin: 0 }}>
        {t('blackbox.live.waiting')}
      </p>
    )
  }
  return (
    <ul className="lag-live" style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 6 }}>
      {live.games.map((g) => (
        <li key={g.gameId} className="lag-badge">
          <Badge tone={g.events > 0 ? 'warn' : 'ok'} live>
            {g.events === 0 ? t('blackbox.live.none') : t('blackbox.live.events', { count: g.events })}
          </Badge>
          <span className="small">
            <strong>{g.gameName}</strong>
            {g.lastHeadline && <span className="muted"> - {t('blackbox.live.last', { headline: g.lastHeadline })}</span>}
          </span>
        </li>
      ))}
    </ul>
  )
}
