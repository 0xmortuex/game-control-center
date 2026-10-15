/**
 * Hardware health watchdog: reads, judges, keeps the daily trend and tells the Black Box what changed.
 *
 * Read-only: every query is a Get-* or a file-system size read, each PowerShell call has its own
 * time limit, and the whole read runs automatically at most once per day (when the Doctor opens or
 * a little after the app starts) plus a manual "Read again" that cannot be repeated within a minute.
 * Nothing needs administrator rights; a reading that does says so. Nothing is fixed.
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  HEALTH_AUTO_INTERVAL_MS,
  HEALTH_FILE,
  HEALTH_FILE_VERSION,
  HEALTH_MANUAL_GAP_MS,
  createDefaultHealthFile,
  healthFileSchema,
  type HealthFile,
  type HealthItem,
  type HealthReport,
  type HealthVerdict
} from '../../shared/health'
import type { PcbbEventInput } from '../../shared/pcbb'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import { evaluate, type DriveSpace, type Reading } from './evaluate'
import { parseEvents, parsePower, parseStorage, type DiskFact, type EventFacts, type PowerFacts } from './parse'
import { dayFromFacts, recordDay, sustainedHotDisks, sustainedHotZone, trendNotes, utcDay } from './trend'

export const HEALTH_SPEC: VersionedFileSpec<HealthFile> = {
  label: HEALTH_FILE,
  version: HEALTH_FILE_VERSION,
  schema: healthFileSchema,
  migrations: {},
  createDefault: createDefaultHealthFile
}

/** The raw text of each query. A reader rejects (never resolves to a guess) when it cannot run. */
export interface HealthReaders {
  storage(): Promise<string>
  events(): Promise<string>
  power(): Promise<string>
  /** Free space of the drives. Only given by a fixture; the real service reads the drives itself. */
  spaceOverride?(): DriveSpace[] | null
  source: 'windows' | 'fixture'
}

export interface HealthSink {
  emit(input: PcbbEventInput): unknown
}

export interface HealthDeps {
  dataDir: string
  now: () => Date
  readers: HealthReaders
  /** Folders that hold games (their drives are checked). May be empty. */
  gameFolders: () => Promise<string[]>
  /** "C:" or similar; used when no game folder is known. */
  systemDrive: string | null
  statfs?: (root: string) => { bavail: number | bigint; bsize: number | bigint; blocks: number | bigint }
  /** The PC Black Box (honours its on/off switch itself). Optional so a test without it still builds. */
  sink?: HealthSink
  log: (line: string) => void
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function section<T>(read: () => Promise<string>, parse: (text: string) => T): Promise<Reading<T>> {
  try {
    return { ok: true, value: parse(await read()) }
  } catch (err) {
    return { ok: false, error: message(err) }
  }
}

function driveRoot(p: string): string | null {
  const m = /^([A-Za-z]):[\\/]/.exec(p.trim())
  return m && m[1] ? `${m[1].toUpperCase()}:` : null
}

export class HealthService {
  private readonly store: VersionedStore<HealthFile>
  private inflight: Promise<HealthReport> | null = null

  constructor(private readonly d: HealthDeps) {
    this.store = VersionedStore.open(path.join(d.dataDir, HEALTH_FILE), HEALTH_SPEC)
  }

  /** The stored read, as a report that ran nothing. */
  private stored(throttled: string | null): HealthReport {
    const f = this.store.get()
    return {
      at: f.lastRunAt,
      items: f.latest as HealthItem[],
      trend: trendNotes(f.days),
      daysKept: f.days.length,
      ranNow: false,
      throttled,
      source: this.d.readers.source,
      fileProblem: this.store.loadError,
      notes: []
    }
  }

  // forecast: begin
  /** The stored read as it is, without asking Windows for anything (the pre-game forecast uses this). */
  latest(): { at: string | null; items: HealthItem[] } {
    const f = this.store.get()
    return { at: f.lastRunAt, items: f.latest as HealthItem[] }
  }
  // forecast: end

  /** The Doctor page: what is stored, and an automatic read when the last one is a day old or there is none. */
  async get(): Promise<HealthReport> {
    const last = this.store.get().lastRunAt
    const age = last === null ? Infinity : this.d.now().getTime() - Date.parse(last)
    if (age >= HEALTH_AUTO_INTERVAL_MS || Number.isNaN(age)) return this.read()
    return this.stored(null)
  }

  /** "Read again": runs the queries unless the last read was under a minute ago. */
  async refresh(): Promise<HealthReport> {
    const last = this.store.get().lastRunAt
    if (last !== null) {
      const age = this.d.now().getTime() - Date.parse(last)
      if (age >= 0 && age < HEALTH_MANUAL_GAP_MS) {
        return this.stored(`The last read was ${Math.max(1, Math.round(age / 1000))} seconds ago; showing it instead of asking Windows again. Try again in a minute.`)
      }
    }
    return this.read()
  }

  /** An automatic read for the start of the app: only when one is due. Never throws. */
  async autoIfDue(): Promise<void> {
    try {
      const last = this.store.get().lastRunAt
      const age = last === null ? Infinity : this.d.now().getTime() - Date.parse(last)
      if (age >= HEALTH_AUTO_INTERVAL_MS || Number.isNaN(age)) await this.read()
    } catch (err) {
      this.d.log(`health: automatic read failed: ${message(err)}`)
    }
  }

  private read(): Promise<HealthReport> {
    // One read at a time: a second caller gets the same answer.
    if (this.inflight) return this.inflight
    const run = this.readNow().finally(() => {
      this.inflight = null
    })
    this.inflight = run
    return run
  }

  private async space(): Promise<Reading<DriveSpace[]>> {
    try {
      const override = this.d.readers.spaceOverride?.() ?? null
      if (override) return { ok: true, value: override }
      const folders = await this.d.gameFolders()
      const gameDrives = new Set<string>()
      for (const f of folders) {
        const r = driveRoot(f)
        if (r) gameDrives.add(r)
      }
      const wanted = new Map<string, boolean>()
      for (const r of [...gameDrives].sort()) wanted.set(r, true)
      if (wanted.size === 0 && this.d.systemDrive) wanted.set(this.d.systemDrive.toUpperCase().slice(0, 2), false)
      const statfs = this.d.statfs ?? ((root: string) => fs.statfsSync(root))
      const out: DriveSpace[] = []
      for (const [drive, holdsGames] of wanted) {
        const s = statfs(`${drive}\\`)
        out.push({ drive, freeBytes: Number(s.bavail) * Number(s.bsize), totalBytes: Number(s.blocks) * Number(s.bsize), holdsGames })
      }
      return { ok: true, value: out }
    } catch (err) {
      return { ok: false, error: message(err) }
    }
  }

  private async readNow(): Promise<HealthReport> {
    const now = this.d.now()
    const day = utcDay(now)
    const r = this.d.readers
    // Sequential on purpose: three short queries one after another, never a burst of PowerShell processes.
    const disks: Reading<DiskFact[]> = await section(() => r.storage(), parseStorage)
    const events: Reading<EventFacts> = await section(() => r.events(), parseEvents)
    const power: Reading<PowerFacts> = await section(() => r.power(), parsePower)
    const space = await this.space()

    const before = this.store.get()
    const items = evaluate({
      disks,
      events,
      power,
      space,
      sustainedHotDisks: sustainedHotDisks(before.days, day),
      sustainedHotZone: sustainedHotZone(before.days, day)
    })

    const notes: string[] = []
    for (const [name, rd] of [['drive health', disks], ['the Windows log', events], ['battery and temperature', power], ['free space', space]] as const) {
      if (!rd.ok) notes.push(`${name}: ${rd.error}`)
    }

    // The trend: one reading per day, but only parts that were read are written (a failed part is missing, not zero).
    const entry = dayFromFacts(day, { disks, events, power, space })
    const prevVerdicts = before.verdicts
    const verdicts: Record<string, HealthVerdict> = {}
    for (const it of items) verdicts[it.id] = it.verdict

    let fileProblem: string | null = this.store.loadError
    let days = before.days
    if (!fileProblem) {
      const next = this.store.update((f) => ({
        ...f,
        lastRunAt: now.toISOString(),
        verdicts,
        latest: items,
        days: recordDay(f.days, entry)
      }))
      days = next.days
    } else {
      fileProblem = `${fileProblem}. The read is shown but not saved.`
    }

    this.emitChanges(items, prevVerdicts)
    const report: HealthReport = {
      at: now.toISOString(),
      items,
      trend: trendNotes(days),
      daysKept: days.length,
      ranNow: true,
      throttled: null,
      source: r.source,
      fileProblem,
      notes
    }
    this.d.log(`health: read ${items.length} items (${items.filter((i) => i.verdict === 'act').length} act soon, ${items.filter((i) => i.verdict === 'watch').length} watch)`)
    return report
  }

  /** A change worth a Black Box line: a real verdict moved between OK / Watch / Act soon, or something new needs a look. */
  private emitChanges(items: readonly HealthItem[], prev: Readonly<Record<string, HealthVerdict>>): void {
    const sink = this.d.sink
    if (!sink) return
    for (const it of items) {
      const was = prev[it.id] ?? null
      if (it.verdict === 'unavailable' || was === it.verdict) continue
      if (was === 'unavailable' && it.verdict === 'ok') continue
      if (was === null && it.verdict === 'ok') continue
      sink.emit({ kind: 'health.change', data: { item: it.title, group: it.group, from: was, to: it.verdict, reading: it.reading } })
    }
  }
}
