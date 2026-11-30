import type { Category, FileStatus, FoundFile, Quality } from '../shared/types'

export type SortKey = 'name' | 'size' | 'mtime' | 'dir' | 'ext'

export interface ResultFilter {
  text?: string
  categories?: Category[]
  statuses?: FileStatus[]
  qualities?: Quality[]
  minSize?: number
  maxSize?: number
  sort?: { key: SortKey; dir: 'asc' | 'desc' }
}

export interface ResultPage {
  total: number
  rows: FoundFile[]
  facets: { category: Partial<Record<Category, number>>; status: Partial<Record<FileStatus, number>> }
}

export function matches(f: FoundFile, q: ResultFilter): boolean {
  if (q.categories?.length && !q.categories.includes(f.category)) return false
  if (q.statuses?.length && !q.statuses.includes(f.status)) return false
  if (q.qualities?.length && !q.qualities.includes(f.quality)) return false
  if (q.minSize !== undefined && f.size < q.minSize) return false
  if (q.maxSize !== undefined && f.size > q.maxSize) return false
  if (q.text) {
    const t = q.text.toLowerCase()
    if (!f.name.toLowerCase().includes(t) && !f.dir.toLowerCase().includes(t)) return false
  }
  return true
}

function compare(a: FoundFile, b: FoundFile, key: SortKey): number {
  switch (key) {
    case 'size':
      return a.size - b.size
    case 'mtime':
      return (a.mtime ?? 0) - (b.mtime ?? 0)
    case 'dir':
      return a.dir.localeCompare(b.dir) || a.name.localeCompare(b.name)
    case 'ext':
      return a.ext.localeCompare(b.ext) || a.name.localeCompare(b.name)
    default:
      return a.name.localeCompare(b.name)
  }
}

export function filterSorted(files: FoundFile[], q: ResultFilter): FoundFile[] {
  const out = files.filter((f) => matches(f, q))
  if (q.sort) {
    const sign = q.sort.dir === 'desc' ? -1 : 1
    const key = q.sort.key
    out.sort((a, b) => sign * compare(a, b, key) || a.id - b.id)
  }
  return out
}

export function queryResults(files: FoundFile[], q: ResultFilter, offset: number, limit: number): ResultPage {
  const all = filterSorted(files, q)
  const category: ResultPage['facets']['category'] = {}
  const status: ResultPage['facets']['status'] = {}
  for (const f of files) {
    category[f.category] = (category[f.category] ?? 0) + 1
    status[f.status] = (status[f.status] ?? 0) + 1
  }
  return { total: all.length, rows: all.slice(offset, offset + limit), facets: { category, status } }
}
