/**
 * Storage chat: ask a local AI (or one-click rule-based questions) about what fills the disk.
 *
 * Pure: no files, no clock, no network. The main process (src/main/storage) builds the facts from
 * the Space viewer's scan, runs the read-only queries and talks to the person's own Ollama through
 * the coach's client. This file holds the shapes, the limits, the query-call protocol and the
 * history file's schema.
 *
 * The rules the tests prove:
 *  - Every number in an answer comes from a query result; a number the results do not hold is
 *    marked "could not verify this number".
 *  - The chat can only READ the scan. Its actions are buttons that open the existing Space viewer
 *    folder or the existing Disk cleaner (whose own confirmations do any change).
 */
import { z } from 'zod'
import { FILE_TYPE_IDS, type FileTypeId } from './tools'

// storagechat: begin

export const STORAGE_HISTORY_FILE = 'storage-history.json'
export const STORAGE_HISTORY_VERSION = 1
/** At most this many scans are remembered, oldest dropped first. */
export const MAX_HISTORY = 30

export const STORAGE_AI_LABEL = 'AI-written by a model on this PC. It may be wrong; check the numbers under "Based on".'

// ---- limits -------------------------------------------------------------------------------------

/** Query calls one question may make in total. */
export const MAX_CALLS_PER_QUESTION = 6
/** Query calls the model may ask for in one reply. */
export const MAX_CALLS_PER_TURN = 4
/** Model replies per question (the last must be the answer). */
export const MAX_ROUNDS = 4
/** Rows one query returns at most. */
export const MAX_ROWS = 12
/** One query result, as JSON text, is cut to this many characters. */
export const MAX_RESULT_CHARS = 2400
/** All query results of one question together. */
export const MAX_RESULTS_TOTAL_CHARS = 7000
export const MAX_QUESTION_CHARS = 300
export const MAX_ANSWER_CHARS = 1800
/** Earlier questions and answers kept in memory for context (this session only). */
export const MAX_TURNS_KEPT = 6
export const MAX_TURN_CHARS = 500
export const STORAGE_TIMEOUT_TOTAL_MS = 150_000
export const MAX_GAMES = 60
/** The scan is called old after this long (the app was left open). */
export const STALE_SCAN_MS = 24 * 3600_000

// ---- what the scan is sorted into ----------------------------------------------------------------

export const CATEGORY_IDS = [
  'windows',
  'program-files',
  'program-data',
  'user-profile',
  'system-files',
  'other',
  'games',
  'winsxs',
  'documents',
  'downloads',
  'pictures',
  'videos',
  'music',
  'desktop',
  'appdata-local',
  'appdata-roaming',
  'appdata-locallow',
  'caches',
  'installers-archives',
  'recycle-bin'
] as const
export type CategoryId = (typeof CATEGORY_IDS)[number]

/**
 * 'top' buckets do not overlap and add up (with 'other', the remainder) to the scanned total;
 * 'inside' sits inside one of them; 'overlap' cuts across several (games, caches).
 */
export type CategoryKind = 'top' | 'inside' | 'overlap'

export interface StorageCategory {
  id: CategoryId
  label: string
  kind: CategoryKind
  bytes: number
  files: number | null
  /** The folder was found in the scan (or, for file-type buckets, the data exists). */
  found: boolean
  note: string | null
}

export interface StorageItem {
  name: string
  /** Absolute path as Windows has it; the main process masks it before anything is sent to a model. */
  path: string
  bytes: number
  /** The Space viewer's id for this folder, or null for a file. */
  nodeId: number | null
}

export interface StorageFileItem {
  name: string
  path: string
  bytes: number
  type: FileTypeId
}

export interface CleanerCandidate {
  id: string
  label: string
  bytes: number
  files: number
  access: 'user' | 'needs-admin'
  /** The cleaner's own words for why it is safe to clear (its note), or null. */
  note: string | null
}

export interface StorageChange {
  id: string
  label: string
  before: number
  after: number
  delta: number
}

export interface StorageChanges {
  previousAt: number
  /** Total scanned bytes and free space moved by these amounts. */
  totalDelta: number
  freeDelta: number | null
  items: StorageChange[]
}

export interface StorageFacts {
  rootPath: string
  scannedAt: number
  totalBytes: number
  scannedFiles: number
  scannedDirs: number
  unreadableDirs: number
  skippedLinks: number
  drive: { path: string; totalBytes: number; freeBytes: number } | null
  categories: StorageCategory[]
  games: StorageItem[]
  topFolders: StorageItem[]
  appData: { local: StorageItem[]; roaming: StorageItem[]; localLow: StorageItem[] }
  caches: StorageItem[]
  systemFiles: { name: string; bytes: number }[]
  types: Record<FileTypeId, number>
  largestFiles: StorageFileItem[]
  installerFiles: StorageFileItem[]
  cleaner: { scanned: boolean; candidates: CleanerCandidate[]; recycleBin: { bytes: number; items: number } | null }
  changes: StorageChanges | null
}

// ---- history file ---------------------------------------------------------------------------------

const bytesN = z.number().int().nonnegative().max(2 ** 53)
const amounts = (keys: readonly string[]): z.ZodType<Record<string, number>> =>
  z.record(z.string().max(40), bytesN).refine((r) => Object.keys(r).every((k) => keys.includes(k)), 'an unknown key')

export const historyRecordSchema = z
  .object({
    at: z.number().int().nonnegative(),
    /** "C:\" for a whole drive, otherwise "h:" and a short hash (a folder's path may hold a name). */
    rootKey: z.string().min(2).max(40),
    rootLabel: z.string().min(1).max(60),
    totalBytes: bytesN,
    scannedFiles: bytesN,
    driveTotalBytes: bytesN.nullable(),
    driveFreeBytes: bytesN.nullable(),
    categories: amounts(CATEGORY_IDS),
    types: amounts(FILE_TYPE_IDS)
  })
  .strict()
export type HistoryRecord = z.infer<typeof historyRecordSchema>

export const storageHistorySchema = z
  .object({
    version: z.literal(STORAGE_HISTORY_VERSION),
    scans: z.array(historyRecordSchema).max(MAX_HISTORY)
  })
  .strict()
export type StorageHistoryFile = z.infer<typeof storageHistorySchema>
export function createDefaultStorageHistory(): StorageHistoryFile {
  return { version: STORAGE_HISTORY_VERSION, scans: [] }
}

// ---- the query protocol ---------------------------------------------------------------------------

export const QUERY_TOOL_NAMES = ['largestFolders', 'categoryTotals', 'fileTypeTotals', 'folderSize', 'gameSizes', 'changesSince', 'cleanerCandidates'] as const
export type QueryToolName = (typeof QUERY_TOOL_NAMES)[number]

const pathArg = z.string().min(1).max(400)

export const queryCallSchema = z.discriminatedUnion('tool', [
  z.object({ tool: z.literal('largestFolders'), path: pathArg, n: z.number().int().min(1).max(MAX_ROWS) }).strict(),
  z.object({ tool: z.literal('categoryTotals') }).strict(),
  z.object({ tool: z.literal('fileTypeTotals'), path: pathArg.optional() }).strict(),
  z.object({ tool: z.literal('folderSize'), path: pathArg }).strict(),
  z.object({ tool: z.literal('gameSizes') }).strict(),
  z.object({ tool: z.literal('changesSince') }).strict(),
  z.object({ tool: z.literal('cleanerCandidates') }).strict()
])
export type QueryCall = z.infer<typeof queryCallSchema>

/** A model reply is exactly one of these two shapes. */
export const modelTurnSchema = z.union([
  z.object({ calls: z.array(queryCallSchema).min(1).max(MAX_CALLS_PER_TURN) }).strict(),
  z.object({ answer: z.string().min(1).max(4000) }).strict()
])
export type ModelTurn = z.infer<typeof modelTurnSchema>

export interface QueryResult {
  call: QueryCall
  /** The call as one line, e.g. largestFolders(%USERPROFILE%\AppData, 5). Masked. */
  label: string
  ok: boolean
  /** What the model was given (compact JSON, capped). Masked. */
  json: string
  /** The same facts as short lines for the "Based on" list. Masked. */
  lines: string[]
  /** Folders mentioned: the answer may offer a button for each (never invented by the model). */
  folders: { name: string; nodeId: number }[]
  /** True when this result concerned the Disk cleaner's categories. */
  cleaner: boolean
}

// ---- answers --------------------------------------------------------------------------------------

export type StorageAction = { kind: 'folder'; label: string; nodeId: number } | { kind: 'cleaner'; label: string }

export interface BasedOn {
  call: string
  lines: string[]
}

export interface StorageAnswer {
  kind: 'answer'
  question: string
  text: string
  /** True when a model wrote the text. Rule-based answers are the app's own sentences. */
  ai: boolean
  model: string | null
  label: string
  basedOn: BasedOn[]
  /** Numbers in the text that no query result holds; each also carries "could not verify this number" in the text. */
  unverified: string[]
  actions: StorageAction[]
  /** Extra plain sentences (limits, refusals). */
  notes: string[]
  ms: number
}
export type StorageAskResult = StorageAnswer | { kind: 'cancelled' }

export const RULE_QUESTIONS = [
  { id: 'biggest', label: 'What is taking the most space?' },
  { id: 'games', label: 'How many GB are my games?' },
  { id: 'biggest-game', label: 'Which game is biggest?' },
  { id: 'appdata', label: 'What is in AppData?' },
  { id: 'why-full', label: 'Why is this drive nearly full?' },
  { id: 'safe-delete', label: 'What can I safely delete?' },
  { id: 'changed', label: 'What changed since the last scan?' }
] as const
export type RuleQuestionId = (typeof RULE_QUESTIONS)[number]['id']
export const ruleQuestionIdSchema = z.enum(RULE_QUESTIONS.map((q) => q.id) as [RuleQuestionId, ...RuleQuestionId[]])
export const storageQuestionSchema = z.string().trim().min(2).max(MAX_QUESTION_CHARS)

export type StorageScanState = 'none' | 'fresh' | 'old'

export interface StorageStatus {
  scan: { state: StorageScanState; at: number | null; root: string | null; ageMs: number | null }
  /** The last scan recorded in storage-history.json, shown when there is no scan in this session. */
  lastRecorded: { at: number; rootLabel: string; totalBytes: number; driveFreeBytes: number | null } | null
  historyCount: number
  historyError: string | null
  facts: StorageFacts | null
  questions: readonly { id: RuleQuestionId; label: string }[]
  busy: boolean
  limits: string[]
}

export interface StoragePreview {
  /** The exact instructions sent with every question. */
  instructions: string
  /** A real sample of the first thing a model is shown: the category totals (masked). */
  sample: string
  chars: number
}

export const STORAGE_LIMITS = [
  'Sizes are file sizes, not the space Windows has reserved for them (compression, sparse files, hard links and cluster rounding are not counted).',
  'A folder Windows will not open for this account is counted but not sized, so the real total can be higher.',
  'This is a normal folder walk, not an administrator scan of the file table, so it is slower than WizTree and sees only what this account can see.',
  'The chat can only read the scan. It never deletes or moves anything; changes go through the Disk cleaner and the Space viewer confirmations.'
] as const

/** 1536 -> "1.5 KB" (binary units, the same words the Tools page uses). */
export function formatBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const
  let v = Math.max(0, n)
  let u = 0
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024
    u++
  }
  return `${u === 0 ? v.toFixed(0) : v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[u]}`
}

// storagechat: end
