import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// app.ts cannot be loaded without Electron, so this reads it: the tray is rebuilt from several places
// (status, data, mic, sounds), and every one of them must pass the microphone entries or they vanish.
describe('tray rebuilds', () => {
  const src = readFileSync(new URL('../src/main/app.ts', import.meta.url), 'utf8')

  it('every updateTray call in app.ts passes the microphone items', () => {
    const calls = src.split(/\r?\n/).filter((l) => l.includes('updateTray(tray'))
    expect(calls.length).toBeGreaterThanOrEqual(4)
    for (const call of calls) expect(call, call).toContain('mic.trayItems()')
  })
})
