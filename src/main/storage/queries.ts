/**
 * The closed set of read-only queries the storage chat may run, and the strict protocol a model
 * must use to ask for them. Nothing here reads a file, lists a folder on disk or changes anything:
 * every query answers from the StorageFacts and the scan tree that are already in memory.
 *
 * This file imports nothing that can write, delete or move (a test checks the imports).
 */
import {
  MAX_ROWS,
  MAX_RESULT_CHARS,
  modelTurnSchema,
  queryCallSchema,
  formatBytes,
  type ModelTurn,
  type QueryCall,
  type QueryResult,
  type StorageFacts,
  type StorageItem
} from '../../shared/storage-chat'
import { FILE_TYPE_IDS } from '../../shared/tools'
import { fmt, t } from '../i18n'
import { PathRefusedError, foldAscii, strictNormalize } from '../tools/allowlist'
import type { FactsEnv, FactsTree } from './facts'

export class QueryError extends Error {
  override name = 'QueryError'
}

export interface QueryContext {
  facts: StorageFacts
  tree: FactsTree
  env: FactsEnv
  /** Masks a text for a model: the user's folder name, the user name, the computer name. */
  mask: (text: string) => string
}

// ---- the model's reply -----------------------------------------------------------------------------

/** The first {...} object in a reply (models wrap JSON in prose or code fences). Null when there is none. */
export function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inStr = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (ch === '\\') i++
      else if (ch === '"') inStr = false
    } else if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

export type ParsedTurn = { ok: true; turn: ModelTurn } | { ok: false; reason: string }

/** Strict: one JSON object that is exactly {"calls":[...]} or {"answer":"..."}; anything else is refused. */
export function parseModelTurn(text: string): ParsedTurn {
  const json = extractJsonObject(text)
  if (json === null) return { ok: false, reason: 'the reply has no JSON object' }
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch (e) {
    return { ok: false, reason: `the JSON is not valid (${(e as Error).message})` }
  }
  const r = modelTurnSchema.safeParse(raw)
  if (!r.success) {
    const issue = r.error.issues[0]
    return { ok: false, reason: issue ? `${issue.path.join('.') || 'reply'}: ${issue.message}` : 'the reply does not match either allowed shape' }
  }
  return { ok: true, turn: r.data }
}

// ---- paths -----------------------------------------------------------------------------------------

const TOKENS: { re: RegExp; get: (e: FactsEnv, root: string) => string | null }[] = [
  { re: /^%USERPROFILE%/i, get: (e) => e.userProfile },
  { re: /^%LOCALAPPDATA%/i, get: (e) => e.localAppData },
  { re: /^%APPDATA%/i, get: (e) => e.appData },
  { re: /^%PROGRAMDATA%/i, get: (e) => e.programData },
  { re: /^%(?:SYSTEMROOT|WINDIR)%/i, get: (e) => e.systemRoot },
  { re: /^%PROGRAMFILES%/i, get: (e) => e.programFiles },
  { re: /^%PROGRAMFILES\(X86\)%/i, get: (e) => e.programFilesX86 }
]

/**
 * A path the model asked about, resolved to a folder id in the scan. Raises QueryError for anything
 * that is not a plain absolute path inside the scanned folder: ".." segments, UNC and device paths,
 * other drives, alternate data streams.
 */
export function resolveFolder(raw: string, ctx: QueryContext): { id: number; path: string } {
  let p = raw.trim()
  for (const tok of TOKENS) {
    if (!tok.re.test(p)) continue
    const base = tok.get(ctx.env, ctx.tree.rootPath)
    const name = raw.split('%')[1]
    if (!base) throw new QueryError(name === undefined ? t('space.q.unknownVarAny') : t('space.q.unknownVar', { name }))
    p = base + p.replace(tok.re, '')
    break
  }
  let norm: string
  try {
    norm = strictNormalize(p)
  } catch (err) {
    if (err instanceof PathRefusedError) throw new QueryError(t('space.q.notAllowed', { detail: err.message }))
    throw err
  }
  const root = foldAscii(strictNormalize(ctx.tree.rootPath))
  const prefix = root.endsWith('\\') ? root : root + '\\'
  const folded = foldAscii(norm)
  if (folded !== root && !folded.startsWith(prefix)) throw new QueryError(t('space.q.outside'))
  const id = ctx.tree.findByPath(norm)
  if (id === null) throw new QueryError(t('space.q.notInScan'))
  return { id, path: norm }
}

// ---- execution -------------------------------------------------------------------------------------

/** Sizes in what the model reads: always English number format (grounding.ts parses them). */
const size = (n: number): string => formatBytes(n)

/** Sizes in what the person reads (the "Based on" lines and the rule answers): the app's language. */
export function shownBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const
  let v = Math.max(0, n)
  let u = 0
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024
    u++
  }
  const digits = u === 0 || v >= 100 ? 0 : 1
  return `${fmt().number(v, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false })} ${units[u]}`
}
const shown = shownBytes
const signed = (d: number): string => `${d < 0 ? '-' : '+'}${shown(Math.abs(d))}`

function row(it: StorageItem, ctx: QueryContext): { name: string; path: string; bytes: number; size: string } {
  return { name: ctx.mask(it.name), path: ctx.mask(it.path), bytes: it.bytes, size: size(it.bytes) }
}

/** Shrinks `rows` (from the end) until the whole JSON fits MAX_RESULT_CHARS. */
function fit(build: (rows: unknown[]) => unknown, rows: unknown[]): { json: string; kept: number } {
  let n = rows.length
  for (;;) {
    const json = JSON.stringify(build(rows.slice(0, n)))
    if (json.length <= MAX_RESULT_CHARS || n === 0) return { json: json.length <= MAX_RESULT_CHARS ? json : json.slice(0, MAX_RESULT_CHARS), kept: n }
    n--
  }
}

function describe(call: QueryCall, ctx: QueryContext): string {
  switch (call.tool) {
    case 'largestFolders':
      return `largestFolders(${ctx.mask(call.path)}, ${call.n})`
    case 'folderSize':
      return `folderSize(${ctx.mask(call.path)})`
    case 'fileTypeTotals':
      return call.path ? `fileTypeTotals(${ctx.mask(call.path)})` : 'fileTypeTotals()'
    default:
      return `${call.tool}()`
  }
}

function failure(call: QueryCall, ctx: QueryContext, message: string): QueryResult {
  return { call, label: describe(call, ctx), ok: false, json: JSON.stringify({ error: message }), lines: [message], folders: [], cleaner: false }
}

/** Runs one validated call. Never raises for a bad path: the model is told, and the call still counts. */
export function runQuery(rawCall: QueryCall, ctx: QueryContext): QueryResult {
  const call = queryCallSchema.parse(rawCall)
  const f = ctx.facts
  const label = describe(call, ctx)
  const ok = (json: string, lines: string[], folders: QueryResult['folders'] = [], cleaner = false): QueryResult => ({ call, label, ok: true, json, lines, folders, cleaner })
  try {
    switch (call.tool) {
      case 'categoryTotals': {
        const cats = f.categories.filter((c) => c.found || c.bytes > 0)
        const { json } = fit(
          (rows) => ({
            scannedBytes: f.totalBytes,
            scanned: size(f.totalBytes),
            drive: f.drive ? { totalBytes: f.drive.totalBytes, freeBytes: f.drive.freeBytes, total: size(f.drive.totalBytes), free: size(f.drive.freeBytes) } : null,
            unreadableFolders: f.unreadableDirs,
            categories: rows
          }),
          cats.map((c) => ({ id: c.id, label: c.label, kind: c.kind, bytes: c.bytes, size: size(c.bytes), note: c.note }))
        )
        const lines = [f.drive ? t('space.q.scannedDrive', { size: shown(f.totalBytes), total: shown(f.drive.totalBytes), free: shown(f.drive.freeBytes) }) : t('space.q.scanned', { size: shown(f.totalBytes) }), ...cats.map((c) => `${c.label}: ${shown(c.bytes)}`)]
        return ok(json, lines)
      }
      case 'fileTypeTotals': {
        let typeBytes = f.types
        let where = 'the whole scan' // for the model (English, like the rest of its protocol)
        let shownWhere: string | null = null
        if (call.path) {
          const r = resolveFolder(call.path, ctx)
          typeBytes = ctx.tree.view(r.id).typeBytes
          where = ctx.mask(r.path)
          shownWhere = where
        }
        const rows = FILE_TYPE_IDS.filter((ft) => typeBytes[ft] > 0)
          .sort((a, b) => typeBytes[b] - typeBytes[a])
          .map((ft) => ({ type: t(`tools.fileType.${ft}`), bytes: typeBytes[ft], size: size(typeBytes[ft]), shown: shown(typeBytes[ft]) }))
        const { json } = fit((r) => ({ where, types: r }), rows.map(({ shown: _shown, ...r }) => r))
        return ok(json, [shownWhere === null ? t('space.q.typesWhole') : t('space.q.typesIn', { where: shownWhere }), ...rows.map((r) => `${r.type}: ${r.shown}`)])
      }
      case 'folderSize': {
        const r = resolveFolder(call.path, ctx)
        const n = ctx.tree.view(r.id).node
        const pct = f.totalBytes > 0 ? Math.round((n.size / f.totalBytes) * 1000) / 10 : 0
        const json = JSON.stringify({ path: ctx.mask(r.path), bytes: n.size, size: size(n.size), files: n.files, percentOfScan: pct })
        return ok(json, [t('space.q.folderSize', { name: ctx.mask(n.name), size: shown(n.size), files: fmt().number(n.files), pct: fmt().number(pct) })], r.id > 0 ? [{ name: ctx.mask(n.name), nodeId: r.id }] : [])
      }
      case 'largestFolders': {
        const r = resolveFolder(call.path, ctx)
        const v = ctx.tree.view(r.id)
        const kids = v.children.filter((c) => c.kind === 'dir' || c.kind === 'unreadable').slice(0, Math.min(call.n, MAX_ROWS))
        const rows = kids.map((c) => ({
          name: ctx.mask(c.name),
          path: ctx.mask(c.path),
          bytes: c.size,
          size: size(c.size),
          percentOfFolder: Math.round(c.percent * 10) / 10,
          readable: c.kind === 'dir'
        }))
        const { json, kept } = fit((x) => ({ folder: ctx.mask(r.path), folderBytes: v.node.size, folderSize: size(v.node.size), folders: x }), rows)
        return ok(
          json,
          [t('space.q.inside', { name: ctx.mask(v.node.name), size: shown(v.node.size) }), ...rows.slice(0, kept).map((x) => `${x.name}: ${shown(x.bytes)}`)],
          kids.slice(0, kept).map((c) => ({ name: ctx.mask(c.name), nodeId: c.id }))
        )
      }
      case 'gameSizes': {
        const games = f.games.slice(0, MAX_ROWS)
        const total = f.games.reduce((s, g) => s + g.bytes, 0)
        const { json, kept } = fit(
          (rows) => ({ gameCount: f.games.length, totalBytes: total, total: size(total), games: rows }),
          games.map((g) => row(g, ctx))
        )
        const lines = f.games.length === 0 ? [t('space.r.noGameShort')] : [t('space.q.games', { n: fmt().number(f.games.length), size: shown(total) }), ...games.slice(0, kept).map((g) => `${ctx.mask(g.name)}: ${shown(g.bytes)}`)]
        return ok(
          json,
          lines,
          games.slice(0, kept).filter((g) => g.nodeId !== null).map((g) => ({ name: ctx.mask(g.name), nodeId: g.nodeId as number }))
        )
      }
      case 'changesSince': {
        const c = f.changes
        if (!c) {
          const json = JSON.stringify({ available: false, reason: 'There is no earlier scan of this same folder or drive recorded yet.' })
          return ok(json, [t('space.q.noEarlier')])
        }
        const { json } = fit(
          (rows) => ({
            available: true,
            previousScanAt: new Date(c.previousAt).toISOString(),
            totalDeltaBytes: c.totalDelta,
            totalDelta: `${c.totalDelta < 0 ? '-' : '+'}${size(Math.abs(c.totalDelta))}`,
            freeDeltaBytes: c.freeDelta,
            changes: rows
          }),
          c.items.map((i) => ({ what: i.label, before: i.before, after: i.after, delta: i.delta, change: `${i.delta < 0 ? '-' : '+'}${size(Math.abs(i.delta))}` }))
        )
        const lines = [t('space.q.since', { when: new Date(c.previousAt).toISOString().slice(0, 16).replace('T', ' '), delta: signed(c.totalDelta) }), ...c.items.map((i) => `${i.label}: ${signed(i.delta)}`)]
        return ok(json, lines)
      }
      case 'cleanerCandidates': {
        if (!f.cleaner.scanned) {
          const json = JSON.stringify({ scanned: false, note: 'The Disk cleaner has not been scanned in this session. Nothing can be recommended until it is.' })
          return ok(json, [t('space.q.cleanerNotScanned')], [], true)
        }
        const cands = f.cleaner.candidates.slice(0, MAX_ROWS)
        const { json, kept } = fit(
          (rows) => ({
            scanned: true,
            note: 'These are the only things the Disk cleaner clears. Nothing outside this list may be recommended for deletion.',
            recycleBin: f.cleaner.recycleBin,
            candidates: rows
          }),
          cands.map((c) => ({ id: c.id, label: c.label, bytes: c.bytes, size: size(c.bytes), files: c.files, canClearHere: c.access === 'user', note: c.note }))
        )
        const lines = cands.length === 0 ? [t('space.q.cleanerNothing')] : cands.slice(0, kept).map((c) => (c.access === 'user' ? `${c.label}: ${shown(c.bytes)}` : t('space.q.needsAdmin', { label: c.label, size: shown(c.bytes) })))
        return ok(json, lines, [], true)
      }
    }
  } catch (err) {
    if (err instanceof QueryError) return failure(call, ctx, err.message)
    throw err
  }
}
