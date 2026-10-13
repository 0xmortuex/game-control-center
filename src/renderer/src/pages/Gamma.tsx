import { useEffect, useState, type ReactNode } from 'react'
import { SlidersHorizontal, SunMedium } from 'lucide-react'
import type { GammaPresetId, GammaSettings } from '../../../shared/schemas'
import { curveValue, GAMMA_PRESETS, MAX_DEVIATION, settingsForPreset } from '../../../shared/gamma-curve'
import { invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Card, curvePath, Field, HotkeyInput, Notice, PageHead, Segmented } from '../components/ui'

/** The curve as Windows will receive it: clamped to the safe band around the diagonal. */
function safeCurve(s: GammaSettings): (x: number) => number {
  const band = MAX_DEVIATION / 65535
  return (x) => Math.min(x + band, Math.max(x - band, curveValue(x, s)))
}

function CurveGraph({ s, size = 220, label }: { s: GammaSettings; size?: number; label: string }): ReactNode {
  const h = size
  const w = size
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width={size} height={size} style={{ display: 'block', flex: 'none', maxWidth: '100%', height: 'auto' }} role="img" aria-label={label}>
      <rect x="0" y="0" width={w} height={h} rx="10" fill="var(--input)" stroke="var(--panel-border)" />
      <path d={curvePath((x) => x, w, h)} stroke="var(--text-faint)" strokeDasharray="4 4" fill="none" />
      <path d={curvePath(safeCurve(s), w, h)} stroke="url(#gamma-g)" strokeWidth="3" fill="none" strokeLinecap="round" />
      <defs>
        <linearGradient id="gamma-g" x1="0" x2="1">
          <stop offset="0" stopColor="#7c6cff" />
          <stop offset="1" stopColor="#22d3ee" />
        </linearGradient>
      </defs>
    </svg>
  )
}

const PRESETS: { id: GammaPresetId; name: string; desc: string }[] = [
  { id: 'off', name: 'Off', desc: 'Your normal screen' },
  { id: 'light', name: 'Light', desc: 'Lifts dark corners a little' },
  { id: 'strong', name: 'Strong', desc: 'For very dark maps' },
  { id: 'custom', name: 'Custom', desc: 'Your own curve' }
]

export function GammaPage(): ReactNode {
  const { data, status, run } = useApp()
  const g = data.settings.gamma
  const [custom, setCustom] = useState<GammaSettings>(g.custom)
  useEffect(() => setCustom(g.custom), [g.custom])
  const dirty = JSON.stringify(custom) !== JSON.stringify(g.custom)

  return (
    <div className="page">
      <PageHead
        title="Gamma light"
        sub="Brightens shadows in dark games by changing the display's gamma ramp. Your original ramp is saved first and always put back: on Off, on quit, after a crash, or at the next start."
      />
      {status.gamma.error && (
        <div style={{ marginBottom: 16 }}>
          <Notice tone="danger" title="Gamma could not be applied">
            {status.gamma.error}
          </Notice>
        </div>
      )}
      <Card title="Presets" icon={SunMedium}>
        <div className="preset-grid">
          {PRESETS.map((p) => {
            const s = settingsForPreset(p.id, g.custom)
            return (
              <button key={p.id} type="button" className="preset" aria-pressed={status.gamma.active === p.id} onClick={() => void run('Gamma', () => invoke('gamma:apply', p.id))}>
                <CurveGraph s={p.id === 'off' ? GAMMA_PRESETS.off : s} size={140} label={`${p.name} curve`} />
                <span className="name">{p.name}</span>
                <span className="small muted">{p.desc}</span>
              </button>
            )
          })}
        </div>
      </Card>
      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <Card title="Custom curve" icon={SlidersHorizontal}>
          <div className="row" style={{ alignItems: 'flex-start', gap: 22 }}>
            <CurveGraph s={custom} size={180} label="Custom curve preview" />
            <div className="stack" style={{ flex: 1, minWidth: 180 }}>
              <Field label={`Gamma ${custom.gamma.toFixed(2)}`} htmlFor="g-gamma" hint="Above 1 lifts shadows.">
                <input id="g-gamma" type="range" min={0.5} max={2.5} step={0.05} value={custom.gamma} onChange={(e) => setCustom({ ...custom, gamma: Number(e.target.value) })} />
              </Field>
              <Field label={`Brightness ${custom.brightness >= 0 ? '+' : ''}${custom.brightness.toFixed(2)}`} htmlFor="g-bright">
                <input id="g-bright" type="range" min={-0.3} max={0.3} step={0.01} value={custom.brightness} onChange={(e) => setCustom({ ...custom, brightness: Number(e.target.value) })} />
              </Field>
              <Field label={`Contrast ${custom.contrast.toFixed(2)}`} htmlFor="g-contrast">
                <input id="g-contrast" type="range" min={0.5} max={1.5} step={0.01} value={custom.contrast} onChange={(e) => setCustom({ ...custom, contrast: Number(e.target.value) })} />
              </Field>
              <div className="btn-row">
                <AsyncButton variant="primary" disabled={!dirty} onRun={() => run('Save curve', () => invoke('gamma:saveCustom', custom), 'Custom curve saved')}>
                  Save curve
                </AsyncButton>
                <AsyncButton
                  onRun={() =>
                    run('Apply custom', async () => {
                      if (dirty) await invoke('gamma:saveCustom', custom)
                      await invoke('gamma:apply', 'custom')
                    })
                  }
                >
                  Save and apply
                </AsyncButton>
              </div>
              <p className="faint small" style={{ margin: 0 }}>
                The graph shows what Windows will accept: very strong curves are limited to a safe band around the normal line, so the screen can never go blank.
              </p>
            </div>
          </div>
        </Card>
        <Card title="Hotkey and games" icon={SunMedium}>
          <div className="stack">
            <Field label="Toggle hotkey">
              <HotkeyInput label="Gamma hotkey" value={g.hotkey} onChange={(hotkey) => void run('Save hotkey', () => invoke('settings:update', { gamma: { ...g, hotkey } }))} />
            </Field>
            {status.hotkeys.gamma && <Notice tone="warn">{status.hotkeys.gamma}</Notice>}
            <div className="field">
              <span className="label">The hotkey switches between Off and</span>
              <Segmented
                label="Hotkey preset"
                value={g.hotkeyPreset}
                onChange={(v) => void run('Save', () => invoke('settings:update', { gamma: { ...g, hotkeyPreset: v } }))}
                options={[
                  { value: 'light', label: 'Light' },
                  { value: 'strong', label: 'Strong' },
                  { value: 'custom', label: 'Custom' }
                ]}
              />
            </div>
            <p className="muted small" style={{ margin: 0 }}>
              Per-game presets are set on the Games page; they turn on when the game starts and off when it exits. Only the primary display is changed. Night light, HDR or some drivers can block gamma changes; the app then shows the error instead of guessing.
            </p>
          </div>
        </Card>
      </div>
    </div>
  )
}
