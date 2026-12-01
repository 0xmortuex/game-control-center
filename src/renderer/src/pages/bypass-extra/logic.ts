/**
 * The decisions the Zapret panels make, as plain functions (no React, no IPC),
 * so they are unit tested.
 */
import type {
  AutostartStatus,
  HostlistEditResult,
  HostlistLine,
  HostlistOverview,
  HostlistProfileLists,
  ImportFilePlan,
  ImportPlan,
  LegacyItem,
  PlanFileState
} from '../../../../shared/zapret'
import { ROBLOX_REQUIRED_HOSTS } from '../../../../shared/zapret'
import type { BypassStatus, HelperState } from '../../../../shared/types'
import type { Formatter, Translate } from '../../../../shared/i18n'

export function formatBytes(n: number, fmt: Formatter): string {
  if (n < 1024) return `${fmt.number(n)} B`
  if (n < 1024 * 1024) return `${fmt.number(n / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB`
  return `${fmt.number(n / 1024 / 1024, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} MB`
}

/** The badge of a file in the import plan. */
export function planStateLabel(state: PlanFileState, t: Translate): string {
  return t(`bypass.plan.state.${state}`)
}

export interface PlanSummary {
  /** Files that will be written. */
  toCopy: number
  same: number
  kept: number
  totalBytes: number
  /** The confirm button may be pressed (given the tick box). */
  importable: boolean
  /** One plain sentence for the top of the table. */
  sentence: string
}

export function summarizePlan(plan: ImportPlan, t: Translate): PlanSummary {
  const copy = plan.files.filter((f) => f.state === 'new' || f.state === 'different')
  const same = plan.files.filter((f) => f.state === 'same').length
  const kept = plan.files.filter((f) => f.state === 'kept-edited').length
  const importable = plan.problems.length === 0 && plan.files.length > 0
  let sentence: string
  if (plan.problems.length > 0) sentence = t('bypass.plan.cannot')
  else if (plan.upToDate) sentence = t('bypass.plan.upToDate')
  else {
    const files = t('bypass.plan.files', { count: copy.length })
    sentence = kept > 0 ? t('bypass.plan.willCopyKept', { files, kept: t('bypass.plan.keptLists', { count: kept }) }) : t('bypass.plan.willCopy', { files })
  }
  return { toCopy: copy.length, same, kept, totalBytes: copy.reduce((s, f) => s + f.sizeBytes, 0), importable, sentence }
}

/** What goes back to the main process when the owner confirms: exactly the rows shown. */
export function confirmationOf(plan: ImportPlan): { name: string; sha256: string }[] {
  return plan.files.map((f) => ({ name: f.name, sha256: f.sha256 }))
}

export function canConfirmImport(plan: ImportPlan | null, ticked: boolean): boolean {
  return plan !== null && ticked && plan.problems.length === 0 && plan.files.length > 0
}

export function groupPlanFiles(files: readonly ImportFilePlan[]): { program: ImportFilePlan[]; support: ImportFilePlan[]; lists: ImportFilePlan[] } {
  return {
    program: files.filter((f) => f.role === 'program'),
    support: files.filter((f) => f.role === 'library' || f.role === 'driver'),
    lists: files.filter((f) => f.role === 'hostlist')
  }
}

// ---- hostlists ------------------------------------------------------------------

export const LINES_SHOWN_MAX = 400

export function filterLines(lines: readonly HostlistLine[], query: string, cap = LINES_SHOWN_MAX): { shown: HostlistLine[]; hidden: number } {
  const q = query.trim().toLowerCase()
  const matching = q === '' ? [...lines] : lines.filter((l) => l.text.toLowerCase().includes(q))
  return { shown: matching.slice(0, cap), hidden: Math.max(0, matching.length - cap) }
}

/** Files a profile can edit, falling back to every list when the profile names none in the app's folder. */
export function listsForProfile(overview: HostlistOverview, profileId: string | null): string[] {
  const p: HostlistProfileLists | undefined = overview.profiles.find((x) => x.profileId === profileId)
  if (p && p.files.length > 0) return p.files
  return overview.lists.map((l) => l.file)
}

export function defaultProfileId(overview: HostlistOverview): string | null {
  return overview.profiles.find((p) => p.files.length > 0)?.profileId ?? overview.profiles[0]?.profileId ?? null
}

/** Pasted text -> the values to try: one per word, '#' comments dropped (the main process validates each). */
export function splitPasted(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.split('#')[0] ?? '')
    .flatMap((l) => l.split(/[\s,;]+/))
    .filter((t) => t !== '')
}

/** Lines of feedback after an add or remove, one fact each. */
export function describeEdit(r: HostlistEditResult, t: Translate): string[] {
  const out: string[] = []
  if (r.added.length > 0) out.push(t('bypass.edit.added', { hosts: r.added.join(', ') }))
  if (r.removed.length > 0) out.push(t('bypass.edit.removed', { hosts: r.removed.join(', ') }))
  if (r.alreadyThere.length > 0) out.push(t('bypass.edit.already', { hosts: r.alreadyThere.join(', ') }))
  if (r.notFound.length > 0) out.push(t('bypass.edit.notFound', { hosts: r.notFound.join(', ') }))
  for (const x of r.rejected) out.push(t('bypass.edit.skipped', { input: x.input, reason: x.reason }))
  if (out.length === 0) out.push(t('bypass.edit.nothing'))
  return out
}

export function isRobloxProfile(profileId: string | null, profileName: string | undefined): boolean {
  return profileId === 'roblox' || /roblox/i.test(profileName ?? '')
}

/** Hosts in a Roblox profile's list that the Roblox preset does not need (a host under roblox.com or rbxcdn.com is fine). */
export function nonRobloxHosts(hosts: readonly string[]): string[] {
  return hosts.filter((h) => !ROBLOX_REQUIRED_HOSTS.some((r) => h === r || h.endsWith(`.${r}`)))
}

/** Whether any of these hosts is Discord's (its screen share breaks when winws touches it). */
export function hasDiscordHosts(hosts: readonly string[]): boolean {
  return hosts.some((h) => /(^|\.)(discord(app)?\.(com|net|gg|media)|discord\.gg)$/.test(h))
}

/** The "Restart bypass" button: only meaningful while the app's own bypass runs. */
export function restartTarget(b: Pick<BypassStatus, 'state' | 'profileId'>): string | null {
  return b.state === 'running' && b.profileId ? b.profileId : null
}

// ---- autostart ------------------------------------------------------------------

export interface AutostartView {
  tone: 'ok' | 'warn' | 'info'
  headline: string
  /** The toggle can be used right now. */
  canToggle: boolean
  /** Why it cannot, when it cannot. */
  blockedReason: string | null
}

export function describeAutostart(status: AutostartStatus | null, helper: HelperState, profileName: string | null, t: Translate): AutostartView {
  const blocked = helper === 'safe-mode' ? t('bypass.autostart.blockedSafe') : helper === 'not-installed' ? t('bypass.autostart.blockedHelper') : null
  if (status === null) return { tone: 'info', headline: t('bypass.autostart.reading'), canToggle: false, blockedReason: blocked }
  if (status.registered === true) {
    const name = profileName ?? status.profileId
    return {
      tone: 'ok',
      headline: name ? t('bypass.autostart.onProfile', { name }) : t('bypass.autostart.onAny'),
      canToggle: blocked === null,
      blockedReason: blocked
    }
  }
  if (status.registered === false) return { tone: 'info', headline: t('bypass.autostart.offHeadline'), canToggle: blocked === null, blockedReason: blocked }
  return { tone: 'warn', headline: t('bypass.autostart.unreadable'), canToggle: blocked === null, blockedReason: blocked }
}

// ---- other starters -------------------------------------------------------------

export function copyableCommands(items: readonly LegacyItem[]): string {
  return items
    .map((i) => i.deleteCommand)
    .filter((c): c is string => c !== null)
    .join('\r\n')
}

export function legacyHeadline(items: readonly LegacyItem[], t: Translate): string {
  const others = items.filter((i) => !i.ownedByApp)
  if (others.length === 0) return t('bypass.others.noneFound')
  const tasks = others.filter((i) => i.kind === 'scheduled-task').length
  const running = others.filter((i) => i.kind === 'process').length
  const bits: string[] = []
  if (tasks > 0) bits.push(t('bypass.others.tasks', { count: tasks }))
  const other = others.length - tasks - running
  if (other > 0) bits.push(t('bypass.others.startupEntries', { count: other }))
  if (running > 0) bits.push(t('bypass.others.running', { count: running }))
  return t('bypass.others.found', { list: bits.join(', ') })
}
