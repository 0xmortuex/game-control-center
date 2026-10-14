/**
 * ULID-like ids: 10 characters of Crockford base32 time (milliseconds) + 16 characters of
 * randomness. Sorting the strings sorts by time. Within one process the ids of the same
 * millisecond still increase (the random part is incremented).
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

let lastTime = -1
let lastRandom: number[] = []

function randomDigits(): number[] {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b & 31)
}

function encodeTime(ms: number): string {
  let n = Math.max(0, Math.floor(ms))
  let out = ''
  for (let i = 0; i < 10; i++) {
    out = ALPHABET[n % 32] + out
    n = Math.floor(n / 32)
  }
  return out
}

export function newEventId(ms: number = Date.now()): string {
  if (ms <= lastTime) {
    // Same millisecond (or the clock went back): keep ordering by incrementing the previous random part.
    ms = lastTime
    const next = [...lastRandom]
    let i = next.length - 1
    while (i >= 0) {
      if ((next[i] as number) < 31) {
        next[i] = (next[i] as number) + 1
        break
      }
      next[i] = 0
      i--
    }
    lastRandom = i < 0 ? randomDigits() : next
  } else {
    lastTime = ms
    lastRandom = randomDigits()
  }
  return encodeTime(ms) + lastRandom.map((d) => ALPHABET[d]).join('')
}
