import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { COLOR_PALETTE } from '../../../../shared/crosshair-presets'
import { useI18n } from '../../i18n'

/** The unit a NumberField shows its value in. */
export type FieldUnit = 'px' | 'degrees' | 'cells' | 'percent' | 'scale'

/** A slider and a number box for one value. Both are native inputs, so they work with the keyboard. */
export function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  unit,
  hint,
  onChange
}: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  unit?: FieldUnit
  hint?: string
  onChange: (v: number) => void
}): ReactNode {
  const { t, fmt } = useI18n()
  const id = useId()
  const clamp = (n: number): number => Math.min(max, Math.max(min, n))
  const n = fmt.number(value)
  const shown =
    unit === 'px'
      ? t('crosshair.unit.px', { value: n })
      : unit === 'degrees'
        ? t('crosshair.unit.degrees', { value: n })
        : unit === 'cells'
          ? t('crosshair.unit.cells', { value: n })
          : unit === 'scale'
            ? t('crosshair.unit.scale', { value: n })
            : unit === 'percent'
              ? fmt.percent(value)
              : n
  const unitName =
    unit === 'px' ? 'px' : unit === 'degrees' ? t('crosshair.unitName.degrees') : unit === 'cells' ? t('crosshair.unitName.cells') : unit === 'percent' ? '%' : unit === 'scale' ? 'x' : null
  return (
    <div className="field">
      <label htmlFor={id}>
        {label}: <strong>{shown}</strong>
      </label>
      <div className="row xh-num">
        <input id={id} type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(clamp(Number(e.target.value)))} />
        <input
          className="input xh-number"
          type="number"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-label={unitName === null ? t('crosshair.field.exact', { label }) : t('crosshair.field.exactIn', { label, unit: unitName })}
          onChange={(e) => {
            if (e.target.value === '') return
            const n = Number(e.target.value)
            if (Number.isFinite(n)) onChange(clamp(n))
          }}
        />
      </div>
      {hint && <span className="hint">{hint}</span>}
    </div>
  )
}

const HEX_RE = /^#?([0-9a-fA-F]{6})$/

/** A colour: palette buttons, a hex box that says when it is not valid, and the system colour picker. */
export function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (hex: string) => void }): ReactNode {
  const { t } = useI18n()
  const id = useId()
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  const m = HEX_RE.exec(text.trim())
  const invalid = text.trim() !== '' && !m
  return (
    <div className="field">
      <span className="label" id={`${id}-l`}>
        {label}
      </span>
      <div className="xh-swatches" role="group" aria-labelledby={`${id}-l`}>
        {COLOR_PALETTE.map((c) => (
          <button
            key={c.hex}
            type="button"
            className="xh-swatch"
            style={{ background: c.hex }}
            aria-label={`${t(`crosshair.color.${c.id}`)} ${c.hex}`}
            title={`${t(`crosshair.color.${c.id}`)} ${c.hex}`}
            aria-pressed={c.hex === value}
            onClick={() => onChange(c.hex)}
          />
        ))}
      </div>
      <div className="row">
        <input
          className="input mono xh-hex"
          value={text}
          maxLength={7}
          spellCheck={false}
          aria-label={t('crosshair.color.hexAria', { label })}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${id}-err` : undefined}
          onChange={(e) => {
            setText(e.target.value)
            const mm = HEX_RE.exec(e.target.value.trim())
            if (mm?.[1]) onChange(`#${mm[1].toLowerCase()}`)
          }}
        />
        <input type="color" className="xh-picker" value={value} aria-label={t('crosshair.color.pickerAria', { label })} onChange={(e) => onChange(e.target.value.toLowerCase())} />
      </div>
      {invalid && (
        <span className="hint xh-error" id={`${id}-err`} role="alert">
          {t('crosshair.color.invalid')}
        </span>
      )}
    </div>
  )
}

/**
 * The custom pixel grid. One tab stop; arrow keys move between cells, Space or Enter flips one,
 * Home/End go to the row's ends.
 */
export function PixelGrid({ size, cells, onToggle }: { size: number; cells: string; onToggle: (row: number, col: number) => void }): ReactNode {
  const { t } = useI18n()
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const [active, setActive] = useState(0)
  const clampedActive = Math.min(active, size * size - 1)
  const move = (to: number): void => {
    const i = Math.min(size * size - 1, Math.max(0, to))
    setActive(i)
    refs.current[i]?.focus()
  }
  const onKey = (e: KeyboardEvent, i: number): void => {
    const r = Math.floor(i / size)
    const c = i % size
    const key = e.key
    if (key === 'ArrowRight' && c < size - 1) move(i + 1)
    else if (key === 'ArrowLeft' && c > 0) move(i - 1)
    else if (key === 'ArrowDown' && r < size - 1) move(i + size)
    else if (key === 'ArrowUp' && r > 0) move(i - size)
    else if (key === 'Home') move(r * size)
    else if (key === 'End') move(r * size + size - 1)
    else return
    e.preventDefault()
  }
  return (
    <div
      className="xh-grid"
      role="group"
      aria-label={t('crosshair.grid.aria', { size })}
      style={{ gridTemplateColumns: `repeat(${size}, 1fr)` }}
    >
      {Array.from({ length: size * size }, (_, i) => {
        const r = Math.floor(i / size)
        const c = i % size
        return (
          <button
            key={i}
            ref={(el) => {
              refs.current[i] = el
            }}
            type="button"
            className="xh-cell"
            tabIndex={i === clampedActive ? 0 : -1}
            aria-pressed={cells[i] === '1'}
            aria-label={t('crosshair.grid.cell', { row: r + 1, col: c + 1 })}
            onFocus={() => setActive(i)}
            onKeyDown={(e) => onKey(e, i)}
            onClick={() => onToggle(r, c)}
          />
        )
      })}
    </div>
  )
}
