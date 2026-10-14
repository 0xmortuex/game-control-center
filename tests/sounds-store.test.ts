import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDefaultSoundsFile } from '../src/shared/sounds'
import { parseSoundsFile, SoundsFileError, SoundsStore } from '../src/main/sounds/store'

let dir: string
let file: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-sounds-store-'))
  file = path.join(dir, 'sounds.json')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('sounds.json versions', () => {
  it('reads version 1', () => {
    const r = parseSoundsFile(createDefaultSoundsFile())
    expect(r.migratedFrom).toBeNull()
  })

  it('refuses a file written by a newer app, saying so', () => {
    expect(() => parseSoundsFile({ ...createDefaultSoundsFile(), version: 2 })).toThrow(/newer version/)
  })

  it('refuses a file with no version or a bad one', () => {
    expect(() => parseSoundsFile({})).toThrow(SoundsFileError)
    expect(() => parseSoundsFile({ version: 0 })).toThrow(SoundsFileError)
    expect(() => parseSoundsFile({ version: 'one' })).toThrow(SoundsFileError)
    expect(() => parseSoundsFile(null)).toThrow(SoundsFileError)
  })

  it('names the first schema problem', () => {
    const f = createDefaultSoundsFile() as unknown as Record<string, unknown>
    f['settings'] = { ...(f['settings'] as object), masterVolume: 7 }
    expect(() => parseSoundsFile(f)).toThrow(/settings\.masterVolume/)
  })
})

describe('SoundsStore', () => {
  it('a missing file is the empty library and nothing is written yet', () => {
    const s = SoundsStore.open(file)
    expect(s.loadError).toBeNull()
    expect(s.get().sounds).toEqual([])
    expect(fs.existsSync(file)).toBe(false)
  })

  it('writes atomically and reads back the same data', () => {
    const s = SoundsStore.open(file)
    s.update((f) => ({ ...f, categories: [{ id: 'memes', name: 'Memes', nextHotkey: null, randomHotkey: null, color: 'slate' }] }))
    expect(fs.readdirSync(dir)).toEqual(['sounds.json'])
    expect(SoundsStore.open(file).get().categories[0]?.name).toBe('Memes')
  })

  it('rejects a change that breaks the schema and keeps the old data', () => {
    const s = SoundsStore.open(file)
    expect(() => s.update((f) => ({ ...f, settings: { ...f.settings, masterVolume: 5 } }))).toThrow()
    expect(s.get().settings.masterVolume).toBe(0.8)
    expect(fs.existsSync(file)).toBe(false)
  })

  it('does not touch an unreadable file, refuses changes, and offers to move it aside', () => {
    fs.writeFileSync(file, '{ not json')
    const s = SoundsStore.open(file)
    expect(s.loadError).toMatch(/not valid JSON/)
    expect(() => s.update((f) => f)).toThrow(/Keep a copy and start fresh/)
    expect(fs.readFileSync(file, 'utf8')).toBe('{ not json')
    const aside = s.resetBroken(() => 123)
    expect(aside).toBe(`${file}.broken-123`)
    expect(fs.readFileSync(aside, 'utf8')).toBe('{ not json')
    expect(s.loadError).toBeNull()
    s.update((f) => f)
    expect(fs.existsSync(file)).toBe(true)
  })

  it('treats a newer-version file as unusable but keeps it byte for byte', () => {
    const text = JSON.stringify({ ...createDefaultSoundsFile(), version: 9 })
    fs.writeFileSync(file, text)
    const s = SoundsStore.open(file)
    expect(s.loadError).toMatch(/newer version/)
    expect(fs.readFileSync(file, 'utf8')).toBe(text)
  })

  it('refuses to reset a readable file', () => {
    expect(() => SoundsStore.open(file).resetBroken()).toThrow(/nothing to reset/)
  })

  it('never touches data.json next to it', () => {
    fs.writeFileSync(path.join(dir, 'data.json'), 'KEEP')
    const s = SoundsStore.open(file)
    s.update((f) => f)
    expect(fs.readFileSync(path.join(dir, 'data.json'), 'utf8')).toBe('KEEP')
  })
})
