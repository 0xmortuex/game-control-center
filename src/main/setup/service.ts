/**
 * Setup checks: runs the readers, turns each one's answer or error into facts, and keeps the last
 * report so a page visit does not start PowerShell again. Read-only: no reader changes the PC.
 */
import type { SetupChecksReport } from '../../shared/setup-checks'
import type { RegRead } from '../boost2/logic'
import { parseStorage, type DiskFact } from '../health/parse'
import { parseSetupFacts, setupChecks, type DisplayFact, type Fact, type GameLocation } from './checks'

export interface SetupReaders {
  /** Every display attached to the desktop with its modes. May raise. */
  displays(): DisplayFact[]
  /** The raw output of SETUP_SCRIPT. */
  script(): Promise<string>
  /** The raw output of the health watchdog's STORAGE_SCRIPT (physical disks and their media type). */
  storage(): Promise<string>
  /** The memory integrity registry value (HKLM ... HypervisorEnforcedCodeIntegrity, Enabled). */
  hvciRegistry(): Promise<RegRead>
  /** The person's games and their install folders. */
  games(): Promise<GameLocation[]>
}

export interface SetupServiceDeps {
  readers: SetupReaders
  now: () => Date
  log: (line: string) => void
}

export class SetupChecksService {
  private last: SetupChecksReport | null = null
  private running: Promise<SetupChecksReport> | null = null

  constructor(private readonly d: SetupServiceDeps) {}

  /** The last report, or a fresh read when there is none yet. */
  async get(): Promise<SetupChecksReport> {
    return this.last ?? this.refresh()
  }

  /** Read everything again (a read already under way is shared, not started twice). */
  refresh(): Promise<SetupChecksReport> {
    this.running ??= this.read().finally(() => {
      this.running = null
    })
    return this.running
  }

  private async read(): Promise<SetupChecksReport> {
    const r = this.d.readers
    const [displays, facts, hvciRegistry, disks, games] = await Promise.all([
      this.settle('displays', () => r.displays()),
      this.settle('script', async () => parseSetupFacts(await r.script())),
      this.settle('hvci registry', () => r.hvciRegistry()),
      this.settle<DiskFact[]>('storage', async () => parseStorage(await r.storage())),
      this.settle('games', () => r.games())
    ])
    const report: SetupChecksReport = { at: this.d.now().toISOString(), checks: setupChecks({ displays, facts, hvciRegistry, disks, games }) }
    this.last = report
    return report
  }

  /** A reader's error is kept as the fact (its row shows it as "unknown" with this message) and logged. */
  private async settle<T>(what: string, f: () => T | Promise<T>): Promise<Fact<T>> {
    try {
      return { ok: true, value: await f() }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      this.d.log(`setup checks: ${what} could not be read: ${error}`)
      return { ok: false, error }
    }
  }
}
