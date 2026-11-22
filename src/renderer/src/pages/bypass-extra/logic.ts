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

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

export const PLAN_STATE_LABEL: Record<PlanFileState, string> = {
  new: 'New',
  same: 'Already the same',
  different: 'Will be replaced',
  'kept-edited': 'Your edited list is kept'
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

export function summarizePlan(plan: ImportPlan): PlanSummary {
  const copy = plan.files.filter((f) => f.state === 'new' || f.state === 'different')
  const same = plan.files.filter((f) => f.state === 'same').length
  const kept = plan.files.filter((f) => f.state === 'kept-edited').length
  const importable = plan.problems.length === 0 && plan.files.length > 0
  let sentence: string
  if (plan.problems.length > 0) sentence = 'This folder cannot be imported.'
  else if (plan.upToDate) sentence = 'The app already has exactly these files. Importing again changes nothing.'
  else sentence = `${copy.length} file${copy.length === 1 ? '' : 's'} will be copied${kept > 0 ? `, ${kept} edited list${kept === 1 ? '' : 's'} kept` : ''}. Your original folder is not changed.`
  return { toCopy: copy.length, same, kept, totalBytes: copy.reduce((s, f) => s + f.sizeBytes, 0), importable, sentence }
}

/** What goes back to the main process when the owner confirms: exactly the rows shown. */
export function confirmationOf(plan: ImportPlan): { name: string; sha256: string }[] {
  return plan.files.map((f) => ({ name: f.name, sha256: f.sha256 }))
}

export function canConfirmImport(plan: ImportPlan | null, ticked: boolean): boolean {
  return plan !== null && ticked && summarizePlan(plan).importable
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
export function describeEdit(r: HostlistEditResult): string[] {
  const out: string[] = []
  if (r.added.length > 0) out.push(`Added: ${r.added.join(', ')}`)
  if (r.removed.length > 0) out.push(`Removed: ${r.removed.join(', ')}`)
  if (r.alreadyThere.length > 0) out.push(`Already in the list: ${r.alreadyThere.join(', ')}`)
  if (r.notFound.length > 0) out.push(`Not in the list: ${r.notFound.join(', ')}`)
  for (const x of r.rejected) out.push(`Skipped "${x.input}": ${x.reason}`)
  if (out.length === 0) out.push('Nothing to change.')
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

export function describeAutostart(status: AutostartStatus | null, helper: HelperState, profileName: string | null): AutostartView {
  const blocked = helper === 'safe-mode' ? 'Safe mode: the logon task is not changed.' : helper === 'not-installed' ? 'Set up the admin helper first (Settings).' : null
  if (status === null) return { tone: 'info', headline: 'Reading the sign-in task...', canToggle: false, blockedReason: blocked }
  if (status.registered === true) {
    return {
      tone: 'ok',
      headline: `On: starts ${profileName ?? status.profileId ?? 'a profile'} when you sign in`,
      canToggle: blocked === null,
      blockedReason: blocked
    }
  }
  if (status.registered === false) return { tone: 'info', headline: 'Off: nothing starts the bypass at sign-in from this app', canToggle: blocked === null, blockedReason: blocked }
  return { tone: 'warn', headline: 'Could not read the sign-in task', canToggle: blocked === null, blockedReason: blocked }
}

// ---- other starters -------------------------------------------------------------

export function copyableCommands(items: readonly LegacyItem[]): string {
  return items
    .map((i) => i.deleteCommand)
    .filter((c): c is string => c !== null)
    .join('\r\n')
}

export function legacyHeadline(items: readonly LegacyItem[]): string {
  const others = items.filter((i) => !i.ownedByApp)
  if (others.length === 0) return 'No other bypass starters found.'
  const tasks = others.filter((i) => i.kind === 'scheduled-task').length
  const running = others.filter((i) => i.kind === 'process').length
  const bits: string[] = []
  if (tasks > 0) bits.push(`${tasks} scheduled task${tasks === 1 ? '' : 's'}`)
  const other = others.length - tasks - running
  if (other > 0) bits.push(`${other} startup entr${other === 1 ? 'y' : 'ies'}`)
  if (running > 0) bits.push(`${running} running winws`)
  return `Found ${bits.join(', ')}.`
}
