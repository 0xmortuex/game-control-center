/**
 * Gathers what the pre-game forecast needs from stores the app already keeps and composes it
 * (src/shared/forecast.ts). Read only and cheap: stored files and caches are used as they are, and
 * the few live reads (running programs, memory, the anti-cheat driver scan) are made at most once
 * per FORECAST_TTL_MS for all games together. A reading that fails becomes null, and the
 * composition lists it as "not checked", never as a pass.
 */
// forecast: begin
import type { DriverRow } from '../../shared/acgate'
import { composeForecast, FORECAST_TTL_MS, type Forecast, type ForecastInput } from '../../shared/forecast'
import type { Language } from '../../shared/i18n'
import { fmt, mainLanguage, t } from '../i18n'

export interface ForecastLive {
  runningPrograms: string[] | null
  memory: { freeBytes: number; totalBytes: number } | null
}

type Stored = Omit<ForecastInput, 'gameId' | 'gameName' | 'now' | 'runningPrograms' | 'memory' | 'anticheat' | 'i18n'> & {
  anticheat: { row: NonNullable<ForecastInput['anticheat']>['row'] } | null
}

export interface ForecastSources {
  now: () => Date
  /** The game profile, or undefined when it is gone. */
  game: (gameId: string) => { id: string; name: string } | undefined
  /** Everything that needs no reading beyond a stored file or a cache. */
  stored: (gameId: string) => Stored
  /** Running programs and memory, read once per fresh set. Each part reports null on its own failure. */
  live: () => Promise<ForecastLive>
  /** The anti-cheat driver scan; null when it could not run. Only asked for by a kernel anti-cheat game. */
  scan: () => Promise<DriverRow[] | null>
  log: (line: string) => void
}

/** One value, read at most once per TTL; concurrent callers share the read in flight. */
class Cached<T> {
  private at = 0
  private value: T | null = null
  private inflight: Promise<T> | null = null
  constructor(
    private readonly read: () => Promise<T>,
    private readonly now: () => Date
  ) {}
  get(): Promise<T> {
    const t = this.now().getTime()
    if (this.value !== null && t - this.at < FORECAST_TTL_MS) return Promise.resolve(this.value)
    if (!this.inflight) {
      this.inflight = this.read()
        .then((v) => {
          this.value = v
          this.at = this.now().getTime()
          return v
        })
        .finally(() => {
          this.inflight = null
        })
    }
    return this.inflight
  }
}

export class ForecastService {
  private readonly live: Cached<ForecastLive>
  private readonly scan: Cached<DriverRow[] | null>
  private readonly cache = new Map<string, { at: number; lang: Language; value: Forecast }>()

  constructor(private readonly s: ForecastSources) {
    this.live = new Cached(() => s.live(), s.now)
    this.scan = new Cached(async () => {
      try {
        return await s.scan()
      } catch (err) {
        s.log(`forecast: the anti-cheat scan failed: ${(err as Error).message}`)
        return null
      }
    }, s.now)
  }

  async get(gameId: string): Promise<Forecast> {
    const game = this.s.game(gameId)
    if (!game) throw new Error(t('games.fc.gameGone'))
    const now = this.s.now()
    const lang = mainLanguage()
    const hit = this.cache.get(gameId)
    // A cached forecast is in the language it was written in; a language switch makes a new one.
    if (hit && hit.lang === lang && now.getTime() - hit.at < FORECAST_TTL_MS) return hit.value
    const { anticheat, ...rest } = this.s.stored(gameId)
    const live = await this.live.get()
    const scan = anticheat && anticheat.row.kernel === true ? await this.scan.get() : null
    const value = composeForecast({
      ...rest,
      gameId: game.id,
      gameName: game.name,
      now,
      runningPrograms: live.runningPrograms,
      memory: live.memory,
      anticheat: anticheat ? { row: anticheat.row, scan } : null,
      i18n: { t, fmt: fmt() }
    })
    this.cache.set(gameId, { at: now.getTime(), lang, value })
    return value
  }
}
// forecast: end
