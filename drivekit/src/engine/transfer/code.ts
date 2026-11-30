// One-time pairing codes: 12 Crockford base32 characters = 60 random bits, shown as XXXX-XXXX-XXXX.
// Crockford's alphabet leaves out I, L, O and U so codes read aloud or typed by hand don't get mixed up.

import { randomInt } from 'node:crypto'

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export const CODE_CHARS = 12

export function newPairingCode(): string {
  let s = ''
  // randomInt is uniform, so every character carries exactly 5 bits.
  for (let i = 0; i < CODE_CHARS; i++) s += ALPHABET[randomInt(ALPHABET.length)]
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`
}

/** Canonical form used for key derivation: uppercase, no separators, look-alike letters mapped. Throws on bad input. */
export function normalizeCode(raw: string): string {
  const s = raw
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
  if (s.length !== CODE_CHARS) throw new Error(`The pairing code has ${CODE_CHARS} characters (like ABCD-EFGH-JKMN)`)
  for (const c of s) if (!ALPHABET.includes(c)) throw new Error(`The pairing code can't contain "${c}"`)
  return s
}
