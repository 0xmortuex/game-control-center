/**
 * The numeric-claim check. A model may only quote numbers that a query result holds. Every number
 * (with its unit, if it has one) in the answer is compared with the numbers in the results the model
 * was given; one that no result supports is marked "could not verify this number" right after it.
 *
 * Deliberately simple and strict: a sum or a difference the model worked out itself is NOT verified
 * (the person is told to look under "Based on"), because a model is exactly where arithmetic goes wrong.
 */

const UNIT_MUL: Record<string, number> = {
  b: 1,
  kb: 1024,
  kib: 1024,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  tb: 1024 ** 4,
  tib: 1024 ** 4
}

export const UNVERIFIED_TAG = 'could not verify this number'

// 1,234 | 12 | 12.5 ; optional unit. A digit run glued to letters (a name like "v2") is not a claim.
const NUMBER = /(?<![\w.])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s?(TB|TiB|GB|GiB|MB|MiB|KB|KiB|B|%|percent)(?![A-Za-z]))?(?![\w])/g

export interface NumberToken {
  text: string
  start: number
  end: number
  value: number
  decimals: number
  /** Lower-case unit, '%' or ''. */
  unit: string
}

export function extractNumbers(text: string): NumberToken[] {
  const out: NumberToken[] = []
  for (const m of text.matchAll(NUMBER)) {
    const whole = (m[1] as string).replace(/,/g, '')
    const frac = m[2] ?? ''
    const unit = (m[3] ?? '').toLowerCase()
    out.push({
      text: m[0],
      start: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
      value: Number(frac === '' ? whole : `${whole}.${frac}`),
      decimals: frac.length,
      unit: unit === 'percent' ? '%' : unit
    })
  }
  return out
}

export interface Evidence {
  /** Every number that appears in the results (raw values, counts, percentages). */
  raw: number[]
  /** Byte sizes among them (for unit and percentage checks). */
  bytes: number[]
}

/** Collects what the results hold from their JSON text (numbers in names count as numbers). */
export function collectEvidence(resultJson: readonly string[]): Evidence {
  const raw = new Set<number>()
  const bytes = new Set<number>()
  for (const j of resultJson) {
    for (const t of extractNumbers(j)) {
      if (t.unit !== '' && t.unit !== '%') {
        raw.add(t.value)
        bytes.add(Math.round(t.value * (UNIT_MUL[t.unit] as number)))
      } else raw.add(t.value)
    }
    // Sizes are written as plain byte counts in the JSON ("bytes": 123456); those are all the byte values.
    for (const m of j.matchAll(/"(?:bytes|totalBytes|freeBytes|before|after|delta|size)"\s*:\s*(-?\d+)/g)) bytes.add(Math.abs(Number(m[1])))
  }
  return { raw: [...raw], bytes: [...bytes] }
}

const tolerance = (decimals: number): number => 0.5 * 10 ** -decimals + 1e-9

function supported(t: NumberToken, ev: Evidence): boolean {
  if (t.unit === '%') {
    if (ev.raw.some((r) => Math.abs(r - t.value) <= tolerance(t.decimals))) return true
    // A share worked out from two sizes that are both in the results.
    const b = ev.bytes.filter((x) => x > 0).slice(0, 60)
    for (const a of b) for (const c of b) if (a < c && Math.abs((a / c) * 100 - t.value) <= tolerance(t.decimals)) return true
    return false
  }
  if (t.unit !== '') {
    const mul = UNIT_MUL[t.unit] as number
    return ev.bytes.some((b) => Math.abs(b / mul - t.value) <= tolerance(t.decimals))
  }
  // A bare number: small counts ("top 3") and plain years are not claims about the disk.
  if (t.decimals === 0 && t.value < 100) return true
  if (t.decimals === 0 && t.value >= 1990 && t.value <= 2100 && !t.text.includes(',')) return true
  return ev.raw.some((r) => Math.abs(r - t.value) <= tolerance(t.decimals)) || ev.bytes.some((b) => Math.abs(b - t.value) <= tolerance(t.decimals))
}

export interface GroundedText {
  text: string
  unverified: string[]
}

/** Appends "(could not verify this number)" after every number the evidence does not support. */
export function checkNumbers(answer: string, ev: Evidence): GroundedText {
  const unverified: string[] = []
  let out = ''
  let at = 0
  for (const t of extractNumbers(answer)) {
    if (supported(t, ev)) continue
    out += answer.slice(at, t.end) + ` (${UNVERIFIED_TAG})`
    at = t.end
    if (!unverified.includes(t.text)) unverified.push(t.text)
  }
  out += answer.slice(at)
  return { text: out, unverified }
}
