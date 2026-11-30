import { useState, type ReactNode } from 'react'
import { Eye, EyeOff, Save, SaveAll } from 'lucide-react'
import { CROSSHAIR_LIMITS, CROSSHAIR_STYLES, type CrosshairSpec, type CrosshairStyle } from '../../../../shared/schemas'
import { blankGrid, crosshairStyleLabel, gridFromRows, resizeGrid, toggleCell } from '../../../../shared/crosshair-presets'
import { buildLayout } from '../../../../shared/crosshair-geometry'
import { Button, Card, Field, Segmented, SwitchRow } from '../../components/ui'
import { CrosshairSvg } from '../../components/CrosshairSvg'
import { useI18n } from '../../i18n'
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
  const { t, fmt } = useI18n()
  const [backdrop, setBackdrop] = useState<Backdrop>('dark')
  const [zoom, setZoom] = useState(4)
  const set = (patch: Partial<CrosshairSpec>): void => onSpec({ ...spec, ...patch })
  const layout = buildLayout(spec)
  const s = spec.style
  const hasArms = s === 'cross' || s === 'gap-cross' || s === 't-shape' || s === 'chevron'
  const lengthLabel = s === 'ring' ? t('crosshair.designer.radius') : s === 'square' ? t('crosshair.designer.halfSize') : t('crosshair.designer.armLength')
  const thicknessLabel = s === 'dot' ? t('crosshair.designer.dotSize') : s === 'grid' ? t('crosshair.designer.cellSize') : t('crosshair.designer.thickness')
  const view = { w: 128, h: 88 }

  return (
    <Card title={t('crosshair.designer.title')} icon={Eye} className="span-all">
      <div className="xh-designer">
        <div className="stack">
          <div className="row between">
            <Segmented<Backdrop>
              label={t('crosshair.designer.backdrop')}
              value={backdrop}
              onChange={setBackdrop}
              options={[
                { value: 'dark', label: t('crosshair.designer.backdrop.dark') },
                { value: 'light', label: t('crosshair.designer.backdrop.light') },
                { value: 'game', label: t('crosshair.designer.backdrop.game') }
              ]}
            />
            <Segmented<string>
              label={t('crosshair.designer.zoom')}
              value={String(zoom)}
              onChange={(v) => setZoom(Number(v))}
              options={[2, 4, 6, 8].map((z) => ({ value: String(z), label: t('crosshair.unit.scale', { value: fmt.number(z) }) }))}
            />
          </div>
          <div className={`xh-preview xh-bg-${backdrop}`} role="img" aria-label={t(`crosshair.designer.previewAria.${backdrop}`, { zoom: fmt.number(zoom) })}>
            <CrosshairSvg spec={spec} viewW={view.w} viewH={view.h} unit={zoom} />
          </div>
          <p className="small muted" style={{ margin: 0 }}>
            {t('crosshair.designer.realSize', { size: fmt.number(2 * layout.halfExtent) })}
          </p>
          <div className="row">
            {previewOnScreen ? (
              <Button icon={EyeOff} onClick={onHide}>
                {t('crosshair.designer.hideFromScreen')}
              </Button>
            ) : (
              <Button variant="primary" icon={Eye} onClick={onShow}>
                {t('crosshair.designer.showOnScreen')}
              </Button>
            )}
          </div>
          <Field label={t('crosshair.designer.name')} htmlFor="xh-name" hint={editingName ? t('crosshair.designer.editing', { name: editingName }) : t('crosshair.designer.newDesign')}>
            <input id="xh-name" className="input" value={name} maxLength={40} onChange={(e) => onName(e.target.value)} />
          </Field>
          <div className="row">
            {editingName && (
              <Button variant="primary" icon={Save} disabled={!dirty && name.trim() === editingName} onClick={onSave}>
                {t('crosshair.designer.saveChanges')}
              </Button>
            )}
            <Button icon={SaveAll} variant={editingName ? 'default' : 'primary'} disabled={name.trim() === ''} onClick={onSaveNew}>
              {t('crosshair.designer.saveAsNew')}
            </Button>
          </div>
        </div>

        <div className="stack xh-controls">
          <Field label={t('crosshair.designer.style')} htmlFor="xh-style">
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
                  {crosshairStyleLabel(v, t)}
                </option>
              ))}
            </select>
          </Field>

          {(hasArms || s === 'ring' || s === 'square') && (
            <NumberField label={lengthLabel} value={spec.armLength} min={L.armLength.min} max={L.armLength.max} unit="px" onChange={(armLength) => set({ armLength })} />
          )}
          <NumberField label={thicknessLabel} value={spec.thickness} min={L.thickness.min} max={L.thickness.max} unit="px" onChange={(thickness) => set({ thickness })} />
          {(s === 'gap-cross' || s === 't-shape' || s === 'chevron') && (
            <NumberField label={t('crosshair.designer.gap')} value={spec.gap} min={L.gap.min} max={L.gap.max} unit="px" hint={t('crosshair.designer.gapHint')} onChange={(gap) => set({ gap })} />
          )}
          {s === 'chevron' && (
            <NumberField label={t('crosshair.designer.rotation')} value={spec.rotation} min={L.rotation.min} max={L.rotation.max} unit="degrees" onChange={(rotation) => set({ rotation })} />
          )}

          {s === 'grid' && (
            <div className="stack">
              <NumberField
                label={t('crosshair.designer.gridSize')}
                value={spec.grid.size}
                min={L.gridSize.min}
                max={L.gridSize.max}
                unit="cells"
                onChange={(n) => set({ grid: resizeGrid(spec.grid, n) })}
              />
              <PixelGrid size={spec.grid.size} cells={spec.grid.cells} onToggle={(r, c) => set({ grid: toggleCell(spec.grid, r, c) })} />
              <div className="row">
                <Button size="small" onClick={() => set({ grid: blankGrid(spec.grid.size) })}>
                  {t('crosshair.designer.clear')}
                </Button>
                <Button
                  size="small"
                  onClick={() => set({ grid: { size: spec.grid.size, cells: [...spec.grid.cells].map((c) => (c === '1' ? '0' : '1')).join('') } })}
                >
                  {t('crosshair.designer.invert')}
                </Button>
                <Button size="small" onClick={() => set({ grid: gridFromRows(['00100', '00100', '11111', '00100', '00100']) })}>
                  {t('crosshair.designer.startPlus')}
                </Button>
              </div>
            </div>
          )}

          {s !== 'dot' && s !== 'grid' && (
            <div className="stack tight">
              <SwitchRow title={t('crosshair.designer.centreDot')} checked={spec.centerDot.enabled} onChange={(enabled) => set({ centerDot: { ...spec.centerDot, enabled } })} />
              {spec.centerDot.enabled && (
                <NumberField label={t('crosshair.designer.centreDotSize')} value={spec.centerDot.size} min={L.dotSize.min} max={L.dotSize.max} unit="px" onChange={(size) => set({ centerDot: { ...spec.centerDot, size } })} />
              )}
            </div>
          )}

          <ColorField label={t('crosshair.designer.colour')} value={spec.color} onChange={(color) => set({ color })} />
          <NumberField
            label={t('crosshair.designer.opacity')}
            value={Math.round(spec.opacity * 100)}
            min={Math.round(L.opacity.min * 100)}
            max={100}
            step={5}
            unit="percent"
            onChange={(p) => set({ opacity: p / 100 })}
          />
          <NumberField
            label={t('crosshair.designer.sizeScale')}
            value={spec.scale}
            min={L.scale.min}
            max={L.scale.max}
            step={0.25}
            unit="scale"
            hint={t('crosshair.designer.sizeScaleHint')}
            onChange={(scale) => set({ scale })}
          />

          <div className="stack tight">
            <SwitchRow title={t('crosshair.designer.outline')} checked={spec.outline.enabled} onChange={(enabled) => set({ outline: { ...spec.outline, enabled } })} />
            {spec.outline.enabled && (
              <>
                <NumberField
                  label={t('crosshair.designer.outlineThickness')}
                  value={spec.outline.thickness}
                  min={L.outlineThickness.min}
                  max={L.outlineThickness.max}
                  unit="px"
                  onChange={(thickness) => set({ outline: { ...spec.outline, thickness } })}
                />
                <ColorField label={t('crosshair.designer.outlineColour')} value={spec.outline.color} onChange={(color) => set({ outline: { ...spec.outline, color } })} />
              </>
            )}
          </div>
          <SwitchRow title={t('crosshair.designer.shadow')} desc={t('crosshair.designer.shadowDesc')} checked={spec.shadow} onChange={(shadow) => set({ shadow })} />
        </div>
      </div>
    </Card>
  )
}
