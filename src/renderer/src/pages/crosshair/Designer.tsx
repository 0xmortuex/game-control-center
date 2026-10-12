import { useState, type ReactNode } from 'react'
import { Eye, EyeOff, Save, SaveAll } from 'lucide-react'
import { CROSSHAIR_LIMITS, CROSSHAIR_STYLES, type CrosshairSpec, type CrosshairStyle } from '../../../../shared/schemas'
import { blankGrid, CROSSHAIR_STYLE_LABELS as STYLE_LABELS, gridFromRows, resizeGrid, toggleCell } from '../../../../shared/crosshair-presets'
import { buildLayout } from '../../../../shared/crosshair-geometry'
import { Button, Card, Field, Segmented, SwitchRow } from '../../components/ui'
import { CrosshairSvg } from '../../components/CrosshairSvg'
import { ColorField, NumberField, PixelGrid } from './Controls'

export type Backdrop = 'dark' | 'light' | 'game'

const L = CROSSHAIR_LIMITS

export function Designer({
  spec,
  onSpec,
  name,
  onName,
  editingName,
  dirty,
  previewOnScreen,
  onSave,
  onSaveNew,
  onShow,
  onHide
}: {
  spec: CrosshairSpec
  onSpec: (s: CrosshairSpec) => void
  name: string
  onName: (n: string) => void
  /** Name of the saved crosshair being edited, or null for a new design. */
  editingName: string | null
  dirty: boolean
  previewOnScreen: boolean
  onSave: () => void
  onSaveNew: () => void
  onShow: () => void
  onHide: () => void
}): ReactNode {
  const [backdrop, setBackdrop] = useState<Backdrop>('dark')
  const [zoom, setZoom] = useState(4)
  const set = (patch: Partial<CrosshairSpec>): void => onSpec({ ...spec, ...patch })
  const layout = buildLayout(spec)
  const s = spec.style
  const hasArms = s === 'cross' || s === 'gap-cross' || s === 't-shape' || s === 'chevron'
  const lengthLabel = s === 'ring' ? 'Radius' : s === 'square' ? 'Half size' : 'Arm length'
  const thicknessLabel = s === 'dot' ? 'Dot size' : s === 'grid' ? 'Cell size' : 'Thickness'
  const view = { w: 128, h: 88 }

  return (
    <Card title="Designer" icon={Eye} className="span-all">
      <div className="xh-designer">
        <div className="stack">
          <div className="row between">
            <Segmented<Backdrop>
              label="Preview backdrop"
              value={backdrop}
              onChange={setBackdrop}
              options={[
                { value: 'dark', label: 'Dark' },
                { value: 'light', label: 'Light' },
                { value: 'game', label: 'Game-like' }
              ]}
            />
            <Segmented<string>
              label="Zoom"
              value={String(zoom)}
              onChange={(v) => setZoom(Number(v))}
              options={[
                { value: '2', label: '2x' },
                { value: '4', label: '4x' },
                { value: '6', label: '6x' },
                { value: '8', label: '8x' }
              ]}
            />
          </div>
          <div className={`xh-preview xh-bg-${backdrop}`} role="img" aria-label={`Preview of the crosshair on a ${backdrop} backdrop, zoomed ${zoom} times`}>
            <CrosshairSvg spec={spec} viewW={view.w} viewH={view.h} unit={zoom} />
          </div>
          <p className="small muted" style={{ margin: 0 }}>
            Real size on screen: {2 * layout.halfExtent} x {2 * layout.halfExtent} pixels. The preview is zoomed; the crosshair on screen is drawn at one pixel per pixel.
          </p>
          <div className="row">
            {previewOnScreen ? (
              <Button icon={EyeOff} onClick={onHide}>
                Hide from the screen
              </Button>
            ) : (
              <Button variant="primary" icon={Eye} onClick={onShow}>
                Show on screen
              </Button>
            )}
          </div>
          <Field label="Name" htmlFor="xh-name" hint={editingName ? `Editing your crosshair "${editingName}".` : 'A new design. Save it to keep it.'}>
            <input id="xh-name" className="input" value={name} maxLength={40} onChange={(e) => onName(e.target.value)} />
          </Field>
          <div className="row">
            {editingName && (
              <Button variant="primary" icon={Save} disabled={!dirty && name.trim() === editingName} onClick={onSave}>
                Save changes
              </Button>
            )}
            <Button icon={SaveAll} variant={editingName ? 'default' : 'primary'} disabled={name.trim() === ''} onClick={onSaveNew}>
              Save as a new crosshair
            </Button>
          </div>
        </div>

        <div className="stack xh-controls">
          <Field label="Style" htmlFor="xh-style">
            <select
              id="xh-style"
              className="input"
              value={s}
              onChange={(e) => {
                const style = e.target.value as CrosshairStyle
                if ((CROSSHAIR_STYLES as readonly string[]).includes(style)) set({ style })
              }}
            >
              {CROSSHAIR_STYLES.map((v) => (
                <option key={v} value={v}>
                  {STYLE_LABELS[v]}
                </option>
              ))}
            </select>
          </Field>

          {(hasArms || s === 'ring' || s === 'square') && (
            <NumberField label={lengthLabel} value={spec.armLength} min={L.armLength.min} max={L.armLength.max} unit=" px" onChange={(armLength) => set({ armLength })} />
          )}
          <NumberField label={thicknessLabel} value={spec.thickness} min={L.thickness.min} max={L.thickness.max} unit=" px" onChange={(thickness) => set({ thickness })} />
          {(s === 'gap-cross' || s === 't-shape' || s === 'chevron') && (
            <NumberField label="Gap" value={spec.gap} min={L.gap.min} max={L.gap.max} unit=" px" hint="Space between the centre and the lines." onChange={(gap) => set({ gap })} />
          )}
          {s === 'chevron' && (
            <NumberField label="Rotation" value={spec.rotation} min={L.rotation.min} max={L.rotation.max} unit=" degrees" onChange={(rotation) => set({ rotation })} />
          )}

          {s === 'grid' && (
            <div className="stack">
              <NumberField
                label="Grid size"
                value={spec.grid.size}
                min={L.gridSize.min}
                max={L.gridSize.max}
                unit=" cells"
                onChange={(n) => set({ grid: resizeGrid(spec.grid, n) })}
              />
              <PixelGrid size={spec.grid.size} cells={spec.grid.cells} onToggle={(r, c) => set({ grid: toggleCell(spec.grid, r, c) })} />
              <div className="row">
                <Button size="small" onClick={() => set({ grid: blankGrid(spec.grid.size) })}>
                  Clear
                </Button>
                <Button
                  size="small"
                  onClick={() => set({ grid: { size: spec.grid.size, cells: [...spec.grid.cells].map((c) => (c === '1' ? '0' : '1')).join('') } })}
                >
                  Invert
                </Button>
                <Button size="small" onClick={() => set({ grid: gridFromRows(['00100', '00100', '11111', '00100', '00100']) })}>
                  Start from a plus
                </Button>
              </div>
            </div>
          )}

          {s !== 'dot' && s !== 'grid' && (
            <div className="stack tight">
              <SwitchRow title="Centre dot" checked={spec.centerDot.enabled} onChange={(enabled) => set({ centerDot: { ...spec.centerDot, enabled } })} />
              {spec.centerDot.enabled && (
                <NumberField label="Centre dot size" value={spec.centerDot.size} min={L.dotSize.min} max={L.dotSize.max} unit=" px" onChange={(size) => set({ centerDot: { ...spec.centerDot, size } })} />
              )}
            </div>
          )}

          <ColorField label="Colour" value={spec.color} onChange={(color) => set({ color })} />
          <NumberField
            label="Opacity"
            value={Math.round(spec.opacity * 100)}
            min={Math.round(L.opacity.min * 100)}
            max={100}
            step={5}
            unit="%"
            onChange={(p) => set({ opacity: p / 100 })}
          />
          <NumberField label="Size scale" value={spec.scale} min={L.scale.min} max={L.scale.max} step={0.25} unit="x" hint="Multiplies every length. Whole numbers keep the lines crisp." onChange={(scale) => set({ scale })} />

          <div className="stack tight">
            <SwitchRow title="Outline" checked={spec.outline.enabled} onChange={(enabled) => set({ outline: { ...spec.outline, enabled } })} />
            {spec.outline.enabled && (
              <>
                <NumberField
                  label="Outline thickness"
                  value={spec.outline.thickness}
                  min={L.outlineThickness.min}
                  max={L.outlineThickness.max}
                  unit=" px"
                  onChange={(thickness) => set({ outline: { ...spec.outline, thickness } })}
                />
                <ColorField label="Outline colour" value={spec.outline.color} onChange={(color) => set({ outline: { ...spec.outline, color } })} />
              </>
            )}
          </div>
          <SwitchRow title="Drop shadow" desc="A soft black copy one pixel to the lower right." checked={spec.shadow} onChange={(shadow) => set({ shadow })} />
        </div>
      </div>
    </Card>
  )
}
