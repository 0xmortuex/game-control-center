// wifi: begin
import { useEffect, useState, type ReactNode } from 'react'
import { Radio, Wifi } from 'lucide-react'
import type { WifiSnapshot } from '../../../../shared/wifi'
import { powerSavingText } from '../../../../shared/wifi'
import { errorMessage, invoke } from '../../api'
import { Badge, Button, Card, Notice } from '../../components/ui'
import { useNetqSnapshot } from './useNetq'
import './netq.css'

const POLL_MS = 5000

function Spark({ snap }: { snap: WifiSnapshot }): ReactNode {
  const pts = snap.series
  if (pts.length < 2) return null
  const w = 360
  const h = 60
  const step = w / (pts.length - 1)
  const path = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)},${(h - (p.signal / 100) * h).toFixed(1)}`).join(' ')
  return (
    <svg className="wifi-spark" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`Wi-Fi signal over the last ${pts.length} readings, now ${pts[pts.length - 1]?.signal}%`}>
      <path d={path} fill="none" stroke="currentColor" strokeWidth="2" />
    </svg>
  )
}

export function WifiTab({ onOpenQuality, onOpenDoctor }: { onOpenQuality: () => void; onOpenDoctor: () => void }): ReactNode {
  // Subscribing keeps the one measuring loop running while this tab is open; the reader rides on it.
  useNetqSnapshot()
  const [snap, setSnap] = useState<WifiSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    const load = (): void => {
      invoke('netq:wifi').then(
        (s) => alive && (setSnap(s), setError(null)),
        (e: unknown) => alive && setError(errorMessage(e))
      )
    }
    load()
    const t = setInterval(load, POLL_MS)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [])

  if (error) return <Notice tone="danger">{error}</Notice>
  if (!snap) return <p className="muted">Loading...</p>

  if (snap.state === 'wired') {
    return (
      <Notice tone="info" title={snap.headline}>
        {snap.detail}
      </Notice>
    )
  }
  if (snap.state === 'unreadable' || snap.state === 'error') {
    return (
      <Notice tone="warn" title={snap.headline}>
        {snap.detail}
      </Notice>
    )
  }
  if (snap.state === 'waiting' || !snap.current) {
    return (
      <Notice tone="info" title={snap.headline}>
        {snap.detail}
      </Notice>
    )
  }
  const c = snap.current
  const corrTone = snap.correlation.status === 'lines-up' ? 'warn' : snap.correlation.status === 'no-link' ? 'ok' : 'info'
  return (
    <div className="stack">
      <Card title="Your Wi-Fi link" icon={Wifi} actions={<span className="faint small mono">network {c.ssidMask} - access point {c.bssidMask}</span>}>
        <div className="stack">
          <p className="small">{snap.headline}</p>
          <div className="stat-row">
            <div className="stat">
              <span className="label">Signal</span>
              <span className="value">{c.signalPercent}%</span>
            </div>
            <div className="stat">
              <span className="label">About</span>
              <span className="value">{snap.rssiDbm} dBm</span>
            </div>
            <div className="stat">
              <span className="label">Band / channel</span>
              <span className="value">
                {c.band ?? '?'} GHz / {c.channel}
              </span>
            </div>
            <div className="stat">
              <span className="label">Link speed</span>
              <span className="value">
                {c.rxMbps} / {c.txMbps} Mbps
              </span>
            </div>
            {snap.trend && (
              <div className="stat">
                <span className="label">Signal range</span>
                <span className="value">
                  {snap.trend.signalMin}-{snap.trend.signalMax}%
                </span>
              </div>
            )}
          </div>
          <Spark snap={snap} />
          <p className="faint small">
            {c.radio ? `${c.radio}. ` : ''}Access point switches seen: {snap.roams.length}. {snap.measuring ? 'Reading every 5 seconds while this tab is open.' : 'Not reading right now.'}
          </p>
        </div>
      </Card>

      <Card title="Do your lag spikes come from Wi-Fi?" icon={Radio}>
        <Notice tone={corrTone}>{snap.correlation.text}</Notice>
      </Card>

      <div className="grid cols-2">
        <Card title="Channel crowding">
          {snap.congestion ? (
            <div className="stack">
              <Badge tone={snap.congestion.level === 'high' ? 'danger' : snap.congestion.level === 'moderate' ? 'warn' : 'ok'}>
                {snap.congestion.level === 'low' ? 'Quiet' : snap.congestion.level === 'moderate' ? 'Busy' : 'Crowded'} (score {snap.congestion.score})
              </Badge>
              <p className="small muted">
                Other networks on your channel: {snap.congestion.sameChannel}. On overlapping channels: {snap.congestion.overlapping}. Other access points on this band: {snap.congestion.onBand}.
              </p>
            </div>
          ) : (
            <p className="small muted">{snap.congestionNote}</p>
          )}
        </Card>
        <Card title="Adapter power saving">
          {snap.powerSaving ? (
            <p className="small">
              Windows power plan, Wi-Fi power saving mode: plugged in {powerSavingText(snap.powerSaving.ac)}, on battery {powerSavingText(snap.powerSaving.dc)}.
            </p>
          ) : (
            <p className="small muted">{snap.powerSavingNote}</p>
          )}
        </Card>
      </div>

      {snap.recommendations.length > 0 && (
        <Card title="What to do">
          <ul className="stack">
            {snap.recommendations.map((r) => (
              <li key={r.id} className="small">
                {r.text}{' '}
                {r.link === 'quality' && (
                  <Button size="small" variant="ghost" onClick={onOpenQuality}>
                    Open the Quality monitor
                  </Button>
                )}
                {r.link === 'doctor' && (
                  <Button size="small" variant="ghost" onClick={onOpenDoctor}>
                    Open the Doctor
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <p className="faint small">{snap.limits} Network names and addresses are shown only as short masks.</p>
    </div>
  )
}
// wifi: end
