import { CATEGORIES } from '../shared/types'
import type { ResultFilter } from './results'

function int(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error(`${name} must be a non-negative integer`)
  return v
}

const CATEGORY_SET = new Set<string>(CATEGORIES)
const STATUS_SET = new Set(['deleted', 'existing', 'carved'])
const QUALITY_SET = new Set(['good', 'overwritten', 'partial', 'unknown'])
const SORT_KEYS = new Set(['name', 'size', 'mtime', 'dir', 'ext'])

/** Validates a result filter from the window field by field (the window is untrusted). */
export function filterParam(v: unknown): ResultFilter {
  if (v === undefined || v === null) return {}
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error('filter must be an object')
  const f = v as Record<string, unknown>
  const out: ResultFilter = {}
  const list = (x: unknown, allowed: Set<string>, name: string): string[] | undefined => {
    if (x === undefined) return undefined
    if (!Array.isArray(x) || x.length > 32 || !x.every((s) => typeof s === 'string' && allowed.has(s))) throw new Error(`filter.${name} is invalid`)
    return x as string[]
  }
  if (f.text !== undefined) {
    if (typeof f.text !== 'string' || f.text.length > 500) throw new Error('filter.text is invalid')
    out.text = f.text
  }
  out.categories = list(f.categories, CATEGORY_SET, 'categories') as ResultFilter['categories']
  out.statuses = list(f.statuses, STATUS_SET, 'statuses') as ResultFilter['statuses']
  out.qualities = list(f.qualities, QUALITY_SET, 'qualities') as ResultFilter['qualities']
  if (f.minSize !== undefined) out.minSize = int(f.minSize, 'filter.minSize')
  if (f.maxSize !== undefined) out.maxSize = int(f.maxSize, 'filter.maxSize')
  if (f.sort !== undefined) {
    const s = f.sort as { key?: unknown; dir?: unknown }
    if (typeof s !== 'object' || s === null || typeof s.key !== 'string' || !SORT_KEYS.has(s.key) || (s.dir !== 'asc' && s.dir !== 'desc')) throw new Error('filter.sort is invalid')
    out.sort = { key: s.key as NonNullable<ResultFilter['sort']>['key'], dir: s.dir }
  }
  return out
}

