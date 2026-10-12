import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { COLOR_PALETTE } from '../../../../shared/crosshair-presets'

/** A slider and a number box for one value. Both are native inputs, so they work with the keyboard. */
export function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  unit = '',
  hint,
  onChange
}: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  unit?: string
  hint?: string
  onChange: (v: number) => void
}): ReactNode {
  const id = useId()
  const clamp = (n: number): number => Math.min(max, Math.max(min, n))
  return (
    <div className="field">
      <label htmlFor={id}>
        {label}: <strong>{`${value}${unit}`}</strong>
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
          aria-label={`${label}, exact value${unit ? ` in ${unit.trim()}` : ''}`}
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
            aria-label={`${c.name} ${c.hex}`}
            title={`${c.name} ${c.hex}`}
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
          aria-label={`${label} as a hex colour, for example #00ff66`}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${id}-err` : undefined}
          onChange={(e) => {
            setText(e.target.value)
            const mm = HEX_RE.exec(e.target.value.trim())
            if (mm?.[1]) onChange(`#${mm[1].toLowerCase()}`)
          }}
        />
        <input type="color" className="xh-picker" value={value} aria-label={`${label}: open the colour picker`} onChange={(e) => onChange(e.target.value.toLowerCase())} />
      </div>
      {invalid && (
        <span className="hint xh-error" id={`${id}-err`} role="alert">
          That is not a colour. Use six hex digits, like #00ff66.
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
      aria-label={`Pixel grid, ${size} by ${size}. Use the arrow keys to move and Space to switch a pixel on or off.`}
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
            aria-label={`Row ${r + 1}, column ${c + 1}`}
            onFocus={() => setActive(i)}
            onKeyDown={(e) => onKey(e, i)}
            onClick={() => onToggle(r, c)}
          />
        )
      })}
    </div>
  )
}
