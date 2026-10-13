/** Formatting helpers for the Tools page. */

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/** 1536 -> "1.5 KB". Binary units (1024), shown with the usual short names. */
export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '-'
  let v = Math.max(0, n)
  let u = 0
  while (v >= 1024 && u < UNITS.length - 1) {
    v /= 1024
    u++
  }
  return `${u === 0 ? v.toFixed(0) : v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${UNITS[u]}`
}

export function count(n: number): string {
  return n.toLocaleString('en-US')
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`
}

/**
 * A rough "time left" in ms from the rate so far, or null while there are too few samples to say
 * anything honest (fewer than 50 files done, or less than 2 seconds in).
 */
export function estimateRemaining(done: number, total: number, elapsedMs: number): number | null {
  if (done < 50 || elapsedMs < 2000 || total <= 0) return null
  if (done >= total) return 0
  return Math.round(((total - done) / done) * elapsedMs)
}

/** 65_000 -> "1 min 5 s", 4_000 -> "4 s". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min ${s % 60} s`
  return `${Math.floor(m / 60)} h ${m % 60} min`
}

export function percent(v: number): string {
  return v < 0.1 && v > 0 ? '<0.1%' : `${v.toFixed(1)}%`
}
