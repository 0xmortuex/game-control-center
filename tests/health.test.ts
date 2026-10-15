// health: begin (hardware health watchdog)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDefaultHealthFile, HEALTH_FILE, HEALTH_MANUAL_GAP_MS, HEALTH_MAX_DAYS, healthFileSchema, type HealthDay } from '../src/shared/health'
import { dataFileSpec, inspectDataFile } from '../src/main/doctor/data-files'
import { parseEvents, parsePower, parseStorage, HealthParseError } from '../src/main/health/parse'
import { diskItem, eventItems, powerItems, spaceItems, THRESHOLDS } from '../src/main/health/evaluate'
import { recordDay, sustainedHotDisks, trendNotes } from '../src/main/health/trend'
import { fixtureReaders } from '../src/main/health/readers'
import { HealthService, type HealthReaders } from '../src/main/health/service'
import { KIND_SCHEMAS } from '../src/shared/pcbb'
import type { PcbbEventInput } from '../src/shared/pcbb'

const M = 'GCCHEALTH1 '
function one<T>(a: readonly T[]): T {
  const x = a[0]
  if (x === undefined) throw new Error('expected one element')
  return x
}

const HEALTHY_STORAGE =
  M + JSON.stringify([{ id: '0', name: 'KIOXIA EXCERIA', media: 'SSD', health: 'Healthy', op: 'OK', wear: 3, temp: 41, re: 0, we: 0, poh: 1200 }])
const WARNING_STORAGE =
  M + JSON.stringify([{ id: '1', name: 'Old Drive', media: 'HDD', health: 'Warning', op: 'OK', wear: null, temp: 58, re: 12, we: 3, poh: 40000 }])
// What this PC really returned: counters empty (they need administrator rights here).
const MISSING_STORAGE = M + JSON.stringify([{ id: '0', name: 'Samsung SSD 870 EVO 500GB', media: 'SSD', health: 'Healthy', op: 'OK', wear: null, temp: null, re: null, we: null, poh: null }])
const NO_EVENTS = M + JSON.stringify({ whea: { n: 0, err: null }, shutdowns: { n: 0, err: null }, storage: { n: 0, err: null }, gpuResets: { n: 0, err: null } })
const BAD_EVENTS = M + JSON.stringify({ whea: { n: 4, err: null }, shutdowns: { n: 1, err: null }, storage: { n: 0, err: null }, gpuResets: { n: null, err: 'AccessDenied' } })
const DESKTOP_POWER = M + JSON.stringify({ battery: { present: false, designMWh: null, fullMWh: null, err: 'HRESULT 0x80041010,Microsoft.Management.Infrastructure.CimCmdlets.GetCimInstanceCommand' }, zone: { tempC: null, err: 'HRESULT 0x80041003,Microsoft.Management.Infrastructure.CimCmdlets.GetCimInstanceCommand' } })
const LAPTOP_POWER = M + JSON.stringify({ battery: { present: true, designMWh: 50000, fullMWh: 28000, err: null }, zone: { tempC: 48.5, err: null } })

describe('parsers', () => {
  it('reads a healthy drive', () => {
    const [d] = parseStorage(HEALTHY_STORAGE)
    expect(d).toMatchObject({ id: '0', status: 'healthy', wearPct: 3, tempC: 41, countersAvailable: true })
  })

  it('reads a warning drive and keeps counters', () => {
    const [d] = parseStorage(WARNING_STORAGE)
    expect(d).toMatchObject({ status: 'warning', wearPct: null, readErrors: 12, writeErrors: 3 })
  })

  it('treats empty counters as missing, never as zero', () => {
    const [d] = parseStorage(MISSING_STORAGE)
    expect(d?.status).toBe('healthy')
    expect(d?.wearPct).toBeNull()
    expect(d?.readErrors).toBeNull()
    expect(d?.countersAvailable).toBe(false)
  })

  it('ignores noise around the marker line and a BOM, and accepts numeric status', () => {
    const text = `${String.fromCharCode(0xfeff)}WARNING: something localized (not English)\r\n${M}{"id":"2","name":"X","media":"SSD","health":"2","wear":"7","temp":"0"}\r\n`
    const d = parseStorage(text)[0]
    expect(d).toMatchObject({ status: 'unhealthy', wearPct: 7, tempC: null })
  })

  it('a localized or unknown status is "unknown" with the raw text kept', () => {
    const [d] = parseStorage(M + JSON.stringify([{ id: '0', name: 'D', media: 'SSD', health: 'Sain', wear: 1 }]))
    expect(d).toMatchObject({ status: 'unknown', statusRaw: 'Sain' })
  })

  it('raises a plain error for garbled, cut-off or empty output', () => {
    expect(() => parseStorage('')).toThrow(HealthParseError)
    expect(() => parseStorage('')).toThrow(/printed nothing/)
    expect(() => parseStorage(`${M}[{"id":"0","na`)).toThrow(/cut off or garbled/)
    expect(() => parseStorage('ÿþg\u0000a\u0000r')).toThrow(HealthParseError)
    expect(() => parseEvents(`${M}{"whea":1}`)).toThrow(/four counts/)
    expect(() => parsePower(`${M}[]`)).toThrow(/did not have the parts/)
  })

  it('parses the event counts with a failed query as null', () => {
    const e = parseEvents(BAD_EVENTS)
    expect(e.whea.n).toBe(4)
    expect(e.gpuResets).toEqual({ n: null, error: 'AccessDenied' })
  })

  it('tells "no battery" and "needs administrator" apart from real errors', () => {
    const p = parsePower(DESKTOP_POWER)
    expect(p.battery.absent).toBe(true)
    expect(p.battery.error).toBeNull()
    expect(p.zone.needsAdmin).toBe(true)
    const other = parsePower(M + JSON.stringify({ battery: { present: false, err: 'Timeout' }, zone: { tempC: null, err: 'Timeout' } }))
    expect(other.battery.absent).toBe(false)
    expect(other.battery.error).toBe('Timeout')
    expect(other.zone.needsAdmin).toBe(false)
  })
})

describe('verdicts', () => {
  it('a healthy drive is OK', () => {
    const it0 = diskItem(one(parseStorage(HEALTHY_STORAGE)), false)
    expect(it0.verdict).toBe('ok')
    expect(it0.todo).toBeNull()
  })

  it('a warning drive is "act soon" and says what to do without doing it', () => {
    const it0 = diskItem(one(parseStorage(WARNING_STORAGE)), false)
    expect(it0.verdict).toBe('act')
    expect(it0.todo).toMatch(/Back up/)
    expect(it0.meaning).toMatch(/games/)
  })

  it('missing counters say they need administrator rights and are not reported as a problem', () => {
    const it0 = diskItem(one(parseStorage(MISSING_STORAGE)), false)
    expect(it0.verdict).toBe('ok')
    expect(it0.needsAdmin).toBe(true)
    expect(it0.reading).toMatch(/not given/)
  })

  it('wear and temperature thresholds', () => {
    const base = one(parseStorage(HEALTHY_STORAGE))
    expect(diskItem({ ...base, wearPct: THRESHOLDS.wearWatch }, false).verdict).toBe('watch')
    expect(diskItem({ ...base, wearPct: THRESHOLDS.wearAct }, false).verdict).toBe('act')
    expect(diskItem({ ...base, tempC: 72 }, false).verdict).toBe('watch')
    expect(diskItem({ ...base, tempC: 62 }, false).verdict).toBe('ok')
    expect(diskItem({ ...base, tempC: 72 }, true).reading).toMatch(/72/)
  })

  it('event counts: ok / watch / act / not available', () => {
    const items = eventItems({ ok: true, value: parseEvents(BAD_EVENTS) })
    const by = Object.fromEntries(items.map((i) => [i.id, i.verdict]))
    expect(by).toEqual({ whea: 'act', shutdowns: 'watch', 'storage-errors': 'ok', 'gpu-resets': 'unavailable' })
    expect(eventItems({ ok: true, value: parseEvents(NO_EVENTS) }).every((i) => i.verdict === 'ok')).toBe(true)
    expect(eventItems({ ok: false, error: 'boom' }).every((i) => i.verdict === 'unavailable' && i.reading.includes('boom'))).toBe(true)
  })

  it('free space', () => {
    const GB = 1024 ** 3
    const r = spaceItems({
      ok: true,
      value: [
        { drive: 'C:', freeBytes: 200 * GB, totalBytes: 500 * GB, holdsGames: false },
        { drive: 'D:', freeBytes: 20 * GB, totalBytes: 500 * GB, holdsGames: true },
        { drive: 'E:', freeBytes: 2 * GB, totalBytes: 100 * GB, holdsGames: true }
      ]
    })
    expect(r.map((i) => i.verdict)).toEqual(['ok', 'watch', 'act'])
    expect(r[1]?.id).toBe('space-D')
  })

  it('desktop: no battery and an admin-only temperature are "not available", honestly', () => {
    const items = powerItems({ ok: true, value: parsePower(DESKTOP_POWER) }, false)
    expect(items.map((i) => i.verdict)).toEqual(['unavailable', 'unavailable'])
    expect(items[0]?.reading).toMatch(/desktop/)
    expect(items[1]?.needsAdmin).toBe(true)
    const lap = powerItems({ ok: true, value: parsePower(LAPTOP_POWER) }, false)
    expect(lap[0]?.verdict).toBe('act')
    expect(lap[0]?.reading).toMatch(/44% worn/)
    expect(lap[1]?.verdict).toBe('ok')
  })
})

function day(n: number, over: Partial<HealthDay> = {}): HealthDay {
  const d = new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10)
  return { day: d, disks: { '0': { name: 'Samsung SSD', wearPct: 3, tempC: 40, readErrors: 0, writeErrors: 0 } }, freePct: { C: 40 }, events: { whea: 0, shutdowns: 0, storage: 0, gpuResets: 0 }, batteryWearPct: null, zoneTempC: null, ...over }
}

describe('trend', () => {
  it('keeps one reading per day, sorted, at most 90', () => {
    let days: HealthDay[] = []
    for (let i = 0; i < 120; i++) days = recordDay(days, day(i))
    expect(days).toHaveLength(HEALTH_MAX_DAYS)
    expect(days[0]?.day).toBe(day(30).day)
    // the same day again replaces, out of order input stays sorted
    const replaced = recordDay(days, day(119, { freePct: { C: 1 } }))
    expect(replaced).toHaveLength(HEALTH_MAX_DAYS)
    expect(replaced[replaced.length - 1]?.freePct['C']).toBe(1)
    const shuffled = recordDay(recordDay([], day(5)), day(2))
    expect(shuffled.map((d) => d.day)).toEqual([day(2).day, day(5).day])
  })

  it('says how wear moved over about a month, and nothing when it did not', () => {
    const days = [day(0), day(10), day(20), day(31, { disks: { '0': { name: 'Samsung SSD', wearPct: 5, tempC: 40, readErrors: 0, writeErrors: 0 } } })]
    expect(trendNotes(days)).toEqual(['Samsung SSD: wear went from 3% to 5% in a month.'])
    expect(trendNotes([day(0), day(31)])).toEqual([])
    // under a week of history: no sentence yet
    expect(trendNotes([day(0), day(3, { freePct: { C: 5 } })])).toEqual([])
  })

  it('reports a free-space drop of 5 points or more, and growing error counts', () => {
    const days = [day(0), day(14, { freePct: { C: 22 }, disks: { '0': { name: 'Samsung SSD', wearPct: 3, tempC: 40, readErrors: 4, writeErrors: 0 } } })]
    const n = trendNotes(days)
    expect(n).toContain('Drive C: free space went from 40% to 22% in 14 days.')
    expect(n).toContain('Samsung SSD: counted errors went from 0 to 4 in 14 days.')
  })

  it('a day that failed to read a part stores it as missing, not zero', () => {
    const days = [day(0), day(31, { disks: { '0': { name: 'Samsung SSD', wearPct: null, tempC: null, readErrors: null, writeErrors: null } } })]
    expect(trendNotes(days)).toEqual([])
  })

  it('sustained heat needs the previous days too', () => {
    const hot = { '0': { name: 'S', wearPct: 3, tempC: 66, readErrors: 0, writeErrors: 0 } }
    const days = [day(0, { disks: hot }), day(1, { disks: hot })]
    expect([...sustainedHotDisks(days, day(2).day)]).toEqual(['0'])
    expect([...sustainedHotDisks([day(1, { disks: hot })], day(2).day)]).toEqual([])
  })
})

describe('health.json', () => {
  it('has its own version and is validated', () => {
    expect(createDefaultHealthFile().version).toBe(1)
    expect(healthFileSchema.safeParse({ ...createDefaultHealthFile(), days: [day(2), day(1)] }).success).toBe(false)
    expect(healthFileSchema.safeParse({ ...createDefaultHealthFile(), extra: 1 }).success).toBe(false)
    expect(healthFileSchema.safeParse({ ...createDefaultHealthFile(), days: [day(0)] }).success).toBe(true)
  })

  it('is listed in the Doctor data files and a newer version is reported, not read', () => {
    const spec = dataFileSpec(HEALTH_FILE)
    expect(spec).not.toBeNull()
    const ok = inspectDataFile(spec as NonNullable<typeof spec>, JSON.stringify({ ...createDefaultHealthFile(), days: [day(0)] }))
    expect(ok).toMatchObject({ state: 'ok', summary: ['1 daily reading', '0 items'] })
    expect(inspectDataFile(spec as NonNullable<typeof spec>, JSON.stringify({ ...createDefaultHealthFile(), version: 2 }))).toMatchObject({ state: 'newer', known: 1 })
    expect(inspectDataFile(spec as NonNullable<typeof spec>, JSON.stringify({ version: 1, days: 'x' })).state).toBe('invalid')
  })
})

describe('Black Box kind', () => {
  it('health.change has a schema and strips what it does not list', () => {
    const r = KIND_SCHEMAS['health.change'].safeParse({ item: 'A', group: 'drive', from: null, to: 'watch', reading: 'r', serial: 'SECRET' })
    expect(r.success).toBe(true)
    if (r.success) expect(r.data).not.toHaveProperty('serial')
    expect(KIND_SCHEMAS['health.change'].safeParse({ item: 'A', group: 'drive', from: null, to: 'unavailable', reading: 'r' }).success).toBe(false)
  })
})

describe('service', () => {
  let dir: string
  let clock: number
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-health-test-'))
    clock = Date.parse('2026-03-01T10:00:00.000Z')
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function make(readers: Partial<HealthReaders> & { calls?: { n: number } } = {}, events: PcbbEventInput[] = []): HealthService {
    const calls = readers.calls ?? { n: 0 }
    const r: HealthReaders = {
      source: 'fixture',
      storage: () => {
        calls.n++
        return Promise.resolve(readers.storage ? '' : HEALTHY_STORAGE)
      },
      events: () => Promise.resolve(NO_EVENTS),
      power: () => Promise.resolve(DESKTOP_POWER),
      spaceOverride: () => [{ drive: 'C:', freeBytes: 100 * 1024 ** 3, totalBytes: 500 * 1024 ** 3, holdsGames: false }],
      ...readers
    }
    return new HealthService({
      dataDir: dir,
      now: () => new Date(clock),
      readers: r,
      gameFolders: () => Promise.resolve([]),
      systemDrive: 'C:',
      sink: { emit: (e) => void events.push(e) },
      log: () => undefined
    })
  }

  it('reads once, then serves the stored read for a day, and a manual read is limited to once a minute', async () => {
    const calls = { n: 0 }
    const s = make({ calls })
    const first = await s.get()
    expect(first.ranNow).toBe(true)
    expect(first.daysKept).toBe(1)
    expect(calls.n).toBe(1)
    clock += 3 * 3600_000
    const again = await s.get()
    expect(again.ranNow).toBe(false)
    expect(again.items.length).toBe(first.items.length)
    expect(calls.n).toBe(1)
    // manual, over a minute since the last read: runs
    const manual = await s.refresh()
    expect(manual.ranNow).toBe(true)
    expect(calls.n).toBe(2)
    // immediately again: throttled, no new query
    clock += HEALTH_MANUAL_GAP_MS - 1000
    const t = await s.refresh()
    expect(t.ranNow).toBe(false)
    expect(t.throttled).toMatch(/seconds ago/)
    expect(calls.n).toBe(2)
    // a day later the automatic read is due again
    clock += 25 * 3600_000
    expect((await s.get()).ranNow).toBe(true)
    expect(calls.n).toBe(3)
  })

  it('two callers at once share one read', async () => {
    const calls = { n: 0 }
    const s = make({ calls })
    const [a, b] = await Promise.all([s.refresh(), s.refresh()])
    expect(a.at).toBe(b.at)
    expect(calls.n).toBe(1)
  })

  it('a section that fails is a "not available" item with the reason, not a guess', async () => {
    const s = make({ storage: () => Promise.reject(new Error('powershell.exe timed out after 30000 ms')) })
    const r = await s.refresh()
    const disk = r.items.find((i) => i.id === 'disk-all')
    expect(disk?.verdict).toBe('unavailable')
    expect(disk?.reading).toMatch(/timed out/)
    expect(r.notes.some((n) => n.includes('timed out'))).toBe(true)
  })

  it('emits a Black Box line only when a verdict moves, not on every read', async () => {
    const events: PcbbEventInput[] = []
    let evText = NO_EVENTS
    const s = make({ events: () => Promise.resolve(evText) }, events)
    await s.refresh()
    expect(events).toHaveLength(0) // everything OK on the first read: baseline, no noise
    clock += 25 * 3600_000
    evText = BAD_EVENTS
    await s.refresh()
    expect(events.map((e) => [e.kind, e.data?.['item'], e.data?.['from'], e.data?.['to']])).toEqual([
      ['health.change', 'Hardware error events (WHEA)', 'ok', 'act'],
      ['health.change', 'Unexpected shutdowns', 'ok', 'watch']
    ])
    clock += 25 * 3600_000
    await s.refresh()
    expect(events).toHaveLength(2) // unchanged: nothing new
    clock += 25 * 3600_000
    evText = NO_EVENTS
    await s.refresh()
    expect(events).toHaveLength(4)
    expect(events[3]?.data?.['to']).toBe('ok')
  })

  it('a damaged health.json is not overwritten; the read is still shown with the problem', async () => {
    const file = path.join(dir, HEALTH_FILE)
    fs.writeFileSync(file, '{ not json')
    const s = make()
    const r = await s.refresh()
    expect(r.items.length).toBeGreaterThan(0)
    expect(r.fileProblem).toMatch(/not valid JSON/)
    expect(fs.readFileSync(file, 'utf8')).toBe('{ not json')
  })

  it('refuses a file written by a newer version instead of reading it', async () => {
    fs.writeFileSync(path.join(dir, HEALTH_FILE), JSON.stringify({ ...createDefaultHealthFile(), version: 7 }))
    const r = await make().refresh()
    expect(r.fileProblem).toMatch(/newer version/)
  })

  it('writes health.json with its own version and one entry for the day', async () => {
    const s = make()
    await s.refresh()
    clock += HEALTH_MANUAL_GAP_MS + 1000
    await s.refresh()
    const f = healthFileSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, HEALTH_FILE), 'utf8')))
    expect(f.version).toBe(1)
    expect(f.days).toHaveLength(1)
    expect(f.days[0]?.disks['0']?.wearPct).toBe(3)
  })
})

describe('fixture reader', () => {
  it('serves canned text and can be made to fail; a bad file raises', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-health-fx-'))
    try {
      const f = path.join(dir, 'fx.json')
      fs.writeFileSync(f, JSON.stringify({ storage: HEALTHY_STORAGE, events: NO_EVENTS, power: LAPTOP_POWER, fail: { events: 'the log is locked' } }))
      const r = fixtureReaders(f)
      expect(r.source).toBe('fixture')
      await expect(r.storage()).resolves.toBe(HEALTHY_STORAGE)
      await expect(r.events()).rejects.toThrow('the log is locked')
      fs.writeFileSync(f, '{"storage":1}')
      expect(() => fixtureReaders(f)).toThrow(/not a health fixture/)
      expect(() => fixtureReaders(path.join(dir, 'missing.json'))).toThrow(/could not be read/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
// health: end
