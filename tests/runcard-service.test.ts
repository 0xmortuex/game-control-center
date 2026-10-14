import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dataFileSpec, inspectDataFile } from '../src/main/doctor/data-files'
import { decodeCode, encodeCode, envelopeToFileText, RunCardError, sealCard } from '../src/main/runcard/codec'
import { RunCardService, type RunCardDeps } from '../src/main/runcard/service'
import { defaultInclude, MAX_STORED_CARDS, RUNCARDS_FILE, RUNCARD_FILE_SUFFIX } from '../src/shared/runcard'
import { sessionSummarySchema } from '../src/shared/sessions'
import { card, HARDWARE, session } from './runcard-fixtures'

let dir: string
let copied: string[]
let nextSave: string | null
let nextOpen: string | null
let seq = 0

function make(over: Partial<RunCardDeps> = {}): RunCardService {
  return new RunCardService({
    filePath: path.join(dir, RUNCARDS_FILE),
    appVersion: '1.0.0',
    now: () => new Date('2026-10-13T10:00:00Z'),
    newId: () => `rc-${seq++}`,
    sessions: () => [session()],
    gameLabel: () => 'VALORANT',
    boostFor: () => ({ preset: 'Competitive', tweaks: ['Minimum processor state'] }),
    hardware: () => Promise.resolve({ hardware: HARDWARE, problems: [] }),
    redact: (t) => t,
    chooseSavePath: () => Promise.resolve(nextSave),
    chooseOpenPath: () => Promise.resolve(nextOpen),
    copyText: (t) => copied.push(t),
    ...over
  })
}

const USER = { resolution: '1920x1080', preset: 'Low', note: 'ranked' }

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-runcard-test-'))
  copied = []
  nextSave = null
  nextOpen = null
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('run card service', () => {
  it('makes a card with every field and a code that reads back', async () => {
    const svc = make()
    const m = await svc.make('s-1', USER, defaultInclude())
    expect(m.envelope.card.hardware.gpu).toBe(HARDWARE.gpu)
    expect(m.envelope.card.settings.tweaks).toContain('Minimum processor state')
    expect(m.envelope.card.settings.tweaks).toContain('Gamma light')
    expect(m.code).not.toBeNull()
    expect(decodeCode(m.code as string)).toEqual(m.envelope)
  })

  it('a switched-off field is not in the file or the code', async () => {
    const svc = make()
    const m = await svc.make('s-1', USER, { ...defaultInclude(), gpu: false, cpu: false, note: false })
    expect(m.fileText).not.toContain('RTX 4070')
    expect(m.fileText).not.toContain('Ryzen')
    expect(m.fileText).not.toContain('ranked')
    const back = decodeCode(m.code as string)
    expect(back.card.hardware.gpu).toBeNull()
    expect(back.card.note).toBeNull()
  })

  it('writes a .gcc-runcard.json file atomically and reads it back', async () => {
    const svc = make()
    nextSave = path.join(dir, `out${RUNCARD_FILE_SUFFIX}`)
    expect(await svc.saveFile('s-1', USER, defaultInclude())).toBe(nextSave)
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
    nextOpen = nextSave
    const r = await svc.importFile()
    expect(r?.duplicate).toBe(false)
    expect(r?.card.via).toBe('file')
    expect(r?.card.envelope.card.game).toBe('VALORANT')
  })

  it('a cancelled save or open is null, not an error', async () => {
    const svc = make()
    expect(await svc.saveFile('s-1', USER, defaultInclude())).toBeNull()
    expect(await svc.importFile()).toBeNull()
  })

  it('copyCode puts the code on the clipboard', async () => {
    const svc = make()
    const code = await svc.copyCode('s-1', USER, defaultInclude())
    expect(copied).toEqual([code])
  })

  it('a session that is gone raises a sentence', async () => {
    await expect(make().make('s-404', USER, defaultInclude())).rejects.toThrow(/not in the history/)
  })

  it('reports missing frame data and hardware problems as notes', async () => {
    const svc = make({ sessions: () => [session({ summary: null })], hardware: () => Promise.resolve({ hardware: { ...HARDWARE, gpu: null }, problems: ['The graphics card model could not be read.'] }) })
    const p = await svc.prepare('s-1', USER)
    expect(p.card.avgFps).toBeNull()
    expect(p.card.lag).toBeNull()
    expect(p.notes.join(' ')).toMatch(/no frame data/)
    expect(p.notes.join(' ')).toMatch(/graphics card model could not be read/)
  })
})

describe('imported cards', () => {
  const e = (fps: number, createdAt = '2026-10-13T10:00:00Z') => envelopeToFileText(sealCard(card({ avgFps: fps }), '1.0.0', new Date(createdAt)))

  it('keeps an imported card, ignores the same card twice, and deletes', () => {
    const svc = make()
    const a = svc.importText(e(100))
    expect(a.duplicate).toBe(false)
    expect(svc.importText(e(100)).duplicate).toBe(true)
    expect(svc.list()).toHaveLength(1)
    expect(svc.remove(a.card.id)).toEqual([])
  })

  it('survives a restart', () => {
    make().importText(e(100))
    expect(make().list()).toHaveLength(1)
  })

  it(`keeps at most ${MAX_STORED_CARDS} and drops the oldest`, () => {
    const svc = make()
    for (let i = 0; i < MAX_STORED_CARDS + 5; i++) svc.importText(e(50 + i))
    const list = svc.list()
    expect(list).toHaveLength(MAX_STORED_CARDS)
    expect(list[0]?.envelope.card.avgFps).toBe(50 + MAX_STORED_CARDS + 4)
    expect(list.some((c) => c.envelope.card.avgFps === 50)).toBe(false)
  })

  it('refuses a bad card without storing anything', () => {
    const svc = make()
    expect(() => svc.importText('GCC-RC1-AAAAAAAA')).toThrow(RunCardError)
    expect(() => svc.importText('{"format":"gcc-runcard"}')).toThrow(RunCardError)
    expect(svc.list()).toEqual([])
  })

  it('a card file over the size limit is refused before it is read', async () => {
    nextOpen = path.join(dir, 'big.json')
    fs.writeFileSync(nextOpen, ' '.repeat(70_000))
    await expect(make().importFile()).rejects.toThrow(/never over 64 KB/)
  })

  it('imported cards never change anything else (only runcards.json is written)', () => {
    const svc = make()
    svc.importText(e(100))
    expect(fs.readdirSync(dir)).toEqual([RUNCARDS_FILE])
  })

  it('a code and a file of the same card are the same card', () => {
    const env = sealCard(card(), '1.0.0', new Date('2026-10-13T10:00:00Z'))
    const svc = make()
    svc.importText(encodeCode(env))
    expect(svc.importText(envelopeToFileText(env)).duplicate).toBe(true)
  })
})

describe('runcards.json and the Doctor', () => {
  it('is one of the files the Doctor and the backup know', () => {
    const spec = dataFileSpec(RUNCARDS_FILE)
    expect(spec?.label).toMatch(/Run Cards/)
    const svc = make()
    svc.importText(envelopeToFileText(sealCard(card(), '1.0.0', new Date())))
    const r = inspectDataFile(spec as NonNullable<typeof spec>, fs.readFileSync(path.join(dir, RUNCARDS_FILE), 'utf8'))
    expect(r).toEqual({ state: 'ok', version: 1, summary: ['1 imported card'] })
  })

  it('reports a newer file version and a damaged file instead of overwriting', () => {
    const spec = dataFileSpec(RUNCARDS_FILE) as NonNullable<ReturnType<typeof dataFileSpec>>
    expect(inspectDataFile(spec, '{"version":9,"cards":[]}')).toEqual({ state: 'newer', version: 9, known: 1 })
    expect(inspectDataFile(spec, '{"version":1,"cards":[{"id":"x"}]}').state).toBe('invalid')
    fs.writeFileSync(path.join(dir, RUNCARDS_FILE), '{broken')
    const svc = make()
    expect(svc.loadError).toMatch(/not valid JSON/)
    expect(() => svc.importText(envelopeToFileText(sealCard(card(), '1.0.0', new Date())))).toThrow()
    expect(fs.readFileSync(path.join(dir, RUNCARDS_FILE), 'utf8')).toBe('{broken')
  })
})

describe('sessions.json migration safety', () => {
  it('an older summary without a histogram is still valid, and one with a histogram is too', () => {
    const base = { frames: 100, avgFps: 60, low1Fps: 40, low01Fps: null, spikes: 0, maxFrametimeMs: 30, avgCpuLoad: null, avgGpuLoad: null }
    expect(sessionSummarySchema.safeParse(base).success).toBe(true)
    expect(sessionSummarySchema.safeParse({ ...base, histogram: new Array<number>(24).fill(0) }).success).toBe(true)
    expect(sessionSummarySchema.safeParse({ ...base, histogram: [1, 2, 3] }).success).toBe(false)
  })
})

