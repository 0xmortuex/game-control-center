/**
 * PC Black Box service for Game Control Center: owns this app's settings (blackbox.json), the writer
 * onto the shared folder, and the reads the Sessions page and Settings make. No timers, no
 * background work: everything here happens when something calls it.
 *
 * Nothing here ever throws into a game path: `emit` is a thin pass-through to a writer that does
 * not throw, and the start-up work is wrapped so a problem is reported once, not raised.
 */
import fs from 'node:fs'
import { t } from '../i18n'
import {
  BLACKBOX_FILE_VERSION,
  blackBoxFileSchema,
  createDefaultBlackBoxFile,
  type BlackBoxEvents,
  type BlackBoxFacts,
  type BlackBoxFile,
  type BlackBoxQuery,
  type BlackBoxSettingsPatch,
  type BlackBoxSnapshot
} from '../../shared/blackbox'
import {
  aggregateByGame,
  applyRetention,
  checkSystemUpdate,
  clearAll,
  createWriter,
  listDays,
  queryEvents,
  storeStats,
  type AppendResult,
  type Fingerprint,
  type PcbbEventInput,
  type PcbbWriter
} from '../../shared/pcbb'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'

export const BLACKBOX_SPEC: VersionedFileSpec<BlackBoxFile> = {
  label: 'blackbox.json',
  version: BLACKBOX_FILE_VERSION,
  schema: blackBoxFileSchema,
  migrations: {},
  createDefault: createDefaultBlackBoxFile
}

export interface BlackBoxDeps {
  /** This app's data folder (blackbox.json lives here). */
  settingsFile: string
  /** The shared event folder (PCBB_DIR, else %LOCALAPPDATA%\PCBlackBox; a throwaway one in safe mode). */
  dir: string
  safeMode: boolean
  now?: () => Date
  /** The first problem of the run (logged by the app, never raised into a game). */
  onProblem: (message: string) => void
  /** Open the folder in Explorer; resolves to an error text or ''. Not used in safe mode. */
  openFolder?: (dir: string) => Promise<string>
}

export interface EventSink {
  emit(input: PcbbEventInput): AppendResult
}

export class BlackBoxService implements EventSink {
  private readonly store: VersionedStore<BlackBoxFile>
  private readonly writer: PcbbWriter
  private problem: string | null = null

  constructor(private readonly d: BlackBoxDeps) {
    this.store = VersionedStore.open(d.settingsFile, BLACKBOX_SPEC)
    this.writer = createWriter({
      dir: d.dir,
      src: 'gcc',
      enabled: () => this.store.get().enabled,
      now: d.now,
      onProblem: (m) => {
        this.problem = m
        d.onProblem(m)
      },
      retention: () => ({ maxDays: this.store.get().retentionDays, maxBytes: this.store.get().maxMegabytes * 1024 * 1024 })
    })
  }

  /** Append an event. Never throws. */
  emit(input: PcbbEventInput): AppendResult {
    return this.writer.emit(input)
  }

  get dir(): string {
    return this.d.dir
  }

  /** Start-up work: trim to the retention choice and note a changed OS build / driver / app version. */
  startup(current: Fingerprint): void {
    if (!this.store.get().enabled) return
    try {
      applyRetention(this.d.dir, { maxDays: this.store.get().retentionDays, maxBytes: this.store.get().maxMegabytes * 1024 * 1024 }, this.d.now?.())
      checkSystemUpdate({ dir: this.d.dir, src: 'gcc', current, writer: this.writer })
    } catch (err) {
      const m = t('blackbox.main.startup', { detail: err instanceof Error ? err.message : String(err) })
      this.problem = this.problem ?? m
      this.d.onProblem(m)
    }
  }

  snapshot(): BlackBoxSnapshot {
    const f = this.store.get()
    const stats = storeStats(this.d.dir)
    return {
      settings: { enabled: f.enabled, retentionDays: f.retentionDays, maxMegabytes: f.maxMegabytes },
      dir: this.d.dir,
      files: stats.files,
      bytes: stats.bytes,
      oldestDay: stats.oldestDay,
      newestDay: stats.newestDay,
      days: listDays(this.d.dir)
        .map((x) => x.day)
        .reverse(),
      loadError: this.store.loadError,
      writeProblem: this.problem,
      safeMode: this.d.safeMode
    }
  }

  setSettings(patch: BlackBoxSettingsPatch): BlackBoxSnapshot {
    this.store.update((f) => ({
      ...f,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.retentionDays !== undefined ? { retentionDays: patch.retentionDays } : {}),
      ...(patch.maxMegabytes !== undefined ? { maxMegabytes: patch.maxMegabytes } : {})
    }))
    // A smaller choice takes effect now, not at the next day change.
    const f = this.store.get()
    applyRetention(this.d.dir, { maxDays: f.retentionDays, maxBytes: f.maxMegabytes * 1024 * 1024 }, this.d.now?.())
    return this.snapshot()
  }

  events(q: BlackBoxQuery): BlackBoxEvents {
    const range = { ...(q.from ? { from: q.from } : {}), ...(q.to ? { to: q.to } : {}) }
    const r = queryEvents(this.d.dir, { ...range, ...(q.game ? { game: q.game } : {}), ...(q.kinds.length > 0 ? { kinds: q.kinds } : {}), limit: q.limit, newestFirst: true })
    const games = aggregateByGame(this.d.dir, range).map((g) => g.game)
    return { events: r.events, truncated: r.truncated, games, skipped: r.skipped }
  }

  resetBroken(): BlackBoxSnapshot {
    this.store.resetBroken()
    return this.snapshot()
  }

  /** Delete every day file. Settings and the system fingerprint stay. */
  clear(): BlackBoxSnapshot {
    clearAll(this.d.dir)
    return this.snapshot()
  }

  async openFolder(): Promise<void> {
    if (this.d.safeMode) throw new Error(t('blackbox.main.safeFolder'))
    if (!this.d.openFolder) throw new Error(t('blackbox.main.noOpen'))
    fs.mkdirSync(this.d.dir, { recursive: true })
    const problem = await this.d.openFolder(this.d.dir)
    if (problem !== '') throw new Error(t('blackbox.main.openFailed', { detail: problem }))
  }

  facts(): BlackBoxFacts {
    const s = this.snapshot()
    return {
      enabled: s.settings.enabled,
      dir: s.dir,
      files: s.files,
      bytes: s.bytes,
      oldestDay: s.oldestDay,
      retentionDays: s.settings.retentionDays,
      maxMegabytes: s.settings.maxMegabytes,
      writeProblem: s.writeProblem,
      loadError: s.loadError
    }
  }
}
