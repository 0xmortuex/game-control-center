/** "Play next" and "play random" inside a category. Pure so the order rules are tested. */

/** The sound after `lastId` in `ids` (wrapping); the first one when `lastId` is not in the list. Null when the list is empty. */
export function pickNext(ids: readonly string[], lastId: string | null): string | null {
  if (ids.length === 0) return null
  const at = lastId === null ? -1 : ids.indexOf(lastId)
  return ids[(at + 1) % ids.length] ?? null
}

/** A random sound, never the one that played last when there is another choice. `rand` is Math.random-like (0..1). */
export function pickRandom(ids: readonly string[], lastId: string | null, rand: () => number): string | null {
  if (ids.length === 0) return null
  const pool = ids.length > 1 ? ids.filter((i) => i !== lastId) : [...ids]
  const i = Math.min(pool.length - 1, Math.floor(rand() * pool.length))
  return pool[i] ?? null
}
