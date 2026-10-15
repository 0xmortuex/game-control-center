/**
 * Pre-game forecast: before the person launches a game, say plainly what is likely to go wrong and
 * why, from THIS PC's own history and its state right now.
 *
 * Pure composition. It does not measure anything and it has no scoring engine of its own: it takes
 * the results the app already has (the health watchdog's items, the sessions with their start
 * context and throttle summaries, the lag incidents' named programs, the regression finder's report,
 * the restore journal, the Wi-Fi shield, the anti-cheat gate) and orders them into one list with each
 * item's own wording and evidence, and a link to the existing page that addresses it.
 *
 * Honesty rules, all enforced here:
 *  - there is no FPS or "performance" number; only risks;
 *  - with fewer than MIN_PER_SIDE usable sessions of this game, history-based risks are not made up:
 *    only what is true about the PC right now is listed, and the result says so;
 *  - one cause is reported once (a hot graphics card is one item however many sources show it);
 *  - a reading that was not available is listed under `notChecked`, never as "fine";
 *  - nothing here changes anything: a link only opens a page.
 */
import type { HealthItem } from './health'
import type { DriverRow, GateGameRow } from './acgate'
import { isStillOn, weekdayClock, type JournalEntry } from './restore'
import { MIN_PER_SIDE, MIN_SESSION_MS, type ChangeFact, type RegressionReport } from './regression'
import type { SessionRecord } from './sessions'
import { SHARE_BAND, summaryLine } from './throttle'
import type { WifiSnapshot } from './wifi'

export const FORECAST_TTL_MS = 60_000
/** The most recent sessions looked at for "lately". */
export const RECENT_SESSIONS = 5
/** A session this old is no longer a baseline for what the PC does now. */
export const STALE_BASELINE_DAYS = 90

export type ForecastLevel = 'fix' | 'watch' | 'fine'

export const LEVEL_TITLE: Readonly<Record<ForecastLevel, string>> = {
  fix: 'Fix before playing',
  watch: 'Watch',
  fine: 'Likely fine'
}

/** The causes, in the order they are listed within a level. */
export const CAUSES = ['journal', 'space', 'anticheat', 'driver', 'windows', 'heat', 'background', 'memory', 'wifi', 'baseline'] as const
export type ForecastCause = (typeof CAUSES)[number]

export type ForecastPage = 'doctor' | 'tools' | 'sessions' | 'boost' | 'network' | 'games' | 'overlay'

export interface ForecastLink {
  label: string
  page: ForecastPage
  /** Pass the game to the page (Sessions and Boost open on it). */
  withGame: boolean
}

export interface ForecastItem {
  cause: ForecastCause
  level: ForecastLevel
  title: string
  /** One plain sentence: what is likely to happen and why. */
  text: string
  /** The readings behind it, one short line each. */
  evidence: string[]
  /** The existing page that addresses it; null when there is nothing to do. */
  link: ForecastLink | null
}

export interface Forecast {
  gameId: string
  gameName: string
  /** ISO time the forecast was composed. */
  at: string
  /** Sessions of this game that count (5 minutes or longer, trustworthy clock). */
  sessions: number
  /** Fewer than MIN_PER_SIDE sessions: only current-state items are listed. */
  thin: boolean
  /** The plain sentence about thin history, or null. */
  thinNote: string | null
  /** One line for a card or a Quick find row. */
  headline: string
  /** The worst level among the items ('fine' when nothing needs a look). */
  worst: ForecastLevel
  /** Fix, then Watch, then Likely fine; stable within a level by cause order. */
  items: ForecastItem[]
  /** Things that could not be read, so they are neither fine nor a risk. */
  notChecked: string[]
}

export interface ForecastInput {
  gameId: string
  gameName: string
  now: Date
  /** This game's play history, any order (other games are ignored). */
  sessions: readonly SessionRecord[]
  /** The graphics driver and Windows build now; null when not read. */
  currentDriver: string | null
  currentOsBuild: string | null
  /** The stored health watchdog read (never a fresh one), with the time it was read; null when none exists. */
  health: { at: string | null; items: readonly HealthItem[] } | null
  /** The drive letter ("D") the game lives on, or null when this PC does not know. */
  gameDrive: string | null
  /** Drive letters that hold games (used when the game's own drive is not known). */
  gameDrives: readonly string[]
  /** Names of the programs running now (lower case not required); null when the list could not be read. */
  runningPrograms: readonly string[] | null
  /** Memory in use right now; null when not read. */
  memory: { freeBytes: number; totalBytes: number } | null
  journal: readonly JournalEntry[]
  /** True while this game is running (its own journal entries are then expected). */
  gameRunning: boolean
  /** The regression finder's report for this game; null when it could not be built. */
  regression: RegressionReport | null
  /** Black Box facts of kind driver / windows (empty when the Black Box is off). */
  changes: readonly ChangeFact[]
  wifi: WifiSnapshot | null
  /** The anti-cheat summary of this game and the driver scan rows; null for both when unknown. */
  anticheat: { row: GateGameRow; scan: readonly DriverRow[] | null } | null
}

const LEVEL_RANK: Record<ForecastLevel, number> = { fix: 0, watch: 1, fine: 2 }
const GB = 1024 ** 3

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/** Sessions that say something about how the PC behaves: long enough, clock trusted. */
export function countingSessions(sessions: readonly SessionRecord[], gameId: string): SessionRecord[] {
  return sessions
    .filter((s) => s.gameId === gameId && !s.clockWarning && s.durationMs >= MIN_SESSION_MS)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
}

function item(cause: ForecastCause, level: ForecastLevel, title: string, text: string, evidence: string[], link: ForecastLink | null): ForecastItem {
  return { cause, level, title, text, evidence, link }
}

function driveLabel(letter: string): string {
  return `${letter}:`
}

// ---- one function per cause; each returns an item, or null when it has nothing to say -------------

function journalItem(i: ForecastInput): ForecastItem | null {
  if (i.gameRunning) return null
  // Persistent entries are changes the person meant to keep; only temporary ones left on are leftovers.
  const left = i.journal.filter((e) => !e.persistent && isStillOn(e))
  if (left.length === 0) return null
  const failed = left.filter((e) => e.status === 'failed').length
  const lines = left.slice(0, 3).map((e) => `${e.what} (${weekdayClock(e.at)}${e.gameName ? `, ${e.gameName}` : ''})`)
  if (left.length > 3) lines.push(`and ${left.length - 3} more`)
  return item(
    'journal',
    'fix',
    'Changes from an earlier session were not put back',
    `${plural(left.length, 'change', 'changes')} made for an earlier game ${left.length === 1 ? 'is' : 'are'} still in effect${failed > 0 ? ` (putting back failed for ${failed})` : ''}. They would carry into this session.`,
    lines,
    { label: 'Review them in the Doctor', page: 'doctor', withGame: false }
  )
}

function spaceItem(i: ForecastInput): ForecastItem | null {
  const spaces = (i.health?.items ?? []).filter((h) => h.group === 'space')
  if (spaces.length === 0) return null
  const own = i.gameDrive ? spaces.find((s) => s.id === `space-${i.gameDrive}`) : undefined
  const pool = own ? [own] : spaces.filter((s) => i.gameDrives.length === 0 || i.gameDrives.some((d) => s.id === `space-${d}`))
  const worst = pool.filter((s) => s.verdict === 'act' || s.verdict === 'watch').sort((a, b) => (a.verdict === b.verdict ? 0 : a.verdict === 'act' ? -1 : 1))[0]
  if (!worst || worst.verdict === 'unavailable') return null
  const where = own ? driveLabel(i.gameDrive as string) : 'a drive that holds your games'
  return item(
    'space',
    worst.verdict === 'act' ? 'fix' : 'watch',
    `Low free space on ${where}`,
    worst.verdict === 'act'
      ? `${own ? `${where} is where this game lives and it` : 'A drive that holds your games'} is nearly full. Games stall when loading, patching and writing shader caches there.`
      : `${own ? `${where} is where this game lives and it` : 'A drive that holds your games'} is getting full. Loading and shader caches can slow down as it fills.`,
    [worst.reading, worst.meaning],
    { label: 'Free up space in Tools', page: 'tools', withGame: false }
  )
}

function anticheatItem(i: ForecastInput): ForecastItem | null {
  const ac = i.anticheat
  if (!ac || ac.row.kernel !== true) return null
  const evidence: string[] = [`Anti-cheat: ${ac.row.anticheat}`]
  const attention = (ac.scan ?? []).filter((r) => r.attention)
  for (const r of attention.slice(0, 3)) evidence.push(`${r.label}: ${r.detail}`)
  const risky = ac.row.mode === 'warn' ? ac.row.risky : []
  if (risky.length > 0) evidence.push(`Set up for this game and documented as risky with it: ${risky.join(', ')}`)
  if (attention.length === 0 && risky.length === 0) return null
  return item(
    'anticheat',
    'watch',
    'Anti-cheat may object to something on this PC',
    attention.length > 0
      ? 'This game uses a kernel-level anti-cheat, and the scan found a driver or setting such anti-cheats are strict about.'
      : 'This game uses a kernel-level anti-cheat, and a feature set up for it is documented as risky with that anti-cheat.',
    evidence,
    { label: 'Open the anti-cheat settings', page: 'games', withGame: false }
  )
}

/** The last session's value of a context field, then the one before it. */
function lastContext(sessions: readonly SessionRecord[], pick: (s: SessionRecord) => string | undefined): { value: string; since: SessionRecord } | null {
  for (let k = sessions.length - 1; k >= 0; k--) {
    const s = sessions[k] as SessionRecord
    const v = pick(s)
    if (v !== undefined) return { value: v, since: s }
  }
  return null
}

function changeItem(
  i: ForecastInput,
  kind: 'driver' | 'windows',
  hist: readonly SessionRecord[],
  current: string | null,
  pick: (s: SessionRecord) => string | undefined,
  names: { title: string; what: string }
): ForecastItem | null {
  if (hist.length < MIN_PER_SIDE) return null
  const last = lastContext(hist, pick)
  const newest = hist[hist.length - 1]
  const evidence: string[] = []
  let changed = false
  if (current !== null && last && last.value !== current) {
    changed = true
    const ran = hist.filter((s) => pick(s) === last.value).length
    evidence.push(`${names.what} was ${last.value} in your last session of this game (${last.since.startedAt.slice(0, 10)}) and is ${current} now; ${plural(ran, 'session', 'sessions')} ran on the old one.`)
  }
  // The Black Box saw an update after the last session ended (covers a change the sessions' start facts missed).
  const lastEnd = newest ? Date.parse(newest.endedAt) : NaN
  const seen = i.changes.filter((c) => c.kind === kind && Date.parse(c.at) > lastEnd)
  if (!changed && seen.length > 0) {
    changed = true
    evidence.push(...seen.slice(0, 2).map((c) => `${c.text} (${c.at.slice(0, 10)})`))
  }
  if (!changed) return null
  // The regression finder's own sentence when an earlier change of this kind already looked worse for this game.
  const worse = i.regression?.points.find((p) => p.overall === 'worse' && p.facts.some((f) => f.kind === kind))
  if (worse) evidence.push(`Earlier: ${worse.sentence}`)
  if (kind === 'driver') {
    const resets = (i.health?.items ?? []).find((h) => h.id === 'gpu-resets' && (h.verdict === 'watch' || h.verdict === 'act'))
    if (resets) evidence.push(`${resets.title}: ${resets.reading}`)
  }
  return item(
    kind,
    'watch',
    `${names.title} changed since your last session`,
    `No session of this game has run on the new ${kind === 'driver' ? 'driver' : 'Windows build'} yet, so the app cannot say whether play will be better or worse. If it feels off, the page that compares sessions before and after the change will say.`,
    evidence,
    { label: 'See "What changed?" for this game', page: 'sessions', withGame: true }
  )
}

function heatItem(i: ForecastInput, hist: readonly SessionRecord[]): ForecastItem | null {
  const evidence: string[] = []
  let level: ForecastLevel | null = null
  const hot = (i.health?.items ?? []).filter((h) => h.group === 'temperature' && (h.verdict === 'watch' || h.verdict === 'act'))
  const temp = hot[0]
  if (temp) {
    evidence.push(`${temp.title}: ${temp.reading}`)
    level = temp.verdict === 'act' ? 'fix' : 'watch'
  }
  if (hist.length >= MIN_PER_SIDE) {
    const recent = hist.slice(-RECENT_SESSIONS)
    const held = recent.filter((s) => {
      const t = s.summary?.throttle
      return t !== null && t !== undefined && t.dominant !== null && t.share >= SHARE_BAND.high
    })
    if (held.length >= 2) {
      const worst = held.map((s) => s.summary?.throttle).filter((t): t is NonNullable<typeof t> => t !== null && t !== undefined).sort((a, b) => b.share - a.share)[0]
      evidence.push(`${held.length} of your last ${recent.length} sessions held clocks back a quarter of the time or more.`)
      if (worst) evidence.push(summaryLine(worst))
      level = level ?? 'watch'
    }
  }
  if (level === null) return null
  return item(
    'heat',
    level,
    'The graphics card or CPU was held back lately',
    'Clocks were held back by heat or a power limit in recent play, so frame rate can sag after the first minutes. Nothing changes on its own.',
    evidence,
    { label: 'See the Throttle view for each session', page: 'sessions', withGame: true }
  )
}

/** Programs named as the busiest in this game's lag incidents, with the sessions they appeared in. */
export function culpritRecord(hist: readonly SessionRecord[]): Map<string, { sessions: number; of: number; what: 'cpu' | 'disk'; name: string }> {
  const out = new Map<string, { sessions: number; of: number; what: 'cpu' | 'disk'; name: string }>()
  const withIncidents = hist.filter((s) => (s.incidents?.length ?? 0) > 0)
  for (const s of withIncidents) {
    const seen = new Set<string>()
    for (const inc of s.incidents ?? []) {
      for (const sus of inc.suspects) {
        const key = sus.name.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        const cur = out.get(key)
        if (cur) cur.sessions += 1
        else out.set(key, { sessions: 1, of: withIncidents.length, what: sus.what, name: sus.name })
      }
    }
  }
  for (const v of out.values()) v.of = withIncidents.length
  return out
}

function backgroundItems(i: ForecastInput, hist: readonly SessionRecord[]): ForecastItem[] {
  if (i.runningPrograms === null || hist.length < MIN_PER_SIDE) return []
  const running = new Set(i.runningPrograms.map((n) => n.toLowerCase()))
  const out: ForecastItem[] = []
  const rec = [...culpritRecord(hist).entries()].filter(([name, v]) => running.has(name) && v.sessions >= 2).sort((a, b) => b[1].sessions - a[1].sessions)
  for (const [, v] of rec.slice(0, 2)) {
    const often = v.sessions >= 3 && v.sessions / Math.max(1, v.of) >= 0.5
    out.push(
      item(
        'background',
        often ? 'fix' : 'watch',
        `${v.name} is running and has slowed this game before`,
        `${v.name} was named as the busiest program (${v.what === 'cpu' ? 'processor' : 'disk'}) in ${v.sessions} of ${v.of} sessions of this game that had lag, and it is running now.`,
        [`${v.name}: named in ${v.sessions} of ${v.of} sessions of this game that had lag incidents`],
        { label: 'Close it automatically in the boost', page: 'boost', withGame: true }
      )
    )
  }
  return out
}

function memoryItem(i: ForecastInput): ForecastItem | null {
  const m = i.memory
  if (!m || m.totalBytes <= 0) return null
  const share = m.freeBytes / m.totalBytes
  if (share >= 0.15 && m.freeBytes >= 2 * GB) return null
  return item(
    'memory',
    'watch',
    'Little free memory right now',
    'Windows would have to push things out of memory as soon as the game loads, which shows up as stutter.',
    [`${(m.freeBytes / GB).toFixed(1)} GB free of ${(m.totalBytes / GB).toFixed(1)} GB (${Math.round(share * 100)}%)`],
    { label: 'Free memory in Tools', page: 'tools', withGame: false }
  )
}

function wifiItem(i: ForecastInput): ForecastItem | null {
  const w = i.wifi
  if (!w || w.state !== 'connected') return null
  const recs = w.recommendations.filter((r) => r.id === 'roaming' || r.id === 'signal' || r.id === 'congestion')
  if (recs.length === 0) return null
  const evidence: string[] = []
  if (w.current) evidence.push(`Signal ${w.current.signalPercent}% (about ${w.rssiDbm} dBm), ${w.current.band ?? '?'} GHz channel ${w.current.channel}`)
  if (w.correlation.status === 'lines-up') evidence.push(w.correlation.text)
  evidence.push(...recs.map((r) => r.text))
  return item(
    'wifi',
    'watch',
    'The Wi-Fi link is weak or busy',
    'Online games feel this as short freezes and rubber-banding, not as lower frame rate.',
    evidence,
    { label: 'Open the Wi-Fi shield', page: 'network', withGame: false }
  )
}

function baselineItem(i: ForecastInput, hist: readonly SessionRecord[]): ForecastItem | null {
  if (hist.length < MIN_PER_SIDE) return null
  const recent = hist.slice(-RECENT_SESSIONS)
  const withFrames = recent.filter((s) => s.summary !== null && s.summary.frames > 0)
  const newest = hist[hist.length - 1] as SessionRecord
  const ageDays = (i.now.getTime() - Date.parse(newest.endedAt)) / 86_400_000
  const evidence: string[] = []
  if (withFrames.length === 0) evidence.push(`None of the last ${plural(recent.length, 'session', 'sessions')} has frame data.`)
  if (ageDays > STALE_BASELINE_DAYS) evidence.push(`The last session of this game was ${Math.round(ageDays)} days ago.`)
  if (evidence.length === 0) return null
  return item(
    'baseline',
    'watch',
    'No recent session to compare with',
    'Without a recent session with frame data the app cannot tell a slow session from a normal one. Turning the overlay on for this game records it.',
    evidence,
    { label: 'Open the overlay page', page: 'overlay', withGame: false }
  )
}

// ---- composition -----------------------------------------------------------------------------------

export function composeForecast(i: ForecastInput): Forecast {
  const hist = countingSessions(i.sessions, i.gameId)
  const thin = hist.length < MIN_PER_SIDE
  const notChecked: string[] = []

  const found: (ForecastItem | null)[] = [
    journalItem(i),
    spaceItem(i),
    anticheatItem(i),
    changeItem(i, 'driver', hist, i.currentDriver, (s) => s.context?.gpuDriver, { title: 'The graphics driver', what: 'The driver' }),
    changeItem(i, 'windows', hist, i.currentOsBuild, (s) => s.context?.osBuild, { title: 'Windows', what: 'The Windows build' }),
    heatItem(i, hist),
    ...backgroundItems(i, hist),
    memoryItem(i),
    wifiItem(i),
    baselineItem(i, hist)
  ]
  // One cause is reported once: if two producers named the same cause the first (higher priority) wins
  // and the other's evidence is appended, so nothing is double counted and nothing is lost.
  const merged: ForecastItem[] = []
  for (const it of found) {
    if (!it) continue
    const same = merged.find((m) => m.cause === it.cause && (it.cause !== 'background' || m.title === it.title))
    if (same) {
      for (const e of it.evidence) if (!same.evidence.includes(e)) same.evidence.push(e)
      if (LEVEL_RANK[it.level] < LEVEL_RANK[same.level]) same.level = it.level
    } else merged.push(it)
  }

  // Things that were not read: honest "not checked", never a quiet pass.
  const healthItems = i.health?.items ?? []
  if (i.health === null || i.health.at === null) notChecked.push('Drive health and free space have not been read yet (the Doctor reads them once a day).')
  else if (!healthItems.some((h) => h.group === 'space' && h.verdict !== 'unavailable')) notChecked.push('Free space could not be read.')
  if (i.runningPrograms === null) notChecked.push('The running programs could not be read.')
  if (i.memory === null) notChecked.push('Free memory could not be read.')
  if (i.wifi === null || i.wifi.state === 'waiting' || i.wifi.state === 'unreadable' || i.wifi.state === 'error') notChecked.push('The Wi-Fi link has not been measured (it is measured while the Network page is open or a game runs).')
  if (i.currentDriver === null && !thin) notChecked.push('The graphics driver version could not be read, so a driver change cannot be ruled out.')
  if (i.anticheat && i.anticheat.row.kernel === true && i.anticheat.scan === null) notChecked.push('The anti-cheat driver scan could not run.')
  if (i.regression === null && !thin) notChecked.push('The "What changed?" analysis could not be built.')

  // Likely fine: what was checked and came back clean, from the same sources.
  const has = (c: ForecastCause): boolean => merged.some((m) => m.cause === c)
  const fine: ForecastItem[] = []
  const fineItem = (cause: ForecastCause, title: string, ev: string): void => {
    if (!has(cause)) fine.push(item(cause, 'fine', title, ev, [], null))
  }
  const spaceRead = healthItems.some((h) => h.group === 'space' && h.verdict === 'ok')
  if (spaceRead) {
    const own = i.gameDrive ? healthItems.find((h) => h.id === `space-${i.gameDrive}`) : undefined
    fineItem('space', own ? `Free space on ${driveLabel(i.gameDrive as string)} is fine` : 'Free space is fine', own ? own.reading : 'The drives that hold games have room.')
  }
  if (!i.gameRunning) fineItem('journal', 'Nothing left over from earlier sessions', 'Every change made for an earlier game was put back.')
  if (!thin && i.currentDriver !== null) fineItem('driver', 'The graphics driver is the same as in your last session', i.currentDriver)
  if (i.wifi && i.wifi.state === 'wired') fine.push(item('wifi', 'fine', 'The connection is wired', 'No Wi-Fi risk.', [], null))
  else if (i.wifi && i.wifi.state === 'connected') fineItem('wifi', 'The Wi-Fi link looks steady', i.wifi.headline)
  if (i.memory) fineItem('memory', 'Enough free memory', `${(i.memory.freeBytes / GB).toFixed(1)} GB free`)
  if (i.anticheat && i.anticheat.row.kernel === true) fineItem('anticheat', 'No anti-cheat concern found', i.anticheat.row.anticheat)

  const all = [...merged, ...fine].sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || CAUSES.indexOf(a.cause) - CAUSES.indexOf(b.cause))
  const fixN = all.filter((x) => x.level === 'fix').length
  const watchN = all.filter((x) => x.level === 'watch').length
  const worst: ForecastLevel = fixN > 0 ? 'fix' : watchN > 0 ? 'watch' : 'fine'
  const headline =
    worst === 'fix'
      ? `${plural(fixN, 'thing', 'things')} to fix before playing${watchN > 0 ? `, ${watchN} to watch` : ''}`
      : worst === 'watch'
        ? `${plural(watchN, 'thing', 'things')} to watch`
        : notChecked.length > 0
          ? 'Nothing found; some things could not be checked'
          : 'Likely fine'
  const thinNote = thin
    ? `Not enough history yet: ${hist.length === 0 ? 'no session' : plural(hist.length, 'session', 'sessions')} of ${i.gameName} so far (${MIN_PER_SIDE} are needed to compare). Only what is true about this PC right now is listed.`
    : null

  return { gameId: i.gameId, gameName: i.gameName, at: i.now.toISOString(), sessions: hist.length, thin, thinNote, headline, worst, items: all, notChecked }
}
