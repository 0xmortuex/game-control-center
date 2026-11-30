// wifi: begin
import { useEffect, useState, type ReactNode } from 'react'
import { Radio, Wifi } from 'lucide-react'
import type { WifiSnapshot } from '../../../../shared/wifi'
import { powerSavingText } from '../../../../shared/wifi'
import { errorMessage, invoke } from '../../api'
import { Badge, Button, Card, Notice } from '../../components/ui'
import { useI18n } from '../../i18n'
import { useNetqSnapshot } from './useNetq'
import './netq.css'

const POLL_MS = 5000

function Spark({ snap }: { snap: WifiSnapshot }): ReactNode {
  const { t, fmt } = useI18n()
  const pts = snap.series
  if (pts.length < 2) return null
  const w = 360
  const h = 60
  const step = w / (pts.length - 1)
  const path = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)},${(h - (p.signal / 100) * h).toFixed(1)}`).join(' ')
  return (
    <svg className="wifi-spark" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={t('network.wifi.sparkAria', { count: pts.length, signal: fmt.percent(pts[pts.length - 1]?.signal ?? 0) })}>
      <path d={path} fill="none" stroke="currentColor" strokeWidth="2" />
    </svg>
  )
}

export function WifiTab({ onOpenQuality, onOpenDoctor }: { onOpenQuality: () => void; onOpenDoctor: () => void }): ReactNode {
  // Subscribing keeps the one measuring loop running while this tab is open; the reader rides on it.
  useNetqSnapshot()
  const { t, fmt } = useI18n()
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
    const timer = setInterval(load, POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [])

  if (error) return <Notice tone="danger">{error}</Notice>
  if (!snap) return <p className="muted">{t('network.wifi.loading')}</p>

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
      <Card title={t('network.wifi.linkTitle')} icon={Wifi} actions={<span className="faint small mono">{t('network.wifi.masks', { ssid: c.ssidMask, bssid: c.bssidMask })}</span>}>
        <div className="stack">
          <p className="small">{snap.headline}</p>
          <div className="stat-row">
            <div className="stat">
              <span className="label">{t('network.wifi.signal')}</span>
              <span className="value">{fmt.percent(c.signalPercent)}</span>
            </div>
            <div className="stat">
              <span className="label">{t('network.wifi.about')}</span>
              <span className="value">{t('network.wifi.dbm', { value: snap.rssiDbm ?? '?' })}</span>
            </div>
            <div className="stat">
              <span className="label">{t('network.wifi.bandChannel')}</span>
              <span className="value">{t('network.wifi.bandChannelValue', { band: c.band ?? '?', channel: c.channel })}</span>
            </div>
            <div className="stat">
              <span className="label">{t('network.wifi.linkSpeed')}</span>
              <span className="value">{t('network.wifi.linkSpeedValue', { rx: fmt.number(c.rxMbps), tx: fmt.number(c.txMbps) })}</span>
            </div>
            {snap.trend && (
              <div className="stat">
                <span className="label">{t('network.wifi.signalRange')}</span>
                <span className="value">{t('network.wifi.rangeValue', { min: snap.trend.signalMin, max: snap.trend.signalMax })}</span>
              </div>
            )}
          </div>
          <Spark snap={snap} />
          <p className="faint small">
            {c.radio ? `${c.radio}. ` : ''}
            {t('network.wifi.roams', { count: snap.roams.length })} {snap.measuring ? t('network.wifi.reading') : t('network.wifi.notReading')}
          </p>
        </div>
      </Card>

      <Card title={t('network.wifi.lagTitle')} icon={Radio}>
        <Notice tone={corrTone}>{snap.correlation.text}</Notice>
      </Card>

      <div className="grid cols-2">
        <Card title={t('network.wifi.crowding')}>
          {snap.congestion ? (
            <div className="stack">
              <Badge tone={snap.congestion.level === 'high' ? 'danger' : snap.congestion.level === 'moderate' ? 'warn' : 'ok'}>
                {t('network.wifi.levelScore', { level: t(`network.wifi.level.${snap.congestion.level}`), score: fmt.number(snap.congestion.score) })}
              </Badge>
              <p className="small muted">
                {t('network.wifi.crowdingDetail', { same: snap.congestion.sameChannel, overlapping: snap.congestion.overlapping, band: snap.congestion.onBand })}
              </p>
            </div>
          ) : (
            <p className="small muted">{snap.congestionNote}</p>
          )}
        </Card>
        <Card title={t('network.wifi.powerTitle')}>
          {snap.powerSaving ? (
            <p className="small">{t('network.wifi.powerDetail', { ac: powerSavingText(snap.powerSaving.ac, t), dc: powerSavingText(snap.powerSaving.dc, t) })}</p>
          ) : (
            <p className="small muted">{snap.powerSavingNote}</p>
          )}
        </Card>
      </div>

      {snap.recommendations.length > 0 && (
        <Card title={t('network.wifi.todo')}>
          <ul className="stack">
            {snap.recommendations.map((r) => (
              <li key={r.id} className="small">
                {r.text}{' '}
                {r.link === 'quality' && (
                  <Button size="small" variant="ghost" onClick={onOpenQuality}>
                    {t('network.wifi.openQuality')}
                  </Button>
                )}
                {r.link === 'doctor' && (
                  <Button size="small" variant="ghost" onClick={onOpenDoctor}>
                    {t('network.wifi.openDoctor')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <p className="faint small">
        {snap.limits} {t('network.wifi.masked')}
      </p>
    </div>
  )
}
// wifi: end
