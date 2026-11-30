import { useEffect, useState, type ReactNode } from 'react'
import { Eye, EyeOff, Gauge, Info } from 'lucide-react'
import type { OverlayPosition } from '../../../shared/schemas'
import type { OverlayMetrics } from '../../../shared/types'
import { invoke, on } from '../api'
import { useApp, useNow } from '../state'
import { AsyncButton, Card, Field, HotkeyInput, Notice, PageHead, SwitchRow } from '../components/ui'
import { Term } from '../components/Term'
import { nodeMark, OverlayCard, overlayNotes, withNodes } from '../overlay-view'
import { useI18n } from '../i18n'
import { FpsDiagPanel } from '../components/FpsDiagPanel'
import { FrametimeCard } from '../components/FrametimeCard' // extras
import { LagLiveBadge } from '../components/LagPanels' // lag
import { useLagLive } from '../hooks' // lag
import { ThrottleLive } from '../components/ThrottleCard' // throttle
import '../overlay.css'

/** The corner buttons; each has a name `overlay.corner.<id>`. */
const CORNERS: readonly OverlayPosition[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right']

export function OverlayPage(): ReactNode {
  const { t, fmt } = useI18n()
  const { data, status, run } = useApp()
  const { live: lagLive } = useLagLive() // lag
  const now = useNow()
  const o = data.settings.overlay
  // The live readings the overlay window gets, so this page can say why a value is missing.
  const [live, setLive] = useState<OverlayMetrics | null>(null)
  useEffect(() => on('overlay:metrics', setLive), [])
  const metrics = status.overlay.visible ? live : null
  const notes = overlayNotes(o, metrics, t)
  const save = (patch: Partial<typeof o>): void => {
    void run(t('overlay.page.save'), () => invoke('settings:update', { overlay: { ...o, ...patch } }))
  }
  return (
    <div className="page">
      <PageHead
        title={t('overlay.page.title')}
        sub={t('overlay.page.sub')}
        actions={
          <AsyncButton variant={status.overlay.visible ? 'default' : 'primary'} icon={status.overlay.visible ? EyeOff : Eye} onRun={() => run(t('overlay.page.title'), () => invoke('overlay:toggle'))}>
            {status.overlay.visible ? t('overlay.page.hide') : t('overlay.page.show')}
          </AsyncButton>
        }
      />
      <div className="grid cols-2">
        <Card title={t('overlay.page.look')} icon={Gauge}>
          <div className="stack">
            <div className="row" style={{ alignItems: 'flex-start', gap: 24 }}>
              <div className="field">
                <span className="label">{t('overlay.page.corner')}</span>
                <div className="corner-picker" role="group" aria-label={t('overlay.page.cornerGroup')}>
                  {CORNERS.map((id) => (
                    <button key={id} type="button" aria-pressed={o.position === id} onClick={() => save({ position: id })}>
                      {t(`overlay.corner.${id}`)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="field">
                <span className="label">{t('overlay.page.preview')}</span>
                <div style={{ opacity: o.opacity, padding: 14, borderRadius: 12, background: 'repeating-linear-gradient(45deg, #2a2f45 0 12px, #20243a 12px 24px)' }}>
                  <OverlayCard settings={o} metrics={metrics} now={now} />
                </div>
              </div>
            </div>
            <Field label={t('overlay.page.opacity', { value: fmt.percent(Math.round(o.opacity * 100)) })} htmlFor="ov-opacity">
              <input id="ov-opacity" type="range" min={30} max={100} step={5} value={Math.round(o.opacity * 100)} onChange={(e) => save({ opacity: Number(e.target.value) / 100 })} />
            </Field>
            <Field label={t('overlay.page.hotkey')} hint={t('overlay.page.hotkeyHint')}>
              <HotkeyInput label={t('overlay.page.hotkeyLabel')} value={o.hotkey} onChange={(hotkey) => save({ hotkey })} />
            </Field>
            {status.hotkeys.overlay && <Notice tone="warn">{status.hotkeys.overlay}</Notice>}
          </div>
        </Card>
        <Card title={t('overlay.page.whatShows')} icon={Info}>
          <div className="stack tight">
            <SwitchRow
              title={t('overlay.page.fpsTitle')}
              desc={
                <>
                  {status.overlay.fps === 'presentmon' ? (
                    <>
                      {withNodes(t('overlay.page.fpsFrom', { presentmon: nodeMark('presentmon') }), { presentmon: <Term id="presentmon" /> })} {status.overlay.fpsNote}{' '}
                    </>
                  ) : (
                    <>{status.overlay.fpsNote} </>
                  )}
                  {withNodes(t('overlay.page.lows', { low1: nodeMark('low1'), low01: nodeMark('low01') }), {
                    low1: <Term id="low1">{t('overlay.page.low1')}</Term>,
                    low01: <Term id="low01">{t('overlay.page.low01')}</Term>
                  })}
                </>
              }
              checked={o.showFps} onChange={(v) => save({ showFps: v })} />
            <SwitchRow title={t('overlay.page.ping')} desc={t('overlay.page.pingDesc', { target: data.settings.pingTargets[0]?.label ?? t('overlay.page.pingFirstTarget') })} checked={o.showPing} onChange={(v) => save({ showPing: v })} />
            <SwitchRow
              title={t('overlay.page.cpuTitle')}
              desc={t('overlay.page.cpuDesc')}
              checked={o.showCpu}
              onChange={(v) => save({ showCpu: v })}
            />
            <SwitchRow
              title={t('overlay.page.gpuTitle')}
              desc={t('overlay.page.gpuDesc')}
              checked={o.showGpu}
              onChange={(v) => save({ showGpu: v })}
            />
            <SwitchRow title={t('overlay.page.clock')} checked={o.showClock} onChange={(v) => save({ showClock: v })} />
          </div>
          <div className="divider" />
          <Notice tone="info" title={t('overlay.page.aboutFpsTitle')}>
            {withNodes(t('overlay.page.aboutFps', { fps: nodeMark('fps'), presentmon: nodeMark('presentmon'), etw: nodeMark('etw'), helper: nodeMark('helper') }), {
              fps: <Term id="fps" />,
              presentmon: <Term id="presentmon" />,
              etw: <Term id="etw" />,
              helper: <Term id="helper" />
            })}
          </Notice>
          {notes.length > 0 && (
            <>
              <div className="divider" />
              <Notice tone="info" title={t('overlay.page.whyMissing')}>
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </Notice>
            </>
          )}
        </Card>
      </div>
      {/* extras: begin */}
      <FrametimeCard metrics={metrics} />
      {/* extras: end */}
      {/* lag: begin */}
      <Card title={t('overlay.page.lagDetective')} icon={Gauge}>
        <LagLiveBadge live={lagLive} />
      </Card>
      {/* lag: end */}
      {/* throttle: begin */}
      <ThrottleLive metrics={metrics} />
      {/* throttle: end */}
      <FpsDiagPanel />
    </div>
  )
}
