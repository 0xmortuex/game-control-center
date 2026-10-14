import { useState, type ReactNode } from 'react'
import { Gauge } from 'lucide-react'
import { LAG_SENSITIVITIES, type LagLive, type LagSensitivity, type LagSettings } from '../../../shared/lag'
import { invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, Modal, Notice, Segmented, SwitchRow } from './ui'
import './lag.css'

const SENS_LABEL: Record<LagSensitivity, string> = { low: 'Low', normal: 'Normal', high: 'High' }
const SENS_HINT: Record<LagSensitivity, string> = {
  low: 'Only big events: a frame over 70 ms, a ping over 120 ms, FPS halved for 4 s.',
  normal: 'A frame over 50 ms (and over 3 times usual), a ping over 80 ms, FPS down by 40% for 3 s.',
  high: 'Smaller events too: a frame over 35 ms, a ping over 60 ms, FPS down by 30% for 2 s.'
}

/** Settings of the lag detective: on or off, how easily it reports, and clearing what it stored. */
export function LagSettingsCard({ settings, live, incidentCount }: { settings: LagSettings; live: LagLive | null; incidentCount: number }): ReactNode {
  const { run } = useApp()
  const [confirm, setConfirm] = useState(false)
  const save = (patch: Partial<LagSettings>): void => {
    void run('Lag detective', () => invoke('lag:setSettings', { ...settings, ...patch }))
  }
  const cost = live?.overheadMs ?? null
  return (
    <Card title="Lag detective" icon={Gauge}>
      <div className="lag-settings">
        <SwitchRow
          title="Explain lag while a game runs"
          desc="Keeps the last 90 seconds of CPU, GPU, memory, disk, network, frame time and ping readings in memory. When a long frame, an FPS drop or a ping spike happens it keeps the seconds around it and says what moved. Nothing leaves this PC; only program names are kept."
          checked={settings.enabled}
          onChange={(enabled) => save({ enabled })}
        />
        <div>
          <span className="label" id="lag-sens-label">
            How easily it reports
          </span>
          <Segmented
            label="Lag detective sensitivity"
            value={settings.sensitivity}
            options={LAG_SENSITIVITIES.map((s) => ({ value: s, label: SENS_LABEL[s] }))}
            onChange={(sensitivity) => save({ sensitivity })}
          />
          <p className="muted small" style={{ margin: '6px 0 0' }}>
            {SENS_HINT[settings.sensitivity]}
          </p>
        </div>
        <p className="faint small" style={{ margin: 0 }}>
          {cost
            ? `Cost while a game ran: about ${cost.avg.toFixed(2)} ms of this app's time per second (worst ${cost.max.toFixed(1)} ms), measured. It starts nothing while no game runs.`
            : 'It starts nothing until a game from your list runs. While one runs, the time it takes per second is measured and shown here.'}
        </p>
        {live?.problem && (
          <Notice tone="warn" title="Some readings are missing">
            {live.problem}
          </Notice>
        )}
        <div className="btn-row">
          <Button variant="danger" disabled={incidentCount === 0} onClick={() => setConfirm(true)}>
            Clear incidents
          </Button>
        </div>
      </div>
      {confirm && (
        <Modal
          title="Clear the lag incidents?"
          onClose={() => setConfirm(false)}
          footer={
            <>
              <Button onClick={() => setConfirm(false)}>Keep them</Button>
              <AsyncButton
                variant="danger"
                onRun={() =>
                  run('Clear incidents', async () => {
                    await invoke('lag:clear')
                    setConfirm(false)
                  })
                }
              >
                Delete {incidentCount} {incidentCount === 1 ? 'incident' : 'incidents'}
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>This removes the stored lag incidents from every session. The sessions themselves stay.</p>
        </Modal>
      )}
    </Card>
  )
}

/** "2 lag events this session" for the Overlay page, per running game. */
export function LagLiveBadge({ live }: { live: LagLive | null }): ReactNode {
  if (!live || !live.enabled) {
    return live ? (
      <p className="muted small" style={{ margin: 0 }}>
        The lag detective is off (Sessions page).
      </p>
    ) : null
  }
  if (live.games.length === 0) {
    return (
      <p className="muted small" style={{ margin: 0 }}>
        The lag detective is on. It starts when a game from your list runs.
      </p>
    )
  }
  return (
    <ul className="lag-live" style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 6 }}>
      {live.games.map((g) => (
        <li key={g.gameId} className="lag-badge">
          <Badge tone={g.events > 0 ? 'warn' : 'ok'} live>
            {g.events === 0 ? 'No lag events this session' : `${g.events} lag ${g.events === 1 ? 'event' : 'events'} this session`}
          </Badge>
          <span className="small">
            <strong>{g.gameName}</strong>
            {g.lastHeadline && <span className="muted"> - last: {g.lastHeadline}</span>}
          </span>
        </li>
      ))}
    </ul>
  )
}
