/**
 * Shapes and constants for the self-contained Zapret feature (the app's own
 * copy of winws, its hostlist editor, the logon autostart and the read-only
 * "other bypass starters" panel). Types only plus a few constants, so the
 * renderer can import it without pulling in zod or Node.
 */
import { APP_NAME } from './app'

/** Scheduled task the admin helper registers to start the bypass at logon (fixed name). */
export const BYPASS_TASK_NAME = `${APP_NAME} Bypass`

/** Helper command-line flag: start this stored bypass profile at once and stay alive as its owner. */
export const START_BYPASS_FLAG = '--start-bypass'

/** Where the app's own copy lives, relative to the data folder. */
export const ZAPRET_DIR_NAME = 'zapret'

/** The file the editable history and import record live in (next to data.json). */
export const BYPASS_EXTRA_FILE = 'bypass-extra.json'

/** Most edits kept for undo. */
export const HOSTLIST_HISTORY_LIMIT = 10

/** The program and the pieces winws cannot start without. Import refuses when any of these is missing. */
export const REQUIRED_BUNDLE_FILES = ['winws.exe', 'WinDivert.dll', 'WinDivert64.sys', 'cygwin1.dll'] as const

/** Hosts the owner's Roblox preset needs a hostlist to cover (shown as present/missing; never added on its own). */
export const ROBLOX_REQUIRED_HOSTS = ['roblox.com', 'rbxcdn.com'] as const

export type BundleFileRole = 'program' | 'library' | 'driver' | 'hostlist'

export interface BundleFileRecord {
  name: string
  role: BundleFileRole
  sizeBytes: number
  sha256: string
  /** File version from the file's own metadata, when it has any. */
  version: string | null
}

export interface BundleRecord {
  importedAt: string
  /** The folder the files were copied from (never modified). */
  sourceDir: string
  /** The app's own Zapret folder. */
  destDir: string
  files: BundleFileRecord[]
  versions: {
    /** From the source folder name, e.g. "zapret-v72.10" -> "72.10". null when the name says nothing. */
    zapretFromFolderName: string | null
    winws: string | null
    windivert: string | null
  }
}

export type PlanFileState = 'new' | 'same' | 'different' | 'kept-edited'

export interface ImportFilePlan {
  name: string
  role: BundleFileRole
  sizeBytes: number
  sha256: string
  version: string | null
  /** Why this file is part of the import (plain words). */
  why: string
  /** What happens to it compared with the app's current copy. */
  state: PlanFileState
}

export interface ImportPlan {
  sourceDir: string
  destDir: string
  at: string
  files: ImportFilePlan[]
  /** Things looked at and left out, with the reason. */
  skipped: { name: string; reason: string }[]
  /** Reasons the import cannot go ahead (missing required file ...). Empty = can import. */
  problems: string[]
  versions: BundleRecord['versions']
  /** True when everything is already identical to the app's copy (importing again changes nothing). */
  upToDate: boolean
}

/** What the owner confirmed on screen: file name and the SHA-256 shown. */
export interface ConfirmedFile {
  name: string
  sha256: string
}

export interface ImportResult {
  changed: boolean
  record: BundleRecord
  /** Lists left alone because they differ from the source (the owner's edits). */
  keptLists: string[]
  /** What to do next, in plain words. */
  next: string
}

export interface VerifyItem {
  name: string
  role: BundleFileRole
  state: 'ok' | 'missing' | 'changed'
  expectedSha256: string
  actualSha256: string | null
}

export interface VerifyReport {
  at: string
  ok: boolean
  items: VerifyItem[]
}

export interface BundleStatus {
  /** The app's own Zapret folder (whether or not it has been imported yet). */
  destDir: string
  record: BundleRecord | null
  /** Settings > Zapret folder currently points at the app's copy. */
  settingsPointsHere: boolean
  /** Folder the settings point at now. */
  settingsZapretDir: string
  defaultSourceDir: string
  /** SHA-256 of the app's winws.exe when imported: what the helper should be pinned to. */
  winwsSha256: string | null
  notice: string
}

// ---- hostlists --------------------------------------------------------------

export type HostlistLineKind = 'host' | 'comment' | 'blank' | 'other'

export interface HostlistLine {
  kind: HostlistLineKind
  text: string
  /** Lower-cased host for kind "host". */
  host?: string
}

export interface HostlistListInfo {
  /** File name inside the app's lists folder, e.g. "list.txt". */
  file: string
  hosts: number
  sizeBytes: number
}

export interface HostlistProfileLists {
  profileId: string
  profileName: string
  /** Files in the app's lists folder this profile's arguments point at. */
  files: string[]
  /** Hostlist arguments that point somewhere else (not editable here). */
  outside: string[]
}

export interface HostlistOverview {
  available: boolean
  /** Why the editor cannot be used (not imported yet ...). */
  reason: string | null
  dir: string
  lists: HostlistListInfo[]
  profiles: HostlistProfileLists[]
  /** Profiles currently use another folder than the app's copy, so edits here would not apply. */
  warning: string | null
  historyCount: number
  lastEdit: { label: string; at: string; list: string } | null
}

export interface HostlistView {
  file: string
  lines: HostlistLine[]
  hosts: string[]
  sizeBytes: number
  /** One entry per host the Roblox preset needs: present (directly or through a parent domain) or not. */
  robloxCoverage: { host: string; present: boolean; by: string | null }[]
}

export type HostlistOp = { kind: 'add'; inputs: string[] } | { kind: 'remove'; hosts: string[] }

export interface HostlistEditResult {
  file: string
  added: string[]
  alreadyThere: string[]
  rejected: { input: string; reason: string }[]
  removed: string[]
  notFound: string[]
  /** True when the file was written. */
  changed: boolean
  view: HostlistView
  historyCount: number
}

export interface HostlistUndoResult {
  file: string
  label: string
  view: HostlistView
  historyCount: number
}

// ---- autostart --------------------------------------------------------------

export interface AutostartStatus {
  /** Windows has a task with the fixed name. null = could not be read (see detail). */
  registered: boolean | null
  /** Profile the task starts (read from the task when possible, else what the app recorded). */
  profileId: string | null
  profileSource: 'task' | 'app-record' | 'none'
  detail: string | null
}

// ---- other bypass starters (read-only) ---------------------------------------

export type LegacyKind = 'scheduled-task' | 'startup-item' | 'run-key' | 'process'

export interface LegacyItem {
  kind: LegacyKind
  /** Task name, file name, registry value name or process name. */
  name: string
  /** What it runs (command line, file path, key path). */
  detail: string
  /** Plain-words explanation of why it was listed. */
  reason: string
  /** Only for scheduled tasks: the exact command for the owner to run by hand. The app never runs it. */
  deleteCommand: string | null
  /** Short advice for this item. */
  advice: string
  /** This is the app's own entry; listed for completeness, nothing to remove. */
  ownedByApp: boolean
}

export interface LegacyReport {
  at: string
  items: LegacyItem[]
  /** Parts of the scan that could not run (reported, never hidden). */
  problems: string[]
  /** Several starters would start the same bypass twice. */
  duplicateWarning: string | null
  /** All delete commands joined by newlines, ready for the clipboard. */
  deleteCommands: string
}

export interface ZapretOverview {
  bundle: BundleStatus
  autostart: AutostartStatus
  /** PIDs of GoodbyeDPI processes: another WinDivert user that clashes with winws. */
  goodbyeDpiPids: number[]
}
