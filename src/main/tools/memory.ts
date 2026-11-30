/**
 * The Memory tool: a read-only list of processes with their working set and
 * private bytes, and ONE action: trimming the working set of processes the
 * owner ticked, on an explicit click. No timer, no automatic trimming, no
 * standby-list purge.
 *
 * What a trim does (and does not): Windows moves the process's pages out of
 * its working set into the standby/modified lists. RAM shows as "available"
 * right away, but the app has to fault pages back in when it runs again, so
 * it can be slower for a moment. It does not raise FPS.
 */
import path from 'node:path'
import type { MemoryProcess, MemorySnapshot, TrimItemResult, TrimRequestItem, TrimResult } from '../../shared/tools'
import { foldAscii } from './allowlist'
import { t } from '../i18n'
import type { RawMemoryInfo, RawProcess } from './win32-tools'

const win = path.win32

/** Program names (lower case, without .exe) that are never offered for trimming. */
export const DENY_NAMES: ReadonlySet<string> = new Set([
  'system',
  'system idle process',
  '[system process]',
  'registry',
  'memory compression',
  'secure system',
  'smss',
  'csrss',
  'wininit',
  'winlogon',
  'services',
  'lsass',
  'lsaiso',
  'svchost',
  'fontdrvhost',
  'dwm',
  'sihost',
  'ctfmon',
  'audiodg',
  'explorer',
  'msmpeng',
  'mpdefendercoreservice',
  'nissrv',
  'securityhealthservice',
  'securityhealthsystray',
  'smartscreen',
  'sgrmbroker',
  'vgc',
  'vgtray',
  'eaclauncher',
  'winws',
  'nvcontainer',
  'nvdisplay.container',
  'amdrssrcext',
  'radeonsoftware'
])

/** Program-name prefixes of anti-cheat and game-protection services. */
export const DENY_PREFIXES: readonly string[] = ['easyanticheat', 'beservice', 'beclient', 'battleye', 'faceit', 'xigncode', 'gameguard', 'npggnt', 'pnkbstr', 'punkbuster']

export function baseName(name: string): string {
  const n = foldAscii(name)
  return n.endsWith('.exe') ? n.slice(0, -4) : n
}

export interface ProtectionContext {
  /** Windows directory, e.g. C:\Windows */
  systemRoot: string
  ownPids: ReadonlySet<number>
  /** This app's own exe: its renderer and GPU processes are the same program. */
  ownExePath: string | null
  /** Program names (lower case, with .exe) of the games in the profiles. */
  gameExes: ReadonlySet<string>
  /** PIDs of games running right now. */
  gamePids: ReadonlySet<number>
}

/** Why this process must not be trimmed from here, or null when it may be. */
export function protectionReason(p: Pick<RawProcess, 'pid' | 'name' | 'path'>, ctx: ProtectionContext): string | null {
  const base = baseName(p.name)
  if (p.pid <= 4) return t('tools.protect.windows')
  if (ctx.ownPids.has(p.pid)) return t('tools.protect.self')
  if (ctx.ownExePath !== null && p.path !== null && foldAscii(win.normalize(p.path)) === foldAscii(win.normalize(ctx.ownExePath))) return t('tools.protect.self')
  if (ctx.gamePids.has(p.pid)) return t('tools.protect.gameRunning')
  if (ctx.gameExes.has(foldAscii(p.name)) || ctx.gameExes.has(`${base}.exe`)) return t('tools.protect.gameProfile')
  if (DENY_NAMES.has(base)) return t('tools.protect.component')
  for (const prefix of DENY_PREFIXES) if (base.startsWith(prefix)) return t('tools.protect.antiCheat')
  if (p.path === null) return t('tools.protect.noInspect')
  const root = foldAscii(win.normalize(ctx.systemRoot)).replace(/\\+$/, '')
  if (foldAscii(win.normalize(p.path)).startsWith(root + '\\')) return t('tools.protect.windowsComponent')
  return null
}

export interface MemoryDeps {
  readProcesses: () => RawProcess[]
  readMemoryInfo: () => RawMemoryInfo
  emptyWorkingSet: (pid: number) => void
  context: () => ProtectionContext
  now: () => number
}

const LIST_LIMIT = 150
export const MAX_TRIM_ITEMS = 50

export function memorySnapshot(deps: MemoryDeps): MemorySnapshot {
  const info = deps.readMemoryInfo()
  const ctx = deps.context()
  const all = deps.readProcesses()
  const rows: MemoryProcess[] = all
    .map((p) => ({
      pid: p.pid,
      name: p.name,
      workingSetBytes: p.workingSetBytes,
      privateBytes: p.privateBytes,
      protectedReason: protectionReason(p, ctx)
    }))
    .sort((a, b) => (b.workingSetBytes ?? -1) - (a.workingSetBytes ?? -1))
  return { at: deps.now(), ...info, processCount: all.length, processes: rows.slice(0, LIST_LIMIT) }
}

/**
 * Trim the chosen processes. Each request must still match the live process
 * (same PID and same program name) and must pass the deny-list again.
 */
export function trimProcesses(items: readonly TrimRequestItem[], deps: MemoryDeps): TrimResult {
  if (items.length === 0) throw new Error('no process was chosen')
  if (items.length > MAX_TRIM_ITEMS) throw new Error(t('tools.mem.tooMany', { max: MAX_TRIM_ITEMS }))
  const ctx = deps.context()
  const live = new Map(deps.readProcesses().map((p) => [p.pid, p]))
  const results: TrimItemResult[] = []
  const trimmed: number[] = []
  const seen = new Set<number>()
  for (const item of items) {
    if (seen.has(item.pid)) continue
    seen.add(item.pid)
    const p = live.get(item.pid)
    const fail = (error: string, before = 0): void => {
      results.push({ pid: item.pid, name: item.name, ok: false, beforeBytes: before, afterBytes: before, error })
    }
    if (!p || foldAscii(p.name) !== foldAscii(item.name)) {
      fail('the process is gone, or the PID now belongs to another program')
      continue
    }
    const reason = protectionReason(p, ctx)
    if (reason !== null) {
      fail(`refused: ${p.name} is ${reason}`, p.workingSetBytes ?? 0)
      continue
    }
    try {
      deps.emptyWorkingSet(p.pid)
      trimmed.push(p.pid)
    } catch (err) {
      fail((err as Error).message, p.workingSetBytes ?? 0)
    }
  }
  const after = new Map(deps.readProcesses().map((p) => [p.pid, p]))
  for (const pid of trimmed) {
    const before = live.get(pid)
    const now = after.get(pid)
    const beforeBytes = before?.workingSetBytes ?? 0
    const afterBytes = now?.workingSetBytes ?? 0
    results.push({ pid, name: before?.name ?? String(pid), ok: true, beforeBytes, afterBytes, error: null })
  }
  const freedBytes = results.filter((r) => r.ok).reduce((s, r) => s + Math.max(0, r.beforeBytes - r.afterBytes), 0)
  return { at: deps.now(), freedBytes, items: results }
}
