import { useEffect, useState, type ReactNode } from 'react'
import { KeyRound, RefreshCw } from 'lucide-react'
import { crosshairName, STOCK_CROSSHAIRS } from '../../../../shared/crosshair-presets'
import { CROSSHAIR_LIMITS, type DisplayInfo } from '../../../../shared/schemas'
import { errorMessage, invoke } from '../../api'
import { useI18n } from '../../i18n'
import { useApp } from '../../state'
import { Button, Card, Field, HotkeyInput, Notice, SwitchRow } from '../../components/ui'

export function CrosshairSettings(): ReactNode {
  const { t, fmt } = useI18n()
  const { data, status, run } = useApp()
  const s = data.settings.crosshair
  const [displays, setDisplays] = useState<DisplayInfo[] | null>(null)
  const [displayError, setDisplayError] = useState<string | null>(null)
  const load = (): void => {
    invoke('crosshair:displays').then(
      (d) => {
        setDisplays(d)
        setDisplayError(null)
      },
      (e: unknown) => setDisplayError(errorMessage(e))
    )
  }
  useEffect(load, [])
  const save = (patch: Partial<typeof s>): void => {
    void run(t('crosshair.settings.saveAction'), () => invoke('settings:update', { crosshair: { ...s, ...patch } }))
  }
  const chosenGone = s.displayId !== null && displays !== null && !displays.some((d) => d.id === s.displayId)
  const lim = CROSSHAIR_LIMITS.offset
  const offset = (v: string, axis: 'offsetX' | 'offsetY'): void => {
    const n = Number(v)
    if (v === '' || !Number.isInteger(n)) return
    save({ [axis]: Math.max(lim.min, Math.min(lim.max, n)) })
  }
  const defaultMissing = s.defaultPresetId !== null && !data.crosshairs.some((c) => c.id === s.defaultPresetId) && !STOCK_CROSSHAIRS.some((c) => c.id === s.defaultPresetId)
  return (
    <Card title={t('crosshair.settings.title')} icon={KeyRound} className="span-all">
      <div className="grid cols-2">
        <div className="stack">
          <Field label={t('crosshair.settings.hotkey')} hint={t('crosshair.settings.hotkeyHint')}>
            <HotkeyInput label={t('crosshair.settings.hotkeyLabel')} value={s.hotkey} onChange={(hotkey) => save({ hotkey })} />
          </Field>
          {status.hotkeys.crosshair && <Notice tone="warn">{status.hotkeys.crosshair}</Notice>}
          <Field label={t('crosshair.settings.default')} htmlFor="xh-default" hint={t('crosshair.settings.defaultHint')}>
            <select id="xh-default" className="input" value={s.defaultPresetId ?? ''} onChange={(e) => save({ defaultPresetId: e.target.value === '' ? null : e.target.value })}>
              <option value="">{t('crosshair.settings.noneChosen')}</option>
              {defaultMissing && <option value={s.defaultPresetId ?? ''}>{t('crosshair.deletedCrosshair')}</option>}
              {data.crosshairs.length > 0 && (
                <optgroup label={t('crosshair.yourCrosshairs')}>
                  {data.crosshairs.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </optgroup>
              )}
              <optgroup label={t('crosshair.stockCrosshairs')}>
                {STOCK_CROSSHAIRS.map((c) => (
                  <option key={c.id} value={c.id}>
                    {crosshairName(c, t)}
                  </option>
                ))}
              </optgroup>
            </select>
          </Field>
          {defaultMissing && <Notice tone="warn">{t('crosshair.settings.defaultDeleted')}</Notice>}
          <SwitchRow
            title={t('crosshair.settings.startMinimized')}
            desc={t('crosshair.settings.startMinimizedDesc')}
            checked={data.settings.startMinimized}
            onChange={(v) => void run(t('common.save'), () => invoke('settings:update', { startMinimized: v }))}
          />
        </div>
        <div className="stack">
          <Field
            label={t('crosshair.settings.display')}
            htmlFor="xh-display"
            hint={t('crosshair.settings.displayHint')}
          >
            <div className="row">
              <select
                id="xh-display"
                className="input"
                style={{ flex: 1 }}
                value={s.displayId === null ? '' : String(s.displayId)}
                onChange={(e) => save({ displayId: e.target.value === '' ? null : Number(e.target.value) })}
              >
                <option value="">{t('crosshair.settings.automatic')}</option>
                {chosenGone && <option value={String(s.displayId)}>{t('crosshair.settings.notConnectedOption')}</option>}
                {(displays ?? []).map((d) => (
                  <option key={d.id} value={String(d.id)}>
                    {d.label}
                  </option>
                ))}
              </select>
              <Button iconOnly icon={RefreshCw} aria-label={t('crosshair.settings.lookAgain')} title={t('crosshair.settings.lookAgain')} onClick={load} />
            </div>
          </Field>
          {chosenGone && <Notice tone="danger">{t('crosshair.settings.chosenGone')}</Notice>}
          {displayError && <Notice tone="danger" title={t('crosshair.settings.listError')}>{displayError}</Notice>}
          {displays !== null && displays.length === 0 && <Notice tone="danger" title={t('crosshair.settings.noDisplayTitle')}>{t('crosshair.settings.noDisplayBody')}</Notice>}
          <div className="grid cols-2">
            <Field label={t('crosshair.settings.offsetX')} htmlFor="xh-ox" hint={t('crosshair.settings.offsetXHint')}>
              <input id="xh-ox" className="input" type="number" min={lim.min} max={lim.max} value={s.offsetX} onChange={(e) => offset(e.target.value, 'offsetX')} />
            </Field>
            <Field label={t('crosshair.settings.offsetY')} htmlFor="xh-oy" hint={t('crosshair.settings.offsetYHint')}>
              <input id="xh-oy" className="input" type="number" min={lim.min} max={lim.max} value={s.offsetY} onChange={(e) => offset(e.target.value, 'offsetY')} />
            </Field>
          </div>
          <p className="small muted" style={{ margin: 0 }}>
            {t('crosshair.settings.offsetNote', { a: fmt.percent(125), b: fmt.percent(150) })}
          </p>
        </div>
      </div>
    </Card>
  )
}
