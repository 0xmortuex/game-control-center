/**
 * Startup manager. Lists what Windows starts at sign-in and turns entries on or off the same way
 * Task Manager does: by writing the StartupApproved bytes. It NEVER deletes an entry, a registry
 * value of the entry itself, a shortcut or a file.
 *
 * StartupApproved values are 12 bytes. The first byte's lowest bit says disabled (0x03, 0x01...)
 * or enabled (0x02, 0x06); a disabled value carries the FILETIME of the moment it was disabled in
 * bytes 4..11. A missing value means enabled.
 *
 * Every write goes through the injected `StartupRegistry`, so tests use a fake. Only the current
 * user's keys (HKCU) are written; entries of all users are listed read-only.
 */
import { MAX_STARTUP_CHANGES, STARTUP_FILE_VERSION, startupFileSchema, type StartupChange, type StartupEntry, type StartupFile, type StartupList, type StartupSource } from '../../shared/extras'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import { impactFor } from './startup-table'
import type { ChangeRecorder } from '../restore/types' // restore

// ---- the bytes --------------------------------------------------------------------------

const FILETIME_EPOCH_OFFSET_MS = 11644473600000n

/** Enabled = first byte even. Anything shorter than 4 bytes is not a value Windows wrote. */
export function decodeApproved(bytes: Uint8Array | null): boolean {
  if (bytes === null) return true
  if (bytes.length < 4) throw new Error(`a StartupApproved value must be at least 4 bytes, this one has ${bytes.length}`)
  return ((bytes[0] as number) & 1) === 0
}

export function encodeEnabled(): Uint8Array {
  const b = new Uint8Array(12)
  b[0] = 0x02
  return b
}

export function encodeDisabled(now: Date): Uint8Array {
  const b = new Uint8Array(12)
  b[0] = 0x03
  const ft = (BigInt(now.getTime()) + FILETIME_EPOCH_OFFSET_MS) * 10000n
  new DataView(b.buffer).setBigUint64(4, ft, true)
  return b
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (v) => v.toString(16).padStart(2, '0')).join('')
}

export function fromHex(hex: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) throw new Error('not hex bytes')
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

// ---- parsing a command line ---------------------------------------------------------------

/** The program a Run command starts: a quoted path, or up to the first ".exe" (paths may hold spaces). */
export function programOfCommand(command: string): string | null {
  const t = command.trim()
  if (t === '') return null
  if (t.startsWith('"')) {
    const end = t.indexOf('"', 1)
    return end > 1 ? t.slice(1, end) : null
  }
  const m = /^(.+?\.(?:exe|bat|cmd|com|lnk))(?:\s|$)/i.exec(t)
  if (m) return m[1] as string
  const first = t.split(/\s+/)[0]
  return first ?? null
}

function baseName(p: string): string {
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'))
  return p.slice(i + 1)
}

// ---- what the registry layer has to give ----------------------------------------------------

export interface RegistryRunValue {
  name: string
  command: string
}

export interface FolderFile {
  /** File name with extension (also the name used in StartupApproved\StartupFolder). */
  name: string
  /** The shortcut target, or the file itself for a program placed there; null when it cannot be read. */
  target: string | null
}

export interface StartupScan {
  run: Record<'hkcu-run' | 'hklm-run' | 'hklm-run32', RegistryRunValue[]>
  folders: Record<'user-folder' | 'common-folder', FolderFile[]>
  /** StartupApproved bytes by `${source}` area then value name. HKCU areas first, HKLM read-only. */
  approved: Record<StartupSource, Record<string, Uint8Array>>
  /** Sources that could not be read, with the reason; the others are still returned. */
  problems: string[]
}

export type ApprovedArea = 'hkcu-run' | 'user-folder'

/** Everything the manager does to the PC. The real one is in startup-real.ts. */
export interface StartupRegistry {
  scan(): Promise<StartupScan>
  /** Publisher (the version info's company name) per program path; a path with none is null. */
  publishers(paths: readonly string[]): Promise<Record<string, string | null>>
  /** Write one StartupApproved value under HKCU. The only write this manager has. */
  writeApproved(area: ApprovedArea, name: string, bytes: Uint8Array): Promise<void>
}

// ---- the file of changes -----------------------------------------------------------------------

export const STARTUP_SPEC: VersionedFileSpec<StartupFile> = {
  label: 'startup.json',
  version: STARTUP_FILE_VERSION,
  schema: startupFileSchema,
  migrations: {},
  createDefault: () => ({ version: STARTUP_FILE_VERSION, changes: [] })
}

export interface StartupDeps {
  filePath: string
  safeMode: boolean
  registry: StartupRegistry
  now: () => Date
  newId: () => string
  /** The names this app's own entry may have, and its program path, to mark it in the list. */
  self: { names: readonly string[]; exePath: string }
  log: (line: string) => void
  /** The change journal (restore points). */
  recorder?: ChangeRecorder // restore
}

const AREA_OF: Partial<Record<StartupSource, ApprovedArea>> = { 'hkcu-run': 'hkcu-run', 'user-folder': 'user-folder' }

const HKLM_REASON = 'This entry is for all users, so changing it needs administrator rights. Use Task Manager (Startup apps) to change it.'

export class StartupService {
  private readonly store: VersionedStore<StartupFile>

  constructor(private readonly d: StartupDeps) {
    this.store = VersionedStore.open(d.filePath, STARTUP_SPEC)
  }

  private isSelf(name: string, path: string | null): boolean {
    const lower = name.toLowerCase()
    if (this.d.self.names.some((n) => n.toLowerCase() === lower)) return true
    return path !== null && path.toLowerCase() === this.d.self.exePath.toLowerCase()
  }

  async list(): Promise<StartupList> {
    const scan = await this.d.registry.scan()
    type Raw = { source: StartupSource; name: string; command: string; path: string | null }
    const raws: Raw[] = []
    for (const source of ['hkcu-run', 'hklm-run', 'hklm-run32'] as const) {
      for (const v of scan.run[source]) raws.push({ source, name: v.name, command: v.command, path: programOfCommand(v.command) })
    }
    for (const source of ['user-folder', 'common-folder'] as const) {
      for (const f of scan.folders[source]) raws.push({ source, name: f.name, command: f.name, path: f.target })
    }
    const paths = [...new Set(raws.map((r) => r.path).filter((p): p is string => p !== null))]
    let publishers: Record<string, string | null> = {}
    const problems = [...scan.problems]
    if (paths.length > 0) {
      try {
        publishers = await this.d.registry.publishers(paths)
      } catch (err) {
        problems.push(`Publisher names could not be read: ${(err as Error).message}`)
      }
    }
    const entries: StartupEntry[] = raws.map((r) => {
      const bytes = scan.approved[r.source][r.name] ?? null
      let enabled = true
      try {
        enabled = decodeApproved(bytes)
      } catch (err) {
        problems.push(`${r.name}: ${(err as Error).message}`)
      }
      const area = AREA_OF[r.source]
      const impact = impactFor(r.path ? baseName(r.path) : null, r.name)
      return {
        id: `${r.source}:${r.name}`,
        source: r.source,
        name: r.name,
        command: r.command,
        path: r.path,
        publisher: r.path ? (publishers[r.path] ?? null) : null,
        enabled,
        canChange: area !== undefined && !this.store.loadError,
        readOnlyReason: area === undefined ? HKLM_REASON : this.store.loadError ? this.store.loadError : null,
        impact: impact.impact,
        impactNote: impact.note,
        isSelf: this.isSelf(r.name, r.path)
      }
    })
    entries.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name))
    return { entries, changes: [...this.store.get().changes].reverse(), problems, safeMode: this.d.safeMode }
  }

  private async find(entryId: string): Promise<{ entry: StartupEntry; previous: Uint8Array | null }> {
    const scan = await this.d.registry.scan()
    // Looked up again in the live list: the page only ever names an entry, never a registry path or a name to write.
    const list = await this.list()
    const entry = list.entries.find((e) => e.id === entryId)
    if (!entry) throw new Error('That start-up entry is not there any more. The list was refreshed; look again.')
    return { entry, previous: scan.approved[entry.source][entry.name] ?? null }
  }

  /** Turn one entry on or off. Records the previous bytes first so it can be undone. */
  async setEnabled(entryId: string, enabled: boolean): Promise<StartupList> {
    const { entry, previous } = await this.find(entryId)
    const area = AREA_OF[entry.source]
    if (area === undefined) throw new Error(entry.readOnlyReason ?? HKLM_REASON)
    if (entry.enabled === enabled) return this.list()
    const next = enabled ? encodeEnabled() : encodeDisabled(this.d.now())
    const change: StartupChange = {
      id: this.d.newId(),
      at: this.d.now().toISOString(),
      entryId: entry.id,
      name: entry.name,
      source: entry.source,
      previousHex: previous === null ? null : toHex(previous),
      nextHex: toHex(next),
      undone: false
    }
    // The record is written before the registry is, so a crash between the two never loses the undo.
    this.store.update((f) => ({ ...f, changes: [...f.changes, change].slice(-MAX_STARTUP_CHANGES) }))
    let jid = '' // restore
    try {
      // restore: begin (the journal line is written before the registry is)
      jid =
        this.d.recorder?.begin({
          source: 'startup',
          what: `Turned ${enabled ? 'on' : 'off'} "${entry.name}" at start-up`,
          target: `startup ${entry.id}`,
          before: entry.enabled ? 'on' : 'off',
          after: enabled ? 'on' : 'off',
          reversible: 'yes',
          persistent: true,
          ref: { changeId: change.id }
        }) ?? ''
      // restore: end
      await this.d.registry.writeApproved(area, entry.name, next)
    } catch (err) {
      if (jid) this.d.recorder?.failed(jid, (err as Error).message) // restore
      this.store.update((f) => ({ ...f, changes: f.changes.filter((c) => c.id !== change.id) }))
      throw err
    }
    if (jid) this.d.recorder?.applied(jid) // restore
    this.d.log(`startup: ${enabled ? 'enabled' : 'disabled'} "${entry.name}" (${entry.source})`)
    return this.list()
  }

  // restore: begin
  /** Is this recorded change still on the list and not undone? */
  hasChange(changeId: string): boolean {
    const c = this.store.get().changes.find((x) => x.id === changeId)
    return c !== undefined && !c.undone
  }

  /** "on" / "off" for one entry now (the journal's wording), or null when the entry is gone. */
  async stateOf(entryId: string): Promise<string | null> {
    const e = (await this.list()).entries.find((x) => x.id === entryId)
    return e ? (e.enabled ? 'on' : 'off') : null
  }
  // restore: end

  /** Put the bytes back that were there before a change. A value that did not exist is put back as "enabled". */
  async undo(changeId: string): Promise<StartupList> {
    const change = this.store.get().changes.find((c) => c.id === changeId)
    if (!change) throw new Error('That change is not in the list any more.')
    if (change.undone) throw new Error('That change was already undone.')
    const area = AREA_OF[change.source]
    if (area === undefined) throw new Error(HKLM_REASON)
    const bytes = change.previousHex === null ? encodeEnabled() : fromHex(change.previousHex)
    try {
      await this.d.registry.writeApproved(area, change.name, bytes)
    } catch (err) {
      this.d.recorder?.reverted('startup', `startup ${change.entryId}`, { ok: false, error: (err as Error).message }) // restore
      throw err
    }
    this.d.recorder?.reverted('startup', `startup ${change.entryId}`, { ok: true }) // restore
    this.store.update((f) => ({ ...f, changes: f.changes.map((c) => (c.id === changeId ? { ...c, undone: true } : c)) }))
    this.d.log(`startup: undid the change to "${change.name}"`)
    return this.list()
  }
}
