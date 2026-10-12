import type { ReactNode } from 'react'
import { Eye, EyeOff, Gauge, Info } from 'lucide-react'
import type { OverlayPosition } from '../../../shared/schemas'
import { invoke } from '../api'
import { useApp, useNow } from '../state'
import { AsyncButton, Card, Field, HotkeyInput, Notice, PageHead, SwitchRow } from '../components/ui'
import { OverlayCard } from '../overlay-view'
import '../overlay.css'

const CORNERS: { id: OverlayPosition; label: string }[] = [
  { id: 'top-left', label: 'Top left' },
  { id: 'top-right', label: 'Top right' },
  { id: 'bottom-left', label: 'Bottom left' },
  { id: 'bottom-right', label: 'Bottom right' }
]

export function OverlayPage(): ReactNode {
  const { data, status, run } = useApp()
  const now = useNow()
  const o = data.settings.overlay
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
                  <OverlayCard settings={o} metrics={null} now={now} />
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
            <SwitchRow title="FPS" desc={status.overlay.fps === 'presentmon' ? 'From PresentMon.' : status.overlay.fpsNote} checked={o.showFps} onChange={(v) => save({ showFps: v })} />
            <SwitchRow title="Ping" desc={`To ${data.settings.pingTargets[0]?.label ?? 'the first target'} (first target on the Network page).`} checked={o.showPing} onChange={(v) => save({ showPing: v })} />
            <SwitchRow title="CPU load and temperature" desc="Temperature needs LibreHardwareMonitor running." checked={o.showCpu} onChange={(v) => save({ showCpu: v })} />
            <SwitchRow title="GPU load and temperature" desc="NVIDIA cards via nvidia-smi." checked={o.showGpu} onChange={(v) => save({ showGpu: v })} />
            <SwitchRow title="Clock" checked={o.showClock} onChange={(v) => save({ showClock: v })} />
          </div>
          <div className="divider" />
          <Notice tone="info" title="About FPS">
            FPS comes only from PresentMon (Intel, open source), which reads Windows' own frame events. No hooks, no injection, nothing an anti-cheat would see as tampering. Install PresentMon 2.x under Program Files and set up the admin helper; otherwise the overlay says "n/a". Exclusive-fullscreen games hide any overlay window; use borderless or windowed fullscreen.
          </Notice>
        </Card>
      </div>
    </div>
  )
}
