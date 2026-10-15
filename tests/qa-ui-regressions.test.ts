import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// The renderer has no DOM test environment, so these read the component source for the two properties
// that were broken. The live behaviour is covered by scripts/a11y-audit.mjs (--dialogs).
const ui = readFileSync(new URL('../src/renderer/src/components/ui.tsx', import.meta.url), 'utf8')
const css = readFileSync(new URL('../src/renderer/src/styles.css', import.meta.url), 'utf8')
const fn = (name: string): string => {
  const start = ui.indexOf(`export function ${name}(`)
  expect(start, `${name} exists`).toBeGreaterThan(-1)
  const next = ui.indexOf('\nexport function ', start + 10)
  return ui.slice(start, next === -1 ? undefined : next)
}

describe('shared UI components', () => {
  it('AsyncButton re-arms its mounted flag, so React StrictMode does not leave it busy forever', () => {
    const body = fn('AsyncButton')
    expect(body).toMatch(/useEffect\(\(\) => \{\s*mounted\.current = true/)
  })

  it('Modal does not re-run its focus effect when the parent hands it a new onClose', () => {
    const body = fn('Modal')
    expect(body).toContain('onCloseRef')
    expect(body).not.toMatch(/\}, \[onClose\]\)/)
    expect(body).toMatch(/\}, \[\]\)/)
  })

  it('Modal is drawn into document.body, so a card with a backdrop-filter cannot clip it (2026-10-15)', () => {
    // position: fixed follows an ancestor that has backdrop-filter; a dialog opened from inside a card was
    // clipped to that card and its buttons were off screen.
    const body = fn('Modal')
    expect(body).toContain('return createPortal(')
    expect(body).toContain('document.body')
    expect(ui).toContain("import { createPortal } from 'react-dom'")
  })

  it('Modal leaves disabled fields out of its first-focus and Tab-trap lists', () => {
    const body = fn('Modal')
    expect(body).toContain('input:not(:disabled)')
    expect(body).toContain('textarea:not(:disabled)')
  })

  it('Badge cuts a label that is wider than its card instead of widening the card', () => {
    expect(fn('Badge')).toContain('badge-text')
    expect(css).toMatch(/\.badge \.badge-text \{[^}]*text-overflow: ellipsis/)
  })

  it('a stack is one shrinkable column, so a long device name cannot push its card wider than the page', () => {
    expect(css).toMatch(/\.stack \{[^}]*grid-template-columns: minmax\(0, 1fr\)/)
  })

  it('the sidebar scrolls and tightens on a short window, so the helper footer is never cut off', () => {
    expect(css).toMatch(/\.sidebar \{[^}]*overflow-y: auto/)
    expect(css).toMatch(/@media \(max-height: 760px\) \{\s*\.sidebar \{/)
  })

  it('segmented groups wrap inside a narrow card (the five microphone presets ran out of it at 980 wide)', () => {
    expect(css).toMatch(/\.segmented \{[^}]*flex-wrap: wrap;[^}]*max-width: 100%/)
  })

  it('the window has a skip link that moves focus to the page, so a keyboard user does not tab through 16 controls on every page', () => {
    const main = readFileSync(new URL('../src/renderer/src/main.tsx', import.meta.url), 'utf8')
    expect(main).toMatch(/className="skip-link"/)
    expect(main).toMatch(/<main className="content" id="main" tabIndex=\{-1\}/)
    // the link comes first in the document, before the title bar buttons and the sidebar
    expect(main.indexOf('skip-link')).toBeLessThan(main.indexOf('<TitleBar />'))
    expect(css).toMatch(/\.skip-link:focus \{[^}]*transform: none/)
  })

  it('the microphone waveform canvas follows its displayed size and the display scale (it was a fixed 640x96 bitmap, blurry at 125-200%)', () => {
    const live = readFileSync(new URL('../src/renderer/src/pages/MicrophoneLive.tsx', import.meta.url), 'utf8')
    expect(live).not.toMatch(/<canvas[^>]*width=\{640\}/)
    expect(live).toContain('devicePixelRatio')
    expect(live).toContain("addEventListener('resize'")
  })

  it('a switch row ties its explanation to the switch, so a screen reader reads it with the control', () => {
    expect(fn('Switch')).toContain('aria-describedby={describedBy}')
    expect(fn('SwitchRow')).toContain('describedBy={desc ? id : undefined}')
  })

  it('a card head wraps its badges and buttons under a long title instead of squeezing the title into three lines', () => {
    expect(css).toMatch(/\.card-head \{[^}]*flex-wrap: wrap/)
  })

  it('the gamma curve previews shrink with their card instead of sticking out of it at 980 wide', () => {
    const gamma = readFileSync(new URL('../src/renderer/src/pages/Gamma.tsx', import.meta.url), 'utf8')
    expect(gamma).toContain("maxWidth: '100%'")
    expect(css).toMatch(/\.preset \{[^}]*grid-template-columns: minmax\(0, 1fr\)/)
  })

  it('a tall dialog keeps its buttons in view (sticky footer) instead of scrolling them away', () => {
    expect(css).toMatch(/\.modal > \.btn-row:last-child \{[^}]*position: sticky/)
  })

  it('a segmented button keeps its label on one line (the group wraps instead)', () => {
    expect(css).toMatch(/\.segmented button \{[^}]*white-space: nowrap/)
  })
})
