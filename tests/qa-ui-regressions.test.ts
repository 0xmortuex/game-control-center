import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// The renderer has no DOM test environment, so these read the component source for the two properties
// that were broken. The live behaviour is covered by scripts/a11y-audit.mjs (--dialogs).
const ui = readFileSync(new URL('../src/renderer/src/components/ui.tsx', import.meta.url), 'utf8')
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

  it('Modal leaves disabled fields out of its first-focus and Tab-trap lists', () => {
    const body = fn('Modal')
    expect(body).toContain('input:not(:disabled)')
    expect(body).toContain('textarea:not(:disabled)')
  })
})
