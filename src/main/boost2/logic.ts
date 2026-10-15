/**
 * Pure logic of the advanced boost: parsers for what Windows tells us, the CPU-topology analysis,
 * the background-app allow-list check and the plan builder. Nothing here touches the system.
 */
import {
  BACKGROUND_ALLOW_LIST,
  FSO_FLAG,
  POWER_SETTINGS,
  REGISTRY_TARGETS,
  isSafeExePath,
  tweakDef,
  type AdvancedPlan,
  type GameAdvancedConfig,
  type PlanSkip,
  type PlannedStep,
  type PowerSettingKey,
  type RegistryTargetId,
  type StepSpec,
  type TweakId
} from '../../shared/boost2'
import { PROTECTED_EXES } from '../boost/plan'
import type { GameChild } from '../processes/game-tree'
import { DENY_NAMES, DENY_PREFIXES, baseName } from '../tools/memory'

// ---- parsers -----------------------------------------------------------------------------------

/**
 * `powercfg /query <scheme> <subgroup> <setting>` ends with the AC and then the DC setting index as
 * 0x-prefixed hex. Only that shape is relied on, so the text language does not matter.
 */
export function parsePowerQuery(text: string): { ac: number; dc: number } {
  const hex = [...text.matchAll(/0x([0-9a-f]{8})\s*$/gim)].map((m) => Number.parseInt(m[1] as string, 16))
  if (hex.length < 2) throw new Error('powercfg /query did not return the setting value')
  const ac = hex[hex.length - 2] as number
  const dc = hex[hex.length - 1] as number
  return { ac, dc }
}

export type RegRead = { present: false } | { present: true; type: string; data: number | string }

/** One value from `reg query <key> /v <name>` output. null when the value is not listed. */
export function parseRegQuery(text: string, name: string): RegRead {
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s+(.+?)\s{2,}(REG_[A-Z_]+)\s*(.*)$/.exec(raw)
    if (!m || (m[1] as string).toLowerCase() !== name.toLowerCase()) continue
    const type = m[2] as string
    const value = (m[3] as string).trim()
    if (type === 'REG_DWORD') {
      const n = /^0x([0-9a-f]+)$/i.exec(value)
      if (!n) throw new Error(`unexpected REG_DWORD text "${value}"`)
      return { present: true, type, data: Number.parseInt(n[1] as string, 16) }
    }
    return { present: true, type, data: value }
  }
  return { present: false }
}

/** Compat-layer flags: "~ RUNASADMIN HIGHDPIAWARE" -> tokens without the leading "~". */
function layerTokens(value: string | null): string[] {
  if (value === null) return []
  return value.split(/\s+/).filter((t) => t !== '' && t !== '~')
}

export function hasFsoFlag(value: string | null): boolean {
  return layerTokens(value).includes(FSO_FLAG)
}

/** The layer string with the flag added, keeping whatever flags were there. */
export function withFsoFlag(value: string | null): string {
  const tokens = layerTokens(value)
  if (!tokens.includes(FSO_FLAG)) tokens.push(FSO_FLAG)
  return `~ ${tokens.join(' ')}`
}

// ---- CPU topology ----------------------------------------------------------------------------------

export interface CpuSetRecord {
  id: number
  coreIndex: number
  logicalIndex: number
  efficiencyClass: number
}

/** Parses the buffer GetSystemCpuSetInformation fills (variable-length records). Throws on a malformed buffer. */
export function parseCpuSetBuffer(buf: Uint8Array, length: number): CpuSetRecord[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const out: CpuSetRecord[] = []
  let off = 0
  while (off < length) {
    if (off + 24 > length) throw new Error('CPU set buffer ends inside a record')
    const size = view.getUint32(off, true)
    if (size < 24 || off + size > length) throw new Error(`CPU set record has an impossible size (${size})`)
    const type = view.getUint32(off + 4, true)
    if (type === 0) {
      out.push({
        id: view.getUint32(off + 8, true),
        logicalIndex: view.getUint8(off + 14),
        coreIndex: view.getUint8(off + 15),
        efficiencyClass: view.getUint8(off + 18)
      })
    }
    off += size
  }
  return out
}

export interface HybridInfo {
  /** More than one efficiency class was read. */
  hybrid: boolean
  /** The reading itself can be trusted (it parsed completely and had at least one record). */
  reliable: boolean
  /** CPU set ids of one thread per performance core (empty unless hybrid and reliable). */
  pCoreIds: number[]
  pCores: number
  eCores: number
  note: string
}

export function analyzeTopology(records: readonly CpuSetRecord[] | null, problem: string | null = null): HybridInfo {
  if (records === null || records.length === 0) {
    return { hybrid: false, reliable: false, pCoreIds: [], pCores: 0, eCores: 0, note: problem ?? 'The core types could not be read.' }
  }
  const classes = [...new Set(records.map((r) => r.efficiencyClass))].sort((a, b) => a - b)
  if (classes.length < 2) {
    return { hybrid: false, reliable: true, pCoreIds: [], pCores: new Set(records.map((r) => r.coreIndex)).size, eCores: 0, note: 'All cores are the same type.' }
  }
  const top = classes[classes.length - 1] as number
  const pCoreIds: number[] = []
  const seenCores = new Set<number>()
  for (const r of [...records].sort((a, b) => a.logicalIndex - b.logicalIndex)) {
    if (r.efficiencyClass !== top || seenCores.has(r.coreIndex)) continue
    seenCores.add(r.coreIndex)
    pCoreIds.push(r.id)
  }
  const eCores = new Set(records.filter((r) => r.efficiencyClass !== top).map((r) => r.coreIndex)).size
  return { hybrid: true, reliable: true, pCoreIds, pCores: pCoreIds.length, eCores, note: `${pCoreIds.length} performance cores and ${eCores} efficiency cores.` }
}

// ---- process rows and the background allow-list -------------------------------------------------------

export interface ProcRow {
  pid: number
  ppid: number
  name: string
  path: string | null
}

const allowSet = new Set(BACKGROUND_ALLOW_LIST)

/** Why this program must not be touched as a background app, or null when it may be. */
export function backgroundRefusal(name: string, gameExe: string): string | null {
  const key = name.toLowerCase()
  const base = baseName(key)
  if (key === gameExe.toLowerCase()) return 'it is the game itself'
  if (PROTECTED_EXES.has(key)) return 'it is a protected Windows or app process'
  if (DENY_NAMES.has(base)) return 'it is a Windows, security or driver component'
  for (const p of DENY_PREFIXES) if (base.startsWith(p)) return 'it is an anti-cheat service'
  if (!allowSet.has(key)) return 'it is not on the list of apps this tweak may touch'
  return null
}

/** PIDs of the game, everything it started, and everything that started it (its launcher chain). */
export function gameTree(procs: readonly ProcRow[], gamePids: readonly number[]): Set<number> {
  const tree = new Set<number>(gamePids)
  const byPid = new Map(procs.map((p) => [p.pid, p]))
  for (const start of gamePids) {
    let cur = byPid.get(start)
    const guard = new Set<number>()
    while (cur && cur.ppid > 4 && !guard.has(cur.pid)) {
      guard.add(cur.pid)
      tree.add(cur.ppid)
      cur = byPid.get(cur.ppid)
    }
  }
  for (const p of procs) {
    if (!tree.has(p.pid) && descendsFromGame(p, gamePids, byPid)) tree.add(p.pid)
  }
  return tree
}

/** True when walking up from p reaches one of the game PIDs. */
function descendsFromGame(p: ProcRow, gamePids: readonly number[], byPid: Map<number, ProcRow>): boolean {
  const seen = new Set<number>()
  let cur: ProcRow | undefined = p
  while (cur && !seen.has(cur.pid)) {
    if (gamePids.includes(cur.pid)) return true
    seen.add(cur.pid)
    cur = byPid.get(cur.ppid)
  }
  return false
}

// ---- the plan ---------------------------------------------------------------------------------------------

export type PowerRead = { ac: number } | { unavailable: string }

export interface PlanEnv {
  procs: readonly ProcRow[]
  ownPids: ReadonlySet<number>
  activeScheme: string | null
  power: Partial<Record<PowerSettingKey, PowerRead>>
  registry: Partial<Record<RegistryTargetId, RegRead | { error: string }>>
  /** The compat layer value for the game's exe path: string, null (absent) or an error. */
  layer: { value: string | null } | { error: string } | null
  hybrid: HybridInfo
  /** The programs the listed game started that are the ones playing (they present frames or own the window). */
  children?: readonly GameChild[]
}

export interface PlanGame {
  id: string
  name: string
  exe: string
}

const TWEAK_POWER: Partial<Record<TweakId, PowerSettingKey>> = {
  'power.minProcessor': 'minProcessorState',
  'power.usbSuspendOff': 'usbSelectiveSuspend',
  'power.pcieLinkOff': 'pcieLinkState'
}

/** The file name of a Windows path, lower case. */
function fileNameOf(p: string): string {
  return p.slice(p.lastIndexOf('\\') + 1).toLowerCase()
}

/**
 * The programs a per-process tweak goes to: the listed game's own processes, and the child
 * programs that actually play (listed first-hand by the caller, already filtered by the gate).
 * A child never has a protected name and is never this app.
 */
export function playingProcesses(procs: readonly ProcRow[], gameExe: string, ownPids: ReadonlySet<number>, children: readonly GameChild[] = []): { row: ProcRow; startedBy: string | null }[] {
  const gameKey = gameExe.toLowerCase()
  const own = procs.filter((p) => p.name.toLowerCase() === gameKey && !ownPids.has(p.pid)).map((row) => ({ row, startedBy: null as string | null }))
  const ids = new Set(own.map((o) => o.row.pid))
  const kids: { row: ProcRow; startedBy: string | null }[] = []
  for (const c of children) {
    if (ids.has(c.pid) || ownPids.has(c.pid) || PROTECTED_EXES.has(c.name.toLowerCase())) continue
    const row = procs.find((p) => p.pid === c.pid)
    if (row) kids.push({ row, startedBy: c.parentName || gameExe })
  }
  return [...own, ...kids]
}

/** The file of the program that plays: a child's own file when the listed program started one, else the listed program's. */
export function playingExePath(procs: readonly ProcRow[], gameExe: string, ownPids: ReadonlySet<number>, children: readonly GameChild[] = []): string | null {
  const all = playingProcesses(procs, gameExe, ownPids, children)
  const kid = all.find((x) => x.startedBy !== null && x.row.path !== null)
  return (kid ?? all.find((x) => x.row.path !== null))?.row.path ?? null
}

/** A game's exe path only counts when its file name is that game's own exe (never another game's). */
export function exeBelongsToGame(exePath: string, gameExe: string): boolean {
  return fileNameOf(exePath) === gameExe.trim().toLowerCase()
}

export function buildAdvancedPlan(game: PlanGame, config: GameAdvancedConfig, env: PlanEnv): AdvancedPlan {
  const steps: PlannedStep[] = []
  const skipped: PlanSkip[] = []
  const warnings: string[] = []
  const on = new Set(config.tweaks)
  const playing = playingProcesses(env.procs, game.exe, env.ownPids, env.children)
  const gameProcs = playing.map((x) => x.row)
  const startedBy = new Map(playing.map((x) => [x.row.pid, x.startedBy] as const))
  const label = (p: ProcRow): string => (startedBy.get(p.pid) ? `${p.name} (started by ${startedBy.get(p.pid)})` : p.name)
  const gamePids = gameProcs.map((p) => p.pid)

  const add = (tweak: TweakId, spec: StepSpec, text: string): void => {
    steps.push({ tweak, spec, persistent: tweakDef(tweak).persistent, text })
  }
  const skip = (tweak: TweakId, reason: string): void => {
    skipped.push({ tweak, reason })
  }

  // Order matters: the restore walks it backwards.
  if (on.has('game.ecoQosOff')) {
    if (gamePids.length === 0) skip('game.ecoQosOff', `${game.exe} is not running.`)
    for (const p of gameProcs) add('game.ecoQosOff', { kind: 'throttle', pid: p.pid, name: p.name, mode: 'off' }, `${label(p)} (PID ${p.pid}): efficiency mode forced off`)
  }

  if (on.has('game.cpuSetPCores')) {
    if (gamePids.length === 0) skip('game.cpuSetPCores', `${game.exe} is not running.`)
    else if (!env.hybrid.reliable) skip('game.cpuSetPCores', `Not used: ${env.hybrid.note}`)
    else if (!env.hybrid.hybrid) skip('game.cpuSetPCores', 'Not used: this CPU has only one core type.')
    else {
      for (const p of gameProcs) add('game.cpuSetPCores', { kind: 'cpuSet', pid: p.pid, name: p.name, ids: env.hybrid.pCoreIds }, `${label(p)} (PID ${p.pid}): prefer ${env.hybrid.pCores} performance cores`)
    }
  }

  if (on.has('bg.ecoQos') || on.has('bg.trimWorkingSet')) {
    const tree = gameTree(env.procs, gamePids)
    const chosen: ProcRow[] = []
    for (const name of config.backgroundApps) {
      const refusal = backgroundRefusal(name, game.exe)
      if (refusal) {
        warnings.push(`${name} is not touched: ${refusal}.`)
        continue
      }
      const rows = env.procs.filter((p) => p.name.toLowerCase() === name.toLowerCase())
      for (const r of rows) {
        if (env.ownPids.has(r.pid)) continue
        if (tree.has(r.pid)) {
          warnings.push(`${r.name} (PID ${r.pid}) is part of the game's own process tree and is not touched.`)
          continue
        }
        chosen.push(r)
      }
    }
    if (config.backgroundApps.length === 0) {
      if (on.has('bg.ecoQos')) skip('bg.ecoQos', 'No background apps are ticked.')
      if (on.has('bg.trimWorkingSet')) skip('bg.trimWorkingSet', 'No background apps are ticked.')
    } else if (chosen.length === 0) {
      if (on.has('bg.ecoQos')) skip('bg.ecoQos', 'None of the ticked apps is running (or they were refused).')
      if (on.has('bg.trimWorkingSet')) skip('bg.trimWorkingSet', 'None of the ticked apps is running (or they were refused).')
    }
    if (on.has('bg.ecoQos')) {
      for (const r of chosen) {
        add('bg.ecoQos', { kind: 'throttle', pid: r.pid, name: r.name, mode: 'on' }, `${r.name} (PID ${r.pid}): efficiency mode on`)
        add('bg.ecoQos', { kind: 'priority', pid: r.pid, name: r.name, to: 'belowNormal' }, `${r.name} (PID ${r.pid}): priority below normal`)
      }
    }
    if (on.has('bg.trimWorkingSet')) {
      for (const r of chosen) add('bg.trimWorkingSet', { kind: 'trim', pid: r.pid, name: r.name }, `${r.name} (PID ${r.pid}): working set trimmed once`)
    }
  }

  for (const tweak of ['power.minProcessor', 'power.usbSuspendOff', 'power.pcieLinkOff'] as const) {
    if (!on.has(tweak)) continue
    const key = TWEAK_POWER[tweak] as PowerSettingKey
    const def = POWER_SETTINGS[key]
    const read = env.power[key]
    if (env.activeScheme === null) skip(tweak, 'Could not tell which power plan is active.')
    else if (!read) skip(tweak, 'The setting was not read.')
    else if ('unavailable' in read) skip(tweak, `Not available on this PC: ${read.unavailable}`)
    else if (read.ac === def.gameValue) skip(tweak, `Already ${def.describe(read.ac)} on the active plan.`)
    else add(tweak, { kind: 'power', scheme: env.activeScheme, setting: key, value: def.gameValue }, `${def.title} (plugged in): ${def.describe(read.ac)} to ${def.describe(def.gameValue)}`)
  }

  if (on.has('timer.resolution')) add('timer.resolution', { kind: 'timer', hundredNs: 5000 }, 'System timer: 0.5 ms requested by this app')

  if (on.has('capture.gameDvrOff')) {
    for (const target of ['gameDvrEnabled', 'appCaptureEnabled'] as const) {
      const r = env.registry[target]
      if (!r) skip('capture.gameDvrOff', `${REGISTRY_TARGETS[target].key} was not read.`)
      else if ('error' in r) skip('capture.gameDvrOff', `Could not read it: ${r.error}`)
      else if (r.present && r.data === 0) skip('capture.gameDvrOff', `${REGISTRY_TARGETS[target].key} is already off.`)
      else add('capture.gameDvrOff', { kind: 'registry', target, valueName: null, data: 0 }, `${REGISTRY_TARGETS[target].valueName}: ${r.present ? String(r.data) : 'not set'} to 0`)
    }
  }

  if (on.has('capture.gameModeOn')) {
    const r = env.registry.autoGameMode
    if (!r) skip('capture.gameModeOn', 'The Game Mode value was not read.')
    else if ('error' in r) skip('capture.gameModeOn', `Could not read it: ${r.error}`)
    else if (!r.present) skip('capture.gameModeOn', 'Game Mode is already on (Windows default).')
    else if (r.data === 1) skip('capture.gameModeOn', 'Game Mode is already on.')
    else add('capture.gameModeOn', { kind: 'registry', target: 'autoGameMode', valueName: null, data: 1 }, `AutoGameModeEnabled: ${String(r.data)} to 1`)
  }

  if (on.has('game.fullscreenOptOff')) {
    const running = playingExePath(env.procs, game.exe, env.ownPids, env.children) ?? undefined
    const saved = config.exePath !== null && exeBelongsToGame(config.exePath, game.exe) ? config.exePath : null
    const p = running ?? saved
    if (!p && config.exePath !== null) {
      skip('game.fullscreenOptOff', `The saved file location (${fileNameOf(config.exePath)}) is not ${game.exe}, so it is not used. Start the game once with this page open.`)
    } else if (!p) skip('game.fullscreenOptOff', `${game.exe}'s file location is not known yet: start the game once with this page open.`)
    else if (!isSafeExePath(p)) skip('game.fullscreenOptOff', 'The game\'s file location is not a plain drive path to an .exe, so it is not used.')
    else if (!env.layer) skip('game.fullscreenOptOff', 'The current compatibility flags were not read.')
    else if ('error' in env.layer) skip('game.fullscreenOptOff', `Could not read the compatibility flags: ${env.layer.error}`)
    else if (hasFsoFlag(env.layer.value)) skip('game.fullscreenOptOff', 'The flag is already set for this exe.')
    else add('game.fullscreenOptOff', { kind: 'registry', target: 'compatLayer', valueName: p, data: withFsoFlag(env.layer.value) }, `${p}: add "Disable fullscreen optimizations" (applies the next time the game starts)`)
  }

  if (steps.length === 0 && skipped.length === 0) warnings.push('No advanced tweak is switched on for this game.')
  return { gameId: game.id, gameName: game.name, steps, skipped, warnings }
}
