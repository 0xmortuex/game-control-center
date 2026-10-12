import { useEffect, useState, type ReactNode } from 'react'
import { KeyRound, RefreshCw } from 'lucide-react'
import { STOCK_CROSSHAIRS } from '../../../../shared/crosshair-presets'
import { CROSSHAIR_LIMITS, type DisplayInfo } from '../../../../shared/schemas'
import { errorMessage, invoke } from '../../api'
import { useApp } from '../../state'
import { Button, Card, Field, HotkeyInput, Notice, SwitchRow } from '../../components/ui'

export function CrosshairSettings(): ReactNode {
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
    void run('Save the crosshair settings', () => invoke('settings:update', { crosshair: { ...s, ...patch } }))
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
    <Card title="Crosshair settings" icon={KeyRound} className="span-all">
      <div className="grid cols-2">
        <div className="stack">
          <Field label="Show or hide hotkey" hint="Works while a game has focus.">
            <HotkeyInput label="Crosshair hotkey" value={s.hotkey} onChange={(hotkey) => save({ hotkey })} />
          </Field>
          {status.hotkeys.crosshair && <Notice tone="warn">{status.hotkeys.crosshair}</Notice>}
          <Field label="Default crosshair" htmlFor="xh-default" hint="What the hotkey and the tray show.">
            <select id="xh-default" className="input" value={s.defaultPresetId ?? ''} onChange={(e) => save({ defaultPresetId: e.target.value === '' ? null : e.target.value })}>
              <option value="">None chosen</option>
              {defaultMissing && <option value={s.defaultPresetId ?? ''}>(deleted crosshair)</option>}
              {data.crosshairs.length > 0 && (
                <optgroup label="Your crosshairs">
                  {data.crosshairs.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </optgroup>
              )}
              <optgroup label="Stock crosshairs">
                {STOCK_CROSSHAIRS.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </optgroup>
            </select>
          </Field>
          {defaultMissing && <Notice tone="warn">The default crosshair was deleted. The hotkey will say so until you pick another.</Notice>}
          <SwitchRow
            title="Start with the app minimised to the tray"
            desc="The same setting as under Settings, Appearance and startup: the window stays hidden at start and the hotkey still works."
            checked={data.settings.startMinimized}
            onChange={(v) => void run('Save', () => invoke('settings:update', { startMinimized: v }))}
          />
        </div>
        <div className="stack">
          <Field
            label="Display"
            htmlFor="xh-display"
            hint="Automatic uses the display of the game window that is in front when the crosshair shows (read only), otherwise the main display."
          >
            <div className="row">
              <select
                id="xh-display"
                className="input"
                style={{ flex: 1 }}
                value={s.displayId === null ? '' : String(s.displayId)}
                onChange={(e) => save({ displayId: e.target.value === '' ? null : Number(e.target.value) })}
              >
                <option value="">Automatic</option>
                {chosenGone && <option value={String(s.displayId)}>(a display that is not connected)</option>}
                {(displays ?? []).map((d) => (
                  <option key={d.id} value={String(d.id)}>
                    {d.label}
                  </option>
                ))}
              </select>
              <Button iconOnly icon={RefreshCw} aria-label="Look for displays again" title="Look for displays again" onClick={load} />
            </div>
          </Field>
          {chosenGone && <Notice tone="danger">The display you chose is not connected, so the crosshair will not show. Pick another one, or choose Automatic.</Notice>}
          {displayError && <Notice tone="danger" title="Could not list the displays">{displayError}</Notice>}
          {displays !== null && displays.length === 0 && <Notice tone="danger" title="No display was found">There is nowhere to draw the crosshair.</Notice>}
          <div className="grid cols-2">
            <Field label="Offset right (pixels)" htmlFor="xh-ox" hint="Negative moves it left.">
              <input id="xh-ox" className="input" type="number" min={lim.min} max={lim.max} value={s.offsetX} onChange={(e) => offset(e.target.value, 'offsetX')} />
            </Field>
            <Field label="Offset down (pixels)" htmlFor="xh-oy" hint="Negative moves it up.">
              <input id="xh-oy" className="input" type="number" min={lim.min} max={lim.max} value={s.offsetY} onChange={(e) => offset(e.target.value, 'offsetY')} />
            </Field>
          </div>
          <p className="small muted" style={{ margin: 0 }}>
            The offset is in screen pixels from the exact centre; on a display scaled to 125% or 150% it moves in steps of whole Windows units.
          </p>
        </div>
      </div>
    </Card>
  )
}
