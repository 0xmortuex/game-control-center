import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { GLOSSARY, type GlossaryId } from '../../../shared/friendly'
import './friendly.css'

/**
 * A technical word with a plain explanation. Hover, focus or press it to see the explanation; Esc or
 * clicking elsewhere closes it. The words themselves come from the glossary in src/shared/friendly.ts.
 */
export function Term({ id, children }: { id: GlossaryId; children?: ReactNode }): ReactNode {
  const entry = GLOSSARY[id]
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const bubbleId = useId()
  const wrap = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setOpen(false)
        setPinned(false)
      }
    }
    const onDown = (e: MouseEvent): void => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) {
        setOpen(false)
        setPinned(false)
      }
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onDown)
    }
  }, [open])

  return (
    <span ref={wrap} style={{ position: 'relative', display: 'inline' }} onMouseEnter={() => setOpen(true)} onMouseLeave={() => !pinned && setOpen(false)}>
      <button
        type="button"
        className="term"
        aria-expanded={open}
        aria-describedby={open ? bubbleId : undefined}
        onFocus={() => setOpen(true)}
        onBlur={() => !pinned && setOpen(false)}
        onClick={() => {
          setPinned((p) => !p)
          setOpen(true)
        }}
      >
        {children ?? entry.label}
      </button>
      {open && (
        <span role="tooltip" id={bubbleId} className="term-bubble">
          <strong>{entry.label}</strong>
          {entry.text}
        </span>
      )}
    </span>
  )
}
