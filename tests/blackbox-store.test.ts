/** PC Black Box library: format, torn lines, rotation, retention, unknown kinds, schemas, queries. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  aggregateByGame,
  appendLine,
  applyRetention,
  checkSystemUpdate,
  clearAll,
  createWriter,
  eventsAround,
  iterateFile,
  listDays,
  maskText,
  newEventId,
  queryEvents,
  resolveDir,
  storeStats,
  type PcbbEventInput
} from '../src/shared/pcbb'

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-pcbb-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function writerAt(now: () => Date, extra: Partial<Parameters<typeof createWriter>[0]> = {}): ReturnType<typeof createWriter> {
  return createWriter({ dir, src: 'gcc', now, ...extra })
}
const at = (iso: string) => () => new Date(iso)
const note = (text: string, t?: string): PcbbEventInput => ({ kind: 'note', data: { text }, ...(t ? { t } : {}) })

describe('folder and ids', () => {
  it('PCBB_DIR wins; else %LOCALAPPDATA%\\PCBlackBox; nothing guessed', () => {
    expect(resolveDir({ PCBB_DIR: dir })).toBe(path.resolve(dir))
    expect(resolveDir({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' })).toBe(path.join('C:\\Users\\x\\AppData\\Local', 'PCBlackBox'))
  })

  it('ids sort by time and stay unique and increasing inside one millisecond', () => {
    const ids = Array.from({ length: 2000 }, () => newEventId(1_800_000_000_000))
    expect(new Set(ids).size).toBe(2000)
    expect([...ids].sort()).toEqual(ids)
    expect(newEventId(1_800_000_000_001) > (ids[1999] as string)).toBe(true)
    expect(ids[0]).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
  })
})

describe('writing', () => {
  it('writes one complete line per event, in the day file of the event time, under 4 KB', () => {
    const w = writerAt(at('2026-10-14T23:59:59.000Z'))
    expect(w.emit(note('before midnight')).ok).toBe(true)
    expect(w.emit(note('after midnight', '2026-10-15T00:00:01.000Z')).ok).toBe(true)
    expect(listDays(dir).map((d) => d.name)).toEqual(['events-2026-10-14.ndjson', 'events-2026-10-15.ndjson'])
    const text = fs.readFileSync(path.join(dir, 'events-2026-10-14.ndjson'), 'utf8')
    expect(text.endsWith('\n')).toBe(true)
    const e = JSON.parse(text.trim())
    expect(e).toMatchObject({ v: 1, src: 'gcc', kind: 'note', data: { text: 'before midnight' } })
    expect(e.t).toBe('2026-10-14T23:59:59.000Z')
    expect(Buffer.byteLength(text)).toBeLessThan(4096)
  })

  it('strips fields the kind does not list and shortens long text', () => {
    const w = writerAt(at('2026-10-14T10:00:00.000Z'))
    w.emit({ kind: 'game.stop', data: { durationMs: 5000, endReason: 'game-exited', restore: 'clean', frames: 99999, secretToken: 'abc' } })
    w.emit(note('y'.repeat(900)))
    const [stop, long] = [...iterateFile(path.join(dir, 'events-2026-10-14.ndjson'))]
    expect(stop?.data).toEqual({ durationMs: 5000, endReason: 'game-exited', restore: 'clean' })
    expect((long?.data['text'] as string).length).toBe(200)
  })

  it('masks URLs and paths: file names only', () => {
    expect(maskText('opened https://example.com/a?b=1 now')).toBe('opened <url> now')
    expect(maskText('Raised C:\\Program Files\\Game\\game.exe to high')).toBe('Raised game.exe to high')
    expect(maskText('see \\\\server\\share\\dir\\f.txt')).toBe('see f.txt')
    const w = writerAt(at('2026-10-14T10:00:00.000Z'))
    w.emit({ kind: 'download.finish', game: 'C:\\Games\\Arc\\arc.exe', data: { file: 'C:\\Users\\me\\Downloads\\setup.exe' } })
    const [e] = [...iterateFile(path.join(dir, 'events-2026-10-14.ndjson'))]
    expect(e?.data['file']).toBe('setup.exe')
    expect(e?.game).toBe('arc.exe')
  })

  it('refuses an event that cannot satisfy its kind, reports once, never throws', () => {
    const problems: string[] = []
    const w = writerAt(at('2026-10-14T10:00:00.000Z'), { onProblem: (m) => problems.push(m) })
    expect(() => w.emit({ kind: 'game.stop', data: { durationMs: 'long' } })).not.toThrow()
    expect(w.emit({ kind: 'game.stop', data: {} }).ok).toBe(false)
    expect(w.emit({ kind: 'nope' as never, data: {} }).ok).toBe(false)
    expect(w.emit({ kind: 'note', data: { text: 'ok' }, t: 'not a date' }).ok).toBe(false)
    expect(problems).toHaveLength(1) // once per run
    expect(w.failures()).toBe(4)
    expect(w.emit(note('still works')).ok).toBe(true)
  })

  it('never throws when the folder cannot be created or written (a file is in the way)', () => {
    const blocker = path.join(dir, 'blocker')
    fs.writeFileSync(blocker, 'x')
    const problems: string[] = []
    const w = createWriter({ dir: path.join(blocker, 'sub'), src: 'vex', onProblem: (m) => problems.push(m) })
    for (let i = 0; i < 3; i++) expect(() => w.emit(note('n'))).not.toThrow()
    expect(problems).toHaveLength(1)
    expect(w.failures()).toBe(3)
  })

  it('a throwing problem reporter does not reach the caller either', () => {
    const w = createWriter({
      dir: path.join(dir, 'x\0bad'),
      src: 'gcc',
      onProblem: () => {
        throw new Error('reporter broke')
      }
    })
    expect(() => w.emit(note('n'))).not.toThrow()
  })

  it('writes nothing when switched off', () => {
    let on = false
    const w = writerAt(at('2026-10-14T10:00:00.000Z'), { enabled: () => on })
    expect(w.emit(note('a'))).toEqual({ ok: false, reason: 'off' })
    expect(listDays(dir)).toEqual([])
    on = true
    expect(w.emit(note('b')).ok).toBe(true)
    expect(w.failures()).toBe(0)
  })
})

describe('torn lines', () => {
  const file = (): string => path.join(dir, 'events-2026-10-14.ndjson')

  it('a torn last line is skipped, and the next writer starts on a fresh row', () => {
    const w = writerAt(at('2026-10-14T10:00:00.000Z'))
    w.emit(note('one'))
    fs.appendFileSync(file(), '{"v":1,"id":"01TORN","t":"2026-10-14T10:00:01.000Z","src":"gcc","kind":"no') // killed mid-write
    const stats = { skipped: 0 }
    expect([...iterateFile(file(), stats)].map((e) => e.data['text'])).toEqual(['one'])
    expect(stats.skipped).toBe(1)
    w.emit(note('two'))
    const after = { skipped: 0 }
    expect([...iterateFile(file(), after)].map((e) => e.data['text'])).toEqual(['one', 'two'])
    expect(after.skipped).toBe(1)
  })

  it('skips garbage, blank and wrong-shaped lines but keeps every good one', () => {
    const good = (n: number): string => JSON.stringify({ v: 1, id: `0${n}`, t: `2026-10-14T10:00:0${n}.000Z`, src: 'vex', kind: 'note', data: { text: `g${n}` } })
    fs.writeFileSync(file(), [good(1), '', 'not json', '[1,2]', '{"v":1}', '{"v":1,"id":"x","t":"nope","src":"a","kind":"b","data":{}}', good(2), '  '].join('\n') + '\n' + good(3))
    expect([...iterateFile(file())].map((e) => e.id)).toEqual(['01', '02', '03'])
  })

  it('reads lines that straddle the 64 KB chunk edge and multi-byte characters', () => {
    const lines: string[] = []
    for (let i = 0; i < 700; i++) lines.push(JSON.stringify({ v: 1, id: `id${i}`, t: '2026-10-14T10:00:00.000Z', src: 'gcc', kind: 'note', data: { text: `日本語 ${i} ${'é'.repeat(60)}` } }))
    fs.writeFileSync(file(), lines.join('\n') + '\n')
    expect(fs.statSync(file()).size).toBeGreaterThan(64 * 1024 * 2)
    const got = [...iterateFile(file())]
    expect(got).toHaveLength(700)
    expect(got[699]?.data['text']).toContain('699')
  })

  it('appendLine alone repairs a missing newline', () => {
    fs.writeFileSync(file(), '{"a":1}')
    appendLine(file(), '{"b":2}')
    expect(fs.readFileSync(file(), 'utf8')).toBe('{"a":1}\n{"b":2}\n')
  })
})

describe('unknown kinds', () => {
  it('are kept when reading, queried, and counted; known fields are not required of them', () => {
    const file = path.join(dir, 'events-2026-10-14.ndjson')
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ v: 2, id: '01', t: '2026-10-14T10:00:00.000Z', src: 'vex', kind: 'gpu.temp', game: 'G', data: { c: 81, extra: [1, 2] }, future: true }),
        JSON.stringify({ v: 1, id: '02', t: '2026-10-14T10:00:05.000Z', src: 'gcc', kind: 'game.stop', game: 'G', data: { durationMs: 1000, endReason: 'game-exited', restore: 'clean' } })
      ].join('\n') + '\n'
    )
    const all = queryEvents(dir).events
    expect(all.map((e) => e.kind)).toEqual(['gpu.temp', 'game.stop'])
    expect(all[0]).toMatchObject({ v: 2, data: { c: 81, extra: [1, 2] }, future: true })
    expect(queryEvents(dir, { kinds: ['gpu.temp'] }).events).toHaveLength(1)
    expect(aggregateByGame(dir)[0]).toMatchObject({ game: 'G', sessions: 1, playMs: 1000, counts: { 'gpu.temp': 1, 'game.stop': 1 } })
    // reading never rewrites the file
    expect(fs.readFileSync(file, 'utf8')).toContain('"future":true')
  })
})

describe('retention', () => {
  const seed = (days: string[], bytesEach = 100): void => {
    fs.mkdirSync(dir, { recursive: true })
    for (const d of days) fs.writeFileSync(path.join(dir, `events-${d}.ndjson`), 'x'.repeat(bytesEach))
    fs.writeFileSync(path.join(dir, 'state-gcc.json'), '{}')
    fs.writeFileSync(path.join(dir, 'readme.txt'), 'keep me')
  }

  it('deletes day files older than maxDays (UTC days, today included) and nothing else', () => {
    seed(['2026-07-01', '2026-07-15', '2026-10-10', '2026-10-13', '2026-10-14'])
    const r = applyRetention(dir, { maxDays: 3, maxBytes: 1e9 }, new Date('2026-10-14T12:00:00Z'))
    expect(r.deleted).toEqual(['events-2026-07-01.ndjson', 'events-2026-07-15.ndjson', 'events-2026-10-10.ndjson'])
    expect(listDays(dir).map((d) => d.day)).toEqual(['2026-10-13', '2026-10-14'])
    expect(fs.existsSync(path.join(dir, 'state-gcc.json'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'readme.txt'))).toBe(true)
  })

  it('deletes the oldest first when over the size limit but never the newest day', () => {
    seed(['2026-10-10', '2026-10-11', '2026-10-12', '2026-10-13'], 5000)
    const r = applyRetention(dir, { maxDays: 90, maxBytes: 11_000 }, new Date('2026-10-14T00:00:00Z'))
    expect(r.deleted).toEqual(['events-2026-10-10.ndjson', 'events-2026-10-11.ndjson'])
    expect(r.keptBytes).toBe(10_000)
    applyRetention(dir, { maxDays: 90, maxBytes: 1024 }, new Date('2026-10-14T00:00:00Z'))
    expect(listDays(dir).map((d) => d.day)).toEqual(['2026-10-13'])
  })

  it('runs from the writer at the first emit of each UTC day, with no timer', () => {
    seed(['2026-01-01'])
    let now = new Date('2026-10-14T10:00:00Z')
    const w = createWriter({ dir, src: 'gcc', now: () => now, retention: () => ({ maxDays: 30, maxBytes: 1e9 }) })
    w.emit(note('a'))
    expect(listDays(dir).map((d) => d.day)).toEqual(['2026-10-14'])
    fs.writeFileSync(path.join(dir, 'events-2026-01-02.ndjson'), 'old')
    w.emit(note('b')) // same day: no second sweep
    expect(listDays(dir)).toHaveLength(2)
    now = new Date('2026-10-15T00:00:01Z')
    w.emit(note('c')) // new day: sweeps
    expect(listDays(dir).map((d) => d.day)).toEqual(['2026-10-14', '2026-10-15'])
  })

  it('rejects nonsense limits and clearAll removes only day files', () => {
    seed(['2026-10-13'])
    expect(() => applyRetention(dir, { maxDays: 0, maxBytes: 1e6 })).toThrow(/maxDays/)
    expect(clearAll(dir)).toEqual(['events-2026-10-13.ndjson'])
    expect(fs.existsSync(path.join(dir, 'readme.txt'))).toBe(true)
    expect(storeStats(dir)).toEqual({ files: 0, bytes: 0, oldestDay: null, newestDay: null })
  })
})

describe('queries', () => {
  beforeEach(() => {
    const w = writerAt(at('2026-10-14T00:00:00.000Z'))
    const put = (t: string, kind: PcbbEventInput['kind'], game: string | undefined, data: Record<string, unknown>): void => {
      w.emit({ kind, t, ...(game ? { game } : {}), data })
    }
    put('2026-10-13T20:00:00.000Z', 'game.start', 'Alpha', { exe: 'alpha.exe' })
    put('2026-10-13T21:00:00.000Z', 'game.stop', 'Alpha', { durationMs: 3_600_000, endReason: 'game-exited', restore: 'clean' })
    put('2026-10-14T09:00:00.000Z', 'game.start', 'Beta', { exe: 'beta.exe' })
    put('2026-10-14T09:00:30.000Z', 'perf.hitch', 'Beta', { ms: 180 })
    put('2026-10-14T09:01:00.000Z', 'net.verdict', undefined, { check: 'doctor', verdict: 'warn', headline: 'High ping' })
    put('2026-10-14T09:30:00.000Z', 'game.stop', 'Beta', { durationMs: 1_800_000, endReason: 'game-exited', restore: 'problems' })
  })

  it('filters by range, kind, game and session; half-open on the end', () => {
    expect(queryEvents(dir).events).toHaveLength(6)
    expect(queryEvents(dir, { from: '2026-10-14T00:00:00Z' }).events).toHaveLength(4)
    expect(queryEvents(dir, { from: '2026-10-14T09:00:00Z', to: '2026-10-14T09:01:00Z' }).events.map((e) => e.kind)).toEqual(['game.start', 'perf.hitch'])
    expect(queryEvents(dir, { kinds: ['game.stop'] }).events).toHaveLength(2)
    expect(queryEvents(dir, { game: 'beta' }).events).toHaveLength(3)
    expect(queryEvents(dir, { game: 'Alpha', kinds: ['game.start'] }).events).toHaveLength(1)
  })

  it('orders oldest first or newest first and truncates at the limit', () => {
    const old = queryEvents(dir, { limit: 2 })
    expect(old.events.map((e) => e.t)).toEqual(['2026-10-13T20:00:00.000Z', '2026-10-13T21:00:00.000Z'])
    expect(old.truncated).toBe(true)
    const newest = queryEvents(dir, { limit: 2, newestFirst: true })
    expect(newest.events.map((e) => e.kind)).toEqual(['game.stop', 'net.verdict'])
    expect(newest.truncated).toBe(true)
    expect(queryEvents(dir, { newestFirst: true }).truncated).toBe(false)
  })

  it('finds the events around a moment, closest first', () => {
    const around = eventsAround(dir, '2026-10-14T09:00:40Z', 60_000)
    expect(around.map((e) => e.kind)).toEqual(['perf.hitch', 'net.verdict', 'game.start'])
    expect(eventsAround(dir, '2026-10-14T09:00:40Z', 60_000, { kinds: ['game.start'] })).toHaveLength(1)
  })

  it('aggregates by game without holding events', () => {
    const agg = aggregateByGame(dir)
    expect(agg.map((g) => g.game)).toEqual(['Beta', 'Alpha']) // most recent first
    expect(agg.find((g) => g.game === 'Alpha')).toMatchObject({ sessions: 1, playMs: 3_600_000, counts: { 'game.start': 1, 'game.stop': 1 } })
    expect(agg.find((g) => g.game === 'Beta')).toMatchObject({ sessions: 1, playMs: 1_800_000, counts: { 'perf.hitch': 1 } })
  })

  it('a missing folder is an empty answer, a bad date is an error', () => {
    expect(queryEvents(path.join(dir, 'nope')).events).toEqual([])
    expect(() => queryEvents(dir, { from: 'tomorrowish' })).toThrow(/not a valid date/)
  })

  it('stays bounded on a big day: only the limit is kept per day', () => {
    const w = writerAt(at('2026-10-15T00:00:00.000Z'))
    for (let i = 0; i < 600; i++) w.emit({ kind: 'note', t: new Date(Date.UTC(2026, 9, 15, 1, 0, 0, i)).toISOString(), data: { text: `n${i}` } })
    const r = queryEvents(dir, { from: '2026-10-15T00:00:00Z', limit: 10, newestFirst: true })
    expect(r.events.map((e) => e.data['text'])).toEqual(['n599', 'n598', 'n597', 'n596', 'n595', 'n594', 'n593', 'n592', 'n591', 'n590'])
    expect(r.truncated).toBe(true)
  })
})

describe('system.update fingerprint', () => {
  it('saves a baseline silently, then emits once per change and only for values it could read', () => {
    const w = writerAt(at('2026-10-14T10:00:00.000Z'))
    const run = (current: Parameters<typeof checkSystemUpdate>[0]['current']) => checkSystemUpdate({ dir, src: 'gcc', current, writer: w })
    expect(run({ osBuild: '10.0.26300', gpuDriver: '32.0.15.7', appVersion: '1.0.0' })).toEqual([])
    expect(queryEvents(dir).events).toHaveLength(0)
    expect(run({ osBuild: '10.0.26300', gpuDriver: '32.0.15.7', appVersion: '1.0.0' })).toEqual([])
    const changes = run({ osBuild: '10.0.26400', gpuDriver: null, appVersion: '1.1.0' })
    expect(changes.map((c) => c.field)).toEqual(['osBuild', 'appVersion'])
    const [e] = queryEvents(dir, { kinds: ['system.update'] }).events
    expect(e?.data['changes']).toEqual([
      { field: 'osBuild', from: '10.0.26300', to: '10.0.26400' },
      { field: 'appVersion', from: '1.0.0', to: '1.1.0' }
    ])
    expect(run({ osBuild: '10.0.26400', gpuDriver: '32.0.16.1', appVersion: '1.1.0' }).map((c) => c.field)).toEqual(['gpuDriver'])
    expect(run({ osBuild: '10.0.26400', gpuDriver: '32.0.16.1', appVersion: '1.1.0' })).toEqual([])
  })
})
