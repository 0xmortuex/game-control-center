/**
 * The getting-started help's memory (guide.json): the tour is offered once, offered again only for
 * a newer tour, never forced in safe mode, and a file that cannot be read is never overwritten.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyGuidePatch, createDefaultGuideFile, CURRENT_TOUR_VERSION, guideFileSchema, guidePatchSchema, shouldOfferTour, TOUR_STEPS } from '../src/shared/guide'
import { i18nFor } from '../src/shared/i18n'
import { GuideService } from '../src/main/guide/service'
import { dataFileSpec, inspectDataFile } from '../src/main/doctor/data-files'
import { validateIpcArgs } from '../src/main/ipc-validation'

let dir: string
let file: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-guide-test-'))
  file = path.join(dir, 'guide.json')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const svc = (over: { safeMode?: boolean; forceTour?: boolean } = {}): GuideService => new GuideService({ filePath: file, safeMode: false, forceTour: false, ...over })

describe('shouldOfferTour', () => {
  it('offers the tour on a first launch', () => {
    expect(shouldOfferTour(createDefaultGuideFile(), { safeMode: false, force: false })).toBe(true)
  })
  it('does not offer a tour that was already seen', () => {
    expect(shouldOfferTour({ ...createDefaultGuideFile(), tourSeenVersion: CURRENT_TOUR_VERSION }, { safeMode: false, force: false })).toBe(false)
  })
  it('offers a newer tour again, once', () => {
    const seen = { ...createDefaultGuideFile(), tourSeenVersion: 1 }
    expect(shouldOfferTour(seen, { safeMode: false, force: false, current: 2 })).toBe(true)
    expect(shouldOfferTour({ ...seen, tourSeenVersion: 2 }, { safeMode: false, force: false, current: 2 })).toBe(false)
  })
  it('stays shut in safe mode unless forced', () => {
    expect(shouldOfferTour(createDefaultGuideFile(), { safeMode: true, force: false })).toBe(false)
    expect(shouldOfferTour(createDefaultGuideFile(), { safeMode: true, force: true })).toBe(true)
  })
})

describe('guide file', () => {
  it('has the checklist open and the tour unseen by default', () => {
    expect(createDefaultGuideFile()).toEqual({ version: 1, boostGuideOpen: true, tourSeenVersion: 0 })
  })
  it('a tour version never goes backwards', () => {
    const f = { ...createDefaultGuideFile(), tourSeenVersion: 3 }
    expect(applyGuidePatch(f, { tourSeenVersion: 1 }).tourSeenVersion).toBe(3)
    expect(applyGuidePatch(f, { boostGuideOpen: false })).toMatchObject({ boostGuideOpen: false, tourSeenVersion: 3 })
  })
  it('refuses unknown keys in the file and in a request', () => {
    expect(guideFileSchema.safeParse({ ...createDefaultGuideFile(), extra: 1 }).success).toBe(false)
    expect(guidePatchSchema.safeParse({ tourSeenVersion: 1, extra: 1 }).success).toBe(false)
    expect(() => validateIpcArgs('guide:update', [{ tourSeenVersion: -1 }])).toThrow()
    expect(validateIpcArgs('guide:update', [{ boostGuideOpen: false }])).toEqual([{ boostGuideOpen: false }])
  })
})

describe('GuideService', () => {
  it('writes nothing until something changes', () => {
    const s = svc()
    expect(s.state()).toMatchObject({ offerTour: true, loadError: null })
    expect(fs.existsSync(file)).toBe(false)
  })

  it('remembers a finished tour and a closed checklist across restarts', () => {
    svc().update({ tourSeenVersion: CURRENT_TOUR_VERSION })
    svc().update({ boostGuideOpen: false })
    const again = svc().state()
    expect(again.offerTour).toBe(false)
    expect(again.file).toEqual({ version: 1, boostGuideOpen: false, tourSeenVersion: CURRENT_TOUR_VERSION })
  })

  it('does not offer the tour at every start when the file cannot be read, and does not overwrite it', () => {
    fs.writeFileSync(file, '{ not json')
    const s = svc()
    expect(s.state().offerTour).toBe(false)
    expect(s.state().loadError).toMatch(/not valid JSON/)
    expect(() => s.update({ boostGuideOpen: false })).toThrow(/not valid JSON/)
    expect(fs.readFileSync(file, 'utf8')).toBe('{ not json')
    s.resetBroken()
    expect(s.state().loadError).toBeNull()
    expect(s.state().offerTour).toBe(true)
    expect(fs.readdirSync(dir).some((n) => n.startsWith('guide.json.broken-'))).toBe(true)
  })

  it('refuses a file written by a newer app', () => {
    fs.writeFileSync(file, JSON.stringify({ version: 99, boostGuideOpen: true, tourSeenVersion: 0 }))
    expect(svc().state().loadError).toMatch(/newer version/)
  })

  it('in safe mode only offers the tour when forced', () => {
    expect(svc({ safeMode: true }).state().offerTour).toBe(false)
    expect(svc({ safeMode: true, forceTour: true }).state().offerTour).toBe(true)
  })
})

describe('the tour itself', () => {
  it('covers the pages the owner asked for, in a few short sentences each', () => {
    const pages = new Set(TOUR_STEPS.flatMap((s) => s.pages))
    for (const p of ['dashboard', 'games', 'library', 'boost', 'overlay', 'doctor', 'network', 'audio', 'tools'] as const) {
      expect(pages.has(p)).toBe(true)
    }
    for (const s of TOUR_STEPS) {
      const text = i18nFor('en').t(`assist.tour.${s.id}.text`)
      expect(text.split(/(?<=[.!?])\s/).length).toBeLessThanOrEqual(4)
      expect(text.length).toBeLessThan(260)
    }
  })
})

describe('Doctor', () => {
  it('knows guide.json, so its backup and checks include it', () => {
    const spec = dataFileSpec('guide.json')
    if (!spec) throw new Error('guide.json is not in the Doctor list')
    expect(inspectDataFile(spec, JSON.stringify(createDefaultGuideFile()))).toMatchObject({ state: 'ok', summary: ['tour not seen yet'] })
    expect(inspectDataFile(spec, JSON.stringify({ version: 1, boostGuideOpen: 'yes', tourSeenVersion: 0 })).state).toBe('invalid')
  })
})
