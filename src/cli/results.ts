// The scan results file the CLI writes after `scan` and reads in `recover`.
// It can be edited by hand (or damaged), so everything in it is validated before use.

import type { FoundFile } from '../shared/types'

export const RESULTS_FORMAT = 'drivekit-scan-results'

export interface ResultsSource {
  /** Image file path or raw device (\\.\PhysicalDriveN, \\.\E:). */
  path: string
  kind: 'disk' | 'volume' | 'image'
  size: number
  sectorSize: number
  /** Drive letters on the source; recovered files may not be saved there. */
  letters: string[]
}

export interface ResultsFile {
  format: typeof RESULTS_FORMAT
  version: 1
  createdAt: string
  source: ResultsSource
  range: { offset: number; size: number }
  files: FoundFile[]
}

const STATUSES = new Set(['deleted', 'existing', 'carved'])
const QUALITIES = new Set(['good', 'overwritten', 'partial', 'unknown'])
const ORIGINS = new Set(['ntfs', 'fat', 'exfat', 'hfsplus', 'carved'])

function bad(msg: string): never {
  throw new Error(`Not a valid DriveKit results file: ${msg}`)
}

function int(v: unknown, what: string, min = 0): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) bad(`${what} must be an integer >= ${min}`)
  return v
}

function str(v: unknown, what: string): string {
  if (typeof v !== 'string') bad(`${what} must be text`)
  return v
}

/**
 * The source path must match its kind. Otherwise an edited file could name a raw device as an
 * "image" (or a disk as a "volume") and slip past the check that keeps recovered files off the
 * source drive, which only looks up letters for real disk and volume sources.
 */
function sourcePath(kind: ResultsSource['kind'], v: unknown): string {
  const p = str(v, 'source.path')
  if (kind === 'disk') {
    if (!/^\\\\\.\\PhysicalDrive\d{1,3}$/.test(p)) bad(`source.path ${p} is not a disk path such as \\\\.\\PhysicalDrive1`)
  } else if (kind === 'volume') {
    if (!/^\\\\\.\\[A-Z]:$/i.test(p)) bad(`source.path ${p} is not a volume path such as \\\\.\\E:`)
  } else {
    // Any Win32 device namespace path (\\.\..., \\?\..., with either slash) is a device, not an image file.
    if (p === '' || /^[\\/]{2}[.?][\\/]/.test(p)) bad(`source.path ${p} is a device path, not an image file`)
  }
  return p
}

export function parseResults(json: string): ResultsFile {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch (e) {
    bad(`unreadable JSON (${(e as Error).message})`)
  }
  const r = raw as Record<string, unknown>
  if (!r || typeof r !== 'object' || r.format !== RESULTS_FORMAT) bad('missing format marker')
  if (r.version !== 1) bad(`unsupported version ${String(r.version)}`)
  const s = r.source as Record<string, unknown>
  if (!s || typeof s !== 'object') bad('missing source')
  const kind = s.kind
  if (kind !== 'disk' && kind !== 'volume' && kind !== 'image') bad('source.kind')
  const letters = s.letters
  if (!Array.isArray(letters) || !letters.every((l) => typeof l === 'string' && /^[A-Z]$/.test(l))) bad('source.letters')
  const source: ResultsSource = {
    path: sourcePath(kind, s.path),
    kind,
    size: int(s.size, 'source.size', 1),
    sectorSize: int(s.sectorSize, 'source.sectorSize', 1),
    letters: letters as string[]
  }
  const rg = r.range as Record<string, unknown>
  if (!rg || typeof rg !== 'object') bad('missing range')
  const range = { offset: int(rg.offset, 'range.offset'), size: int(rg.size, 'range.size') }
  if (!Array.isArray(r.files)) bad('files must be a list')
  const ids = new Set<number>()
  const files = r.files.map((x, i): FoundFile => {
    const f = x as Record<string, unknown>
    if (!f || typeof f !== 'object') bad(`files[${i}]`)
    const id = int(f.id, `files[${i}].id`, 1)
    if (ids.has(id)) bad(`duplicate file number ${id}`)
    ids.add(id)
    if (!STATUSES.has(f.status as string)) bad(`files[${i}].status`)
    if (!QUALITIES.has(f.quality as string)) bad(`files[${i}].quality`)
    if (!ORIGINS.has(f.origin as string)) bad(`files[${i}].origin`)
    if (!Array.isArray(f.extents)) bad(`files[${i}].extents`)
    const extents = f.extents.map((e, k) => {
      const ex = e as Record<string, unknown>
      const length = int(ex?.length, `files[${i}].extents[${k}].length`)
      if (ex.offset === -1) return { offset: -1, length }
      const offset = int(ex.offset, `files[${i}].extents[${k}].offset`)
      if (offset + length > source.size) bad(`files[${i}].extents[${k}] is outside the source`)
      return { offset, length }
    })
    if (f.inline !== undefined && (typeof f.inline !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.inline))) bad(`files[${i}].inline`)
    if (f.mtime !== undefined && (typeof f.mtime !== 'number' || !Number.isFinite(f.mtime))) bad(`files[${i}].mtime`)
    if (f.volume !== undefined && typeof f.volume !== 'string') bad(`files[${i}].volume`)
    if (f.note !== undefined && typeof f.note !== 'string') bad(`files[${i}].note`)
    return {
      id,
      origin: f.origin as FoundFile['origin'],
      status: f.status as FoundFile['status'],
      name: str(f.name, `files[${i}].name`),
      dir: str(f.dir, `files[${i}].dir`),
      ext: str(f.ext, `files[${i}].ext`),
      category: str(f.category, `files[${i}].category`) as FoundFile['category'],
      size: int(f.size, `files[${i}].size`),
      quality: f.quality as FoundFile['quality'],
      extents,
      ...(f.mtime !== undefined ? { mtime: f.mtime as number } : {}),
      ...(f.inline !== undefined ? { inline: f.inline as string } : {}),
      ...(f.volume !== undefined ? { volume: f.volume as string } : {}),
      ...(f.note !== undefined ? { note: f.note as string } : {})
    }
  })
  return { format: RESULTS_FORMAT, version: 1, createdAt: typeof r.createdAt === 'string' ? r.createdAt : '', source, range, files }
}

/** Parses "all" or a list such as "1,4,10-20". Every number must exist in `known`. */
export function parseIds(spec: string, known: Set<number>): number[] | 'all' {
  const t = spec.trim().toLowerCase()
  if (t === 'all') return 'all'
  if (!/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(t.replace(/\s+/g, ''))) throw new Error(`Invalid file numbers "${spec}": use all, or a list such as 1,4,10-20`)
  const out = new Set<number>()
  for (const part of t.replace(/\s+/g, '').split(',')) {
    const [a, b] = part.split('-').map(Number) as [number, number | undefined]
    const end = b ?? a
    if (end < a) throw new Error(`Invalid range ${part}`)
    if (end - a > 10_000_000) throw new Error(`Range ${part} is too large`)
    for (let i = a; i <= end; i++) {
      if (!known.has(i)) throw new Error(`There is no file number ${i} in the results`)
      out.add(i)
    }
  }
  return [...out].sort((x, y) => x - y)
}
