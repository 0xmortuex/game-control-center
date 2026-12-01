/**
 * The change journal: written BEFORE the change, bounded with compaction, an empty start for older
 * installs, and the pure grouping the History tab shows. Everything on fakes in a throwaway folder.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PRESETS } from '../src/shared/boost2'
import { ChangeJournal, compact } from '../src/main/restore/journal'
import { applyAdvanced } from '../src/main/boost2/executor'
import { buildAdvancedPlan } from '../src/main/boost2/logic'
import { buildTimeline, countStatuses, journalFileSchema, journalReportLines, type JournalEntry } from '../src/shared/restore'
import { i18nFor } from '../src/shared/i18n'
import { FakeSystem, SCHEME } from './boost2-fakes'

const i18nEn = i18nFor('en')

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-journal-'))
  dirs.push(d)
  return d
}

function journalAt(file: string, over: Partial<ConstructorParameters<typeof ChangeJournal>[0]> = {}): ChangeJournal {
  let n = 0
  return new ChangeJournal({
    filePath: file,
    now: () => new Date('2026-10-14T20:00:00.000Z'),
    newId: () => `j-${n++}`,
    context: () => null,
    onProblem: (l) => {
      throw new Error(`unexpected journal problem: ${l}`)
    },
    ...over
  })
}

const change = (target: string, over: Record<string, unknown> = {}) => ({
  source: 'boost2' as const,
  what: `changed ${target}`,
  target,
  before: 'a',
  after: 'b',
  reversible: 'yes' as const,
  ...over
})

describe('append before the change', () => {
  it('the entry is on disk as "pending" before the feature touches the system, and ends as applied', async () => {
    const dir = tmp()
    const file = path.join(dir, 'journal.json')
    const journal = journalAt(file)
    const sys = new FakeSystem()
    sys.addProc({ pid: 200, name: 'Shooter.exe', path: 'D:\\Games\\Shooter.exe', priority: 'high' })
    sys.addProc({ pid: 300, name: 'chrome.exe', priority: 'normal' })
    const seenAtWrite: string[][] = []
    sys.failOn = (op) => {
      if (op.startsWith('setPriority') || op.startsWith('setThrottle')) {
        const f = JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: JournalEntry[] }
        seenAtWrite.push(f.entries.map((e) => `${e.target}=${e.status}`))
      }
      return false
    }
    const plan = buildAdvancedPlan(
      { id: 'g', name: 'Shooter', exe: 'Shooter.exe' },
      { tweaks: [...(PRESETS[1]?.tweaks ?? ['bg.ecoQos'])], backgroundApps: ['chrome.exe'], auto: false, exePath: null },
      {
        procs: await sys.reader().processes(),
        ownPids: new Set([999]),
        activeScheme: SCHEME,
        power: {},
        registry: {},
        layer: null,
        hybrid: sys.hybrid
      }
    )
    expect(plan.steps.length).toBeGreaterThan(0)
    await applyAdvanced(plan, sys.ops(), () => undefined, undefined, null, undefined, journal)
    // At the moment of every write the line for it was already on disk and still "pending".
    expect(seenAtWrite.length).toBeGreaterThan(0)
    for (const [i, lines] of seenAtWrite.entries()) expect(lines[lines.length - 1], `write ${i}`).toMatch(/=pending$/)
    // And once the change worked the same line says applied.
    const entries = journal.entries()
    expect(entries.length).toBe(plan.steps.filter((s) => s.spec.kind !== 'trim').length)
    expect(entries.every((e) => e.status === 'applied')).toBe(true)
    expect(entries.every((e) => e.source === 'boost2' && e.before !== '' && e.after !== '')).toBe(true)
  })

  it('refuses the change when the journal cannot be written: nothing is changed', async () => {
    const dir = tmp()
    const file = path.join(dir, 'journal.json')
    fs.writeFileSync(file, '{ not json')
    const journal = journalAt(file)
    expect(journal.loadError).toMatch(/not valid JSON/)
    const sys = new FakeSystem()
    sys.addProc({ pid: 300, name: 'chrome.exe', priority: 'normal' })
    const plan = buildAdvancedPlan(
      { id: 'g', name: 'Shooter', exe: 'Shooter.exe' },
      { tweaks: ['bg.ecoQos'], backgroundApps: ['chrome.exe'], auto: false, exePath: null },
      { procs: await sys.reader().processes(), ownPids: new Set([999]), activeScheme: SCHEME, power: {}, registry: {}, layer: null, hybrid: sys.hybrid }
    )
    const session = await applyAdvanced(plan, sys.ops(), () => undefined, undefined, null, undefined, journal)
    expect(session.items).toEqual([])
    expect(session.errors.join('\n')).toMatch(/change journal could not be written, so nothing was changed/)
    expect(sys.procs.get(300)?.priority).toBe('normal')
    expect(sys.log.filter((l) => l.startsWith('set'))).toEqual([])
  })

  it('a failed change is marked failed and a protected program leaves no line at all', () => {
    const j = journalAt(path.join(tmp(), 'journal.json'))
    const a = j.begin(change('one'))
    j.failed(a, 'Win32 error 5')
    const b = j.begin(change('two'))
    j.discard(b)
    expect(j.entries().map((e) => [e.target, e.status, e.failedAt])).toEqual([['one', 'failed', 'apply']])
  })

  it('"reverted" settles the newest entry still on for that source and target, and ignores unknown ones', () => {
    const j = journalAt(path.join(tmp(), 'journal.json'))
    const first = j.begin(change('x'))
    j.applied(first)
    j.reverted('boost2', 'x', { ok: true })
    const second = j.begin(change('x', { after: 'c' }))
    j.applied(second)
    j.reverted('boost2', 'x', { ok: false, error: 'helper gone' })
    j.reverted('boost2', 'never-recorded', { ok: true })
    expect(j.entries().map((e) => [e.status, e.failedAt])).toEqual([
      ['restored', undefined],
      ['failed', 'restore']
    ])
    // a failed restore can be tried again and then settles
    j.reverted('boost2', 'x', { ok: true })
    expect(j.entries()[1]?.status).toBe('restored')
    expect(j.entries()[1]?.failedAt).toBeUndefined()
  })

  it('a persistent change ends as "persistent", not "applied"', () => {
    const j = journalAt(path.join(tmp(), 'journal.json'))
    const id = j.begin(change('dns', { persistent: true, source: 'dns' }))
    j.applied(id)
    expect(j.entries()[0]?.status).toBe('persistent')
  })

  it('stamps the game session the app is in', () => {
    const j = journalAt(path.join(tmp(), 'journal.json'), { context: () => ({ sessionId: 'g-1', gameName: 'Arc Raiders' }) })
    j.begin(change('x'))
    expect(j.entries()[0]).toMatchObject({ sessionId: 'g-1', gameName: 'Arc Raiders' })
  })
})

describe('bounded with compaction', () => {
  it('drops the oldest SETTLED entries first and counts them', () => {
    const j = journalAt(path.join(tmp(), 'journal.json'), { maxEntries: 5 })
    const keepOn = j.begin(change('still-on'))
    j.applied(keepOn)
    for (let i = 0; i < 9; i++) {
      const id = j.begin(change(`t${i}`))
      j.applied(id)
      j.reverted('boost2', `t${i}`, { ok: true })
    }
    const entries = j.entries()
    expect(entries.length).toBeLessThanOrEqual(5)
    expect(entries.some((e) => e.target === 'still-on' && e.status === 'applied')).toBe(true)
    expect(j.file.compacted).toBeGreaterThanOrEqual(5)
    // the newest settled ones are the ones kept
    expect(entries.map((e) => e.target)).toContain('t8')
    expect(entries.map((e) => e.target)).not.toContain('t0')
  })

  it('never drops an entry that is still on, even over the limit', () => {
    const j = journalAt(path.join(tmp(), 'journal.json'), { maxEntries: 3 })
    for (let i = 0; i < 6; i++) j.applied(j.begin(change(`on${i}`)))
    expect(j.entries()).toHaveLength(6)
    expect(j.file.compacted).toBe(0)
  })

  it('keeps the file under the byte limit by dropping settled entries', () => {
    const file = path.join(tmp(), 'journal.json')
    const j = journalAt(file, { maxBytes: 6000 })
    for (let i = 0; i < 60; i++) {
      j.applied(j.begin(change(`target-${i}`, { what: 'x'.repeat(100) })))
      j.reverted('boost2', `target-${i}`, { ok: true })
    }
    expect(fs.statSync(file).size).toBeLessThan(7000)
    expect(j.file.compacted).toBeGreaterThan(0)
  })

  it('compact() is pure and leaves a small file alone', () => {
    const f = journalFileSchema.parse({ version: 1, entries: [], compacted: 2 })
    expect(compact(f, 10, 1000)).toEqual(f)
  })
})

describe('older installs and damaged files', () => {
  it('a missing journal is empty and nothing is written until a change happens', () => {
    const file = path.join(tmp(), 'journal.json')
    const j = journalAt(file)
    expect(j.entries()).toEqual([])
    expect(j.loadError).toBeNull()
    expect(fs.existsSync(file)).toBe(false)
  })

  it('a file from a newer app is refused with a message, not overwritten', () => {
    const file = path.join(tmp(), 'journal.json')
    fs.writeFileSync(file, JSON.stringify({ version: 9, entries: [], compacted: 0 }))
    const j = journalAt(file)
    expect(j.loadError).toMatch(/newer version/)
    expect(() => j.begin(change('x'))).toThrow(/newer version/)
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(9)
  })

  it('a damaged file is moved aside, never deleted, on request', () => {
    const file = path.join(tmp(), 'journal.json')
    fs.writeFileSync(file, '[1,2')
    const j = journalAt(file)
    const aside = j.resetBroken()
    expect(fs.existsSync(aside)).toBe(true)
    expect(j.loadError).toBeNull()
    j.begin(change('x'))
    expect(j.entries()).toHaveLength(1)
  })
})

describe('the timeline the page shows', () => {
  const at = (day: number, h: number, m: number): string => new Date(2026, 9, day, h, m).toISOString()
  const mk = (id: string, iso: string, over: Partial<JournalEntry> = {}): JournalEntry => ({
    id,
    at: iso,
    source: 'boost2',
    what: `change ${id}`,
    target: `t-${id}`,
    before: 'a',
    after: 'b',
    reversible: 'yes',
    persistent: false,
    status: 'applied',
    ...over
  })

  it('groups by day and by game session and words the summary', () => {
    const entries: JournalEntry[] = [
      mk('1', at(13, 21, 3), { sessionId: 's1', gameName: 'Arc Raiders', status: 'restored', settledAt: at(13, 21, 58) }),
      mk('2', at(13, 21, 4), { sessionId: 's1', gameName: 'Arc Raiders', status: 'restored', settledAt: at(13, 21, 58) }),
      mk('3', at(13, 21, 4), { sessionId: 's1', gameName: 'Arc Raiders', status: 'restored', settledAt: at(13, 21, 57) }),
      mk('4', at(13, 22, 30), { source: 'startup', persistent: true, status: 'persistent' }),
      mk('5', at(14, 9, 0), { sessionId: 's2', gameName: 'CS2', status: 'failed', failedAt: 'restore' }),
      mk('6', at(14, 9, 1), { sessionId: 's2', gameName: 'CS2', status: 'restored' })
    ]
    const days = buildTimeline(entries, i18nEn.t)
    expect(days.map((d) => d.dayKey)).toEqual(['2026-10-14', '2026-10-13'])
    const day13 = days[1]
    expect(day13?.groups).toHaveLength(2)
    const arc = day13?.groups.find((g) => g.gameName === 'Arc Raiders')
    expect(arc?.summary).toMatch(/^\w{3} 21:03 Arc Raiders: 3 changes, all restored at 21:58$/)
    expect(day13?.groups.find((g) => g.sessionId === null)?.summary).toMatch(/22:30 Changes you made: 1 change, 1 persistent$/)
    expect(days[0]?.groups[0]?.summary).toMatch(/09:00 CS2: 2 changes, 1 restored, 1 failed to restore$/)
    expect(days[0]?.undoable).toEqual(['5'])
  })

  it('counts statuses and writes a text report line per entry', () => {
    const entries = [mk('1', at(13, 1, 0)), mk('2', at(13, 2, 0), { status: 'restored' }), mk('3', at(13, 3, 0), { status: 'pending' })]
    expect(countStatuses(entries)).toMatchObject({ applied: 1, restored: 1, pending: 1 })
    const lines = journalReportLines(entries, 4, i18nEn.t)
    expect(lines[0]).toMatch(/3 recorded changes: 1 still applied/)
    expect(lines.join('\n')).toMatch(/4 older entries were dropped/)
    expect(lines.filter((l) => l.includes('-> b')).length).toBe(3)
  })
})
