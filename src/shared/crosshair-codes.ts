/**
 * Share codes and files for crosshairs.
 *
 * Code: "GCC-XH1-" + base64url(payload + CRC-16). "XH" = crosshair, "1" = format version.
 * The CRC catches a mistyped or cut-off code. The payload is a small binary record of the
 * CrosshairSpec (see `encodeSpec`). Every failure raises CrosshairCodeError with a sentence
 * that says what is wrong.
 *
 * File: JSON { format: "gcc-crosshair", version: 1, name, spec }.
 * Uses zod, so only the main process and tests import this (the renderer calls it over IPC).
 */
import { CROSSHAIR_STYLES, crosshairFileSchema, crosshairSpecSchema, type CrosshairFile, type CrosshairSpec } from './crosshair-schema'

export class CrosshairCodeError extends Error {
  override name = 'CrosshairCodeError'
}

export const SHARE_CODE_PREFIX = 'GCC-XH1-'

// runcard: the three helpers below are exported so Run Card codes use the same checksum and encoding.
export function crc16(bytes: Uint8Array): number {
  let crc = 0xffff
  for (const b of bytes) {
    crc ^= b << 8
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
  }
  return crc
}

function hexToBytes(hex: string): number[] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
}

function bytesToHex(b: readonly number[]): string {
  return `#${b.map((v) => v.toString(16).padStart(2, '0')).join('')}`
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromBase64Url(text: string): Uint8Array {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/')
  if (b64.length % 4 === 1) throw new CrosshairCodeError('The code has a character count that no crosshair code can have; a character is missing. Copy it again.')
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

const FIXED_BYTES = 19

function encodeSpec(spec: CrosshairSpec): Uint8Array {
  const n = spec.grid.size
  const out = new Uint8Array(FIXED_BYTES + Math.ceil((n * n) / 8))
  const scale = Math.round(spec.scale * 100)
  const styleIndex = CROSSHAIR_STYLES.indexOf(spec.style)
  out.set(
    [
      styleIndex,
      spec.armLength,
      spec.thickness,
      spec.gap,
      (spec.outline.enabled ? 1 : 0) | (spec.centerDot.enabled ? 2 : 0) | (spec.shadow ? 4 : 0),
      spec.outline.thickness,
      spec.centerDot.size,
      Math.round(spec.opacity * 100),
      scale >> 8,
      scale & 0xff,
      spec.rotation >> 8,
      spec.rotation & 0xff,
      ...hexToBytes(spec.color),
      ...hexToBytes(spec.outline.color),
      n
    ],
    0
  )
  for (let i = 0; i < spec.grid.cells.length; i++) {
    if (spec.grid.cells[i] === '1') out[FIXED_BYTES + (i >> 3)] = (out[FIXED_BYTES + (i >> 3)] ?? 0) | (1 << (i & 7))
  }
  return out
}

/** The code for a spec. The spec is validated first. */
export function encodeShareCode(spec: CrosshairSpec): string {
  const valid = crosshairSpecSchema.parse(spec)
  const body = encodeSpec(valid)
  const crc = crc16(body)
  const all = new Uint8Array(body.length + 2)
  all.set(body, 0)
  all[body.length] = crc >> 8
  all[body.length + 1] = crc & 0xff
  return SHARE_CODE_PREFIX + toBase64Url(all)
}

export function decodeShareCode(text: string): CrosshairSpec {
  const code = text.trim().replace(/\s+/g, '')
  if (code === '') throw new CrosshairCodeError('The code is empty. Paste a code that starts with GCC-XH1-.')
  const m = /^GCC-([A-Za-z]{2})(\d+)-(.*)$/.exec(code)
  if (!m) {
    throw new CrosshairCodeError('That is not a Game Control Center crosshair code. It should look like GCC-XH1- followed by letters and digits.')
  }
  const [, kind, version, rest] = m
  if (kind !== 'XH') throw new CrosshairCodeError(`"GCC-${kind}${version}" is not a crosshair code (crosshair codes start with GCC-XH1-).`)
  if (version !== '1') {
    throw new CrosshairCodeError(`This code is format version ${version}, made by a newer version of the app. This version reads version 1 only.`)
  }
  if (!rest || !/^[A-Za-z0-9_-]+$/.test(rest)) {
    throw new CrosshairCodeError('The code contains characters that cannot be in a crosshair code (only letters, digits, - and _ are allowed after GCC-XH1-).')
  }
  const bytes = fromBase64Url(rest)
  if (bytes.length < FIXED_BYTES + 2 + 2) throw new CrosshairCodeError('The code is too short: it was probably cut off when it was copied.')
  const body = bytes.subarray(0, bytes.length - 2)
  const crc = ((bytes[bytes.length - 2] ?? 0) << 8) | (bytes[bytes.length - 1] ?? 0)
  if (crc16(body) !== crc) throw new CrosshairCodeError('The code does not check out: a character is wrong or missing. Copy it again from where it was made.')

  const b = (i: number): number => body[i] ?? 0
  const style = CROSSHAIR_STYLES[b(0)]
  if (style === undefined) throw new CrosshairCodeError(`The code names a crosshair style (${b(0)}) this version does not know.`)
  const n = b(18)
  if (body.length !== FIXED_BYTES + Math.ceil((n * n) / 8)) throw new CrosshairCodeError('The code has the wrong length for its pixel grid.')
  let cells = ''
  for (let i = 0; i < n * n; i++) cells += (b(FIXED_BYTES + (i >> 3)) >> (i & 7)) & 1 ? '1' : '0'
  const flags = b(4)
  const candidate = {
    style,
    armLength: b(1),
    thickness: b(2),
    gap: b(3),
    outline: { enabled: (flags & 1) !== 0, color: bytesToHex([b(15), b(16), b(17)]), thickness: b(5) },
    centerDot: { enabled: (flags & 2) !== 0, size: b(6) },
    opacity: b(7) / 100,
    color: bytesToHex([b(12), b(13), b(14)]),
    scale: ((b(8) << 8) | b(9)) / 100,
    rotation: (b(10) << 8) | b(11),
    shadow: (flags & 4) !== 0,
    grid: { size: n, cells }
  }
  const r = crosshairSpecSchema.safeParse(candidate)
  if (!r.success) {
    const issue = r.error.issues[0]
    throw new CrosshairCodeError(`The code is intact but holds a value outside what this version allows (${issue ? `${issue.path.join('.')}: ${issue.message}` : 'invalid'}).`)
  }
  return r.data
}

// ---- files ----------------------------------------------------------------------------------

export function crosshairToFileText(name: string, spec: CrosshairSpec): string {
  const file: CrosshairFile = crosshairFileSchema.parse({ format: 'gcc-crosshair', version: 1, name, spec })
  return `${JSON.stringify(file, null, 2)}\n`
}

export function parseCrosshairFileText(text: string): CrosshairFile {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new CrosshairCodeError(`The file is not valid JSON (${(err as Error).message}).`)
  }
  if (typeof raw !== 'object' || raw === null || (raw as { format?: unknown }).format !== 'gcc-crosshair') {
    throw new CrosshairCodeError('The file is not a Game Control Center crosshair file (its "format" is not "gcc-crosshair").')
  }
  const r = crosshairFileSchema.safeParse(raw)
  if (!r.success) {
    const issue = r.error.issues[0]
    throw new CrosshairCodeError(`The crosshair file is not valid: ${issue ? `${issue.path.join('.')} ${issue.message}` : 'rejected'}.`)
  }
  return r.data
}

/** Accepts what the owner pastes: a share code or the text of an exported file. */
export function parseCrosshairText(text: string, fallbackName = 'Imported crosshair'): { name: string; spec: CrosshairSpec } {
  const t = text.trim()
  if (t.startsWith('{')) {
    const f = parseCrosshairFileText(t)
    return { name: f.name, spec: f.spec }
  }
  return { name: fallbackName, spec: decodeShareCode(t) }
}
