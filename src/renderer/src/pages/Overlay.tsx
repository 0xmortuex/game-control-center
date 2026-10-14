import { useEffect, useState, type ReactNode } from 'react'
import { Eye, EyeOff, Gauge, Info } from 'lucide-react'
import type { OverlayPosition } from '../../../shared/schemas'
import type { OverlayMetrics } from '../../../shared/types'
import { invoke, on } from '../api'
import { useApp, useNow } from '../state'
import { AsyncButton, Card, Field, HotkeyInput, Notice, PageHead, SwitchRow } from '../components/ui'
import { Term } from '../components/Term'
import { OverlayCard, overlayNotes } from '../overlay-view'
import { FpsDiagPanel } from '../components/FpsDiagPanel'
import { FrametimeCard } from '../components/FrametimeCard' // extras
import { LagLiveBadge } from '../components/LagPanels' // lag
import { useLagLive } from '../hooks' // lag
import { ThrottleLive } from '../components/ThrottleCard' // throttle
import '../overlay.css'

const CORNERS: { id: OverlayPosition; label: string }[] = [
  { id: 'top-left', label: 'Top left' },
  { id: 'top-right', label: 'Top right' },
  { id: 'bottom-left', label: 'Bottom left' },
  { id: 'bottom-right', label: 'Bottom right' }
]

export function OverlayPage(): ReactNode {
  const { data, status, run } = useApp()
  const { live: lagLive } = useLagLive() // lag
  const now = useNow()
  const o = data.settings.overlay
  // The live readings the overlay window gets, so this page can say why a value is missing.
  const [live, setLive] = useState<OverlayMetrics | null>(null)
  useEffect(() => on('overlay:metrics', setLive), [])
  const metrics = status.overlay.visible ? live : null
  const notes = overlayNotes(o, metrics)
  const save = (patch: Partial<typeof o>): void => {
    void run('Save overlay settings', () => invoke('settings:update', { overlay: { ...o, ...patch } }))
  }
  return (
    <div className="page">
      <PageHead
        title="Overlay"
        sub="A small always-on-top window over the game. It is click-through and never takes focus. Nothing is injected into the game."
        actions={
          <AsyncButton variant={status.overlay.visible ? 'default' : 'primary'} icon={status.overlay.visible ? EyeOff : Eye} onRun={() => run('Overlay', () => invoke('overlay:toggle'))}>
            {status.overlay.visible ? 'Hide overlay' : 'Show overlay'}
          </AsyncButton>
        }
      />
      <div className="grid cols-2">
        <Card title="Look and position" icon={Gauge}>
          <div className="stack">
            <div className="row" style={{ alignItems: 'flex-start', gap: 24 }}>
              <div className="field">
                <span className="label">Corner</span>
                <div className="corner-picker" role="group" aria-label="Overlay corner">
                  {CORNERS.map((c) => (
                    <button key={c.id} type="button" aria-pressed={o.position === c.id} onClick={() => save({ position: c.id })}>
                      {c.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="field">
                <span className="label">Preview</span>
                <div style={{ opacity: o.opacity, padding: 14, borderRadius: 12, background: 'repeating-linear-gradient(45deg, #2a2f45 0 12px, #20243a 12px 24px)' }}>
                  <OverlayCard settings={o} metrics={metrics} now={now} />
                </div>
              </div>
            </div>
            <Field label={`Opacity: ${Math.round(o.opacity * 100)}%`} htmlFor="ov-opacity">
              <input id="ov-opacity" type="range" min={30} max={100} step={5} value={Math.round(o.opacity * 100)} onChange={(e) => save({ opacity: Number(e.target.value) / 100 })} />
            </Field>
            <Field label="Show or hide hotkey" hint="Works while a game has focus.">
              <HotkeyInput label="Overlay hotkey" value={o.hotkey} onChange={(hotkey) => save({ hotkey })} />
            </Field>
            {status.hotkeys.overlay && <Notice tone="warn">{status.hotkeys.overlay}</Notice>}
          </div>
        </Card>
        <Card title="What it shows" icon={Info}>
          <div className="stack tight">
            <SwitchRow
              title="FPS, 1% low and 0.1% low"
              desc={
                <>
                  {status.overlay.fps === 'presentmon' ? (
                    <>
                      From <Term id="presentmon" />. {status.overlay.fpsNote}{' '}
                    </>
                  ) : (
                    <>{status.overlay.fpsNote} </>
                  )}
                  The <Term id="low1">1% low</Term> and <Term id="low01">0.1% low</Term> show stutter that the average hides.
                </>
              }
              checked={o.showFps} onChange={(v) => save({ showFps: v })} />
            <SwitchRow title="Ping" desc={`To ${data.settings.pingTargets[0]?.label ?? 'the first target'} (first target on the Network page).`} checked={o.showPing} onChange={(v) => save({ showPing: v })} />
            <SwitchRow
              title="CPU load and temperature"
              desc="Load is the same number as Task Manager (Windows' own CPU Utility counter). Temperature needs LibreHardwareMonitor running as administrator; Windows does not give it to normal apps."
              checked={o.showCpu}
              onChange={(v) => save({ showCpu: v })}
            />
            <SwitchRow
              title="GPU load and temperature"
              desc="Load: nvidia-smi on NVIDIA cards, Windows' GPU engine counters on any other card. Temperature: nvidia-smi on NVIDIA, otherwise LibreHardwareMonitor running as administrator."
              checked={o.showGpu}
              onChange={(v) => save({ showGpu: v })}
            />
            <SwitchRow title="Clock" checked={o.showClock} onChange={(v) => save({ showClock: v })} />
          </div>
          <div className="divider" />
          <Notice tone="info" title="About FPS">
            <Term id="fps" /> comes only from <Term id="presentmon" /> (Intel, open source), which reads Windows' own frame events (<Term id="etw" />). Nothing is injected into the game, so an anti-cheat has nothing to object to. PresentMon is shipped with the app and needs admin rights, so set up the <Term id="helper" /> once in Settings. The capture starts by itself when a game from your list runs and the overlay is shown, and stops when the game closes or the overlay is hidden. Exclusive-fullscreen games hide any overlay window; use borderless or windowed fullscreen.
          </Notice>
          {notes.length > 0 && (
            <>
              <div className="divider" />
              <Notice tone="info" title="Why a value is missing">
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
      <Card title="Lag detective" icon={Gauge}>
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
