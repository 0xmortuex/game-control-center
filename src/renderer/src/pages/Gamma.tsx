import { useEffect, useState, type ReactNode } from 'react'
import { SlidersHorizontal, SunMedium } from 'lucide-react'
import type { GammaPresetId, GammaSettings } from '../../../shared/schemas'
import { curveValue, GAMMA_PRESETS, MAX_DEVIATION, settingsForPreset } from '../../../shared/gamma-curve'
import { invoke } from '../api'
import { useI18n } from '../i18n'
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

/** The preset cards; each id has a name `gamma.preset.<id>` and a description `gamma.presetDesc.<id>`. */
const PRESETS: readonly GammaPresetId[] = ['off', 'light', 'strong', 'custom']

const TWO_DECIMALS: Intl.NumberFormatOptions = { minimumFractionDigits: 2, maximumFractionDigits: 2 }

export function GammaPage(): ReactNode {
  const { t, fmt } = useI18n()
  const { data, status, run } = useApp()
  const g = data.settings.gamma
  const [custom, setCustom] = useState<GammaSettings>(g.custom)
  useEffect(() => setCustom(g.custom), [g.custom])
  const dirty = JSON.stringify(custom) !== JSON.stringify(g.custom)

  return (
    <div className="page">
      <PageHead title={t('gamma.title')} sub={t('gamma.sub')} />
      {status.gamma.error && (
        <div style={{ marginBottom: 16 }}>
          <Notice tone="danger" title={t('gamma.applyFailed')}>
            {status.gamma.error}
          </Notice>
        </div>
      )}
      <Card title={t('gamma.presets')} icon={SunMedium}>
        <div className="preset-grid">
          {PRESETS.map((id) => {
            const s = settingsForPreset(id, g.custom)
            const name = t(`gamma.preset.${id}`)
            return (
              <button key={id} type="button" className="preset" aria-pressed={status.gamma.active === id} onClick={() => void run(t('gamma.run'), () => invoke('gamma:apply', id))}>
                <CurveGraph s={id === 'off' ? GAMMA_PRESETS.off : s} size={140} label={t('gamma.presetCurve', { name })} />
                <span className="name">{name}</span>
                <span className="small muted">{t(`gamma.presetDesc.${id}`)}</span>
              </button>
            )
          })}
        </div>
      </Card>
      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <Card title={t('gamma.customCurve')} icon={SlidersHorizontal}>
          <div className="row" style={{ alignItems: 'flex-start', gap: 22 }}>
            <CurveGraph s={custom} size={180} label={t('gamma.customPreview')} />
            <div className="stack" style={{ flex: 1, minWidth: 180 }}>
              <Field label={t('gamma.gammaValue', { value: fmt.number(custom.gamma, TWO_DECIMALS) })} htmlFor="g-gamma" hint={t('gamma.gammaHint')}>
                <input id="g-gamma" type="range" min={0.5} max={2.5} step={0.05} value={custom.gamma} onChange={(e) => setCustom({ ...custom, gamma: Number(e.target.value) })} />
              </Field>
              <Field label={t('gamma.brightnessValue', { value: fmt.number(custom.brightness, { ...TWO_DECIMALS, signDisplay: 'always' }) })} htmlFor="g-bright">
                <input id="g-bright" type="range" min={-0.3} max={0.3} step={0.01} value={custom.brightness} onChange={(e) => setCustom({ ...custom, brightness: Number(e.target.value) })} />
              </Field>
              <Field label={t('gamma.contrastValue', { value: fmt.number(custom.contrast, TWO_DECIMALS) })} htmlFor="g-contrast">
                <input id="g-contrast" type="range" min={0.5} max={1.5} step={0.01} value={custom.contrast} onChange={(e) => setCustom({ ...custom, contrast: Number(e.target.value) })} />
              </Field>
              <div className="btn-row">
                <AsyncButton variant="primary" disabled={!dirty} onRun={() => run(t('gamma.saveCurve'), () => invoke('gamma:saveCustom', custom), t('gamma.curveSaved'))}>
                  {t('gamma.saveCurve')}
                </AsyncButton>
                <AsyncButton
                  onRun={() =>
                    run(t('gamma.applyCustom'), async () => {
                      if (dirty) await invoke('gamma:saveCustom', custom)
                      await invoke('gamma:apply', 'custom')
                    })
                  }
                >
                  {t('gamma.saveApply')}
                </AsyncButton>
              </div>
              <p className="faint small" style={{ margin: 0 }}>
                {t('gamma.graphNote')}
              </p>
            </div>
          </div>
        </Card>
        <Card title={t('gamma.hotkeyCard')} icon={SunMedium}>
          <div className="stack">
            <Field label={t('gamma.toggleHotkey')}>
              <HotkeyInput label={t('gamma.hotkeyLabel')} value={g.hotkey} onChange={(hotkey) => void run(t('gamma.saveHotkey'), () => invoke('settings:update', { gamma: { ...g, hotkey } }))} />
            </Field>
            {status.hotkeys.gamma && <Notice tone="warn">{status.hotkeys.gamma}</Notice>}
            <div className="field">
              <span className="label">{t('gamma.hotkeySwitches')}</span>
              <Segmented
                label={t('gamma.hotkeyPreset')}
                value={g.hotkeyPreset}
                onChange={(v) => void run(t('common.save'), () => invoke('settings:update', { gamma: { ...g, hotkeyPreset: v } }))}
                options={[
                  { value: 'light', label: t('gamma.preset.light') },
                  { value: 'strong', label: t('gamma.preset.strong') },
                  { value: 'custom', label: t('gamma.preset.custom') }
                ]}
              />
            </div>
            <p className="muted small" style={{ margin: 0 }}>
              {t('gamma.perGameNote')}
            </p>
          </div>
        </Card>
      </div>
    </div>
  )
}
