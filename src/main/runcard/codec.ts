/**
 * Run Card envelope, file text and compact code.
 *
 * Envelope: { format: "gcc-runcard", version: 1, appVersion, createdAt, card, hash }. The hash is
 * SHA-256 over the header and the card (keys sorted), like the backup envelope's: it catches damage
 * and hand edits, it is not a signature.
 *
 * Code: "GCC-RC1-" + base64url(deflate(envelope JSON) + CRC-16). The CRC (the crosshair codes' own
 * function) catches a mistyped or cut-off code; the hash inside catches an edited one.
 *
 * Every refusal raises RunCardError with a sentence that says what is wrong.
 */
import { createHash } from 'node:crypto'
import { t } from '../i18n'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { crc16, fromBase64Url, toBase64Url } from '../../shared/crosshair-codes'
import {
  fieldPaths,
  looksPrivate,
  MAX_CARD_FILE_BYTES,
  MAX_CODE_CHARS,
  RUNCARD_ALLOWED_PATHS,
  RUNCARD_CODE_PREFIX,
  RUNCARD_FORMAT,
  RUNCARD_VERSION,
  runCardEnvelopeSchema,
  type RunCard,
  type RunCardEnvelope
} from '../../shared/runcard'

// runcard: begin

export class RunCardError extends Error {
  override name = 'RunCardError'
}

const HEADER_KEYS = new Set(['format', 'version', 'appVersion', 'createdAt', 'card', 'hash'])

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const o = value as Record<string, unknown>
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

export function cardHash(parts: { appVersion: string; createdAt: string; card: RunCard }): string {
  return createHash('sha256').update(canonical([RUNCARD_FORMAT, RUNCARD_VERSION, parts.appVersion, parts.createdAt, parts.card]), 'utf8').digest('hex')
}

/** Seal a card. The card is validated first, so a card that breaks the schema is never written. */
export function sealCard(card: RunCard, appVersion: string, now: Date): RunCardEnvelope {
  const createdAt = now.toISOString()
  const draft = { format: RUNCARD_FORMAT, version: RUNCARD_VERSION, appVersion, createdAt, card, hash: cardHash({ appVersion, createdAt, card }) }
  const r = runCardEnvelopeSchema.safeParse(draft)
  if (!r.success) throw new RunCardError(t('runcard.err.make', { detail: `${r.error.issues[0]?.path.join('.') ?? ''} ${r.error.issues[0]?.message ?? ''}`.trim() }))
  return r.data
}

export function envelopeToFileText(e: RunCardEnvelope): string {
  return JSON.stringify(e, null, 2)
}

/** Read the text of a card file (or the JSON inside a code): format, version, field allow-list, shape, hash. */
export function parseEnvelopeText(text: string): RunCardEnvelope {
  if (Buffer.byteLength(text, 'utf8') > MAX_CARD_FILE_BYTES) {
    throw new RunCardError(t('runcard.err.tooLargeFile', { kb: MAX_CARD_FILE_BYTES / 1024 }))
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new RunCardError(t('runcard.err.notJson', { detail: (err as Error).message }))
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || (raw as { format?: unknown }).format !== RUNCARD_FORMAT) {
    throw new RunCardError(t('runcard.err.notCard'))
  }
  const o = raw as Record<string, unknown>
  if (typeof o['version'] !== 'number' || !Number.isInteger(o['version'])) throw new RunCardError(t('runcard.err.noVersion'))
  if (o['version'] > RUNCARD_VERSION) {
    throw new RunCardError(t('runcard.err.newer', { version: o['version'], known: RUNCARD_VERSION }))
  }
  if (o['version'] !== RUNCARD_VERSION) throw new RunCardError(t('runcard.err.unknownVersion', { version: o['version'] }))
  for (const k of Object.keys(o)) {
    if (!HEADER_KEYS.has(k)) throw new RunCardError(t('runcard.err.extraField', { field: k }))
  }
  const allowed = new Set(RUNCARD_ALLOWED_PATHS)
  for (const p of fieldPaths(o['card'])) {
    if (!allowed.has(p)) {
      throw new RunCardError(t('runcard.err.extraField', { field: `card.${p}` }))
    }
  }
  const parsed = runCardEnvelopeSchema.safeParse(o)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new RunCardError(t('runcard.err.invalid', { detail: issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : t('runcard.err.invalidShape') }))
  }
  const e = parsed.data
  const strings = [e.card.game, e.card.note, e.card.settings.resolution, e.card.settings.preset, e.card.settings.boostPreset, ...e.card.settings.tweaks, e.card.hardware.gpu, e.card.hardware.cpu, e.card.hardware.osBuild]
  if (strings.some((s) => s !== null && looksPrivate(s))) {
    throw new RunCardError(t('runcard.err.sensitive'))
  }
  if (cardHash(e) !== e.hash) throw new RunCardError(t('runcard.err.hash'))
  return e
}

// ---- code ------------------------------------------------------------------------------------------

/** `maxChars` is the limit (a test lowers it; a real card is far below it). */
export function encodeCode(e: RunCardEnvelope, maxChars: number = MAX_CODE_CHARS): string {
  const body = deflateRawSync(Buffer.from(JSON.stringify(e), 'utf8'), { level: 9 })
  const crc = crc16(body)
  const all = new Uint8Array(body.length + 2)
  all.set(body, 0)
  all[body.length] = crc >> 8
  all[body.length + 1] = crc & 0xff
  const code = RUNCARD_CODE_PREFIX + toBase64Url(all)
  if (code.length > maxChars) {
    throw new RunCardError(t('runcard.err.codeTooBig', { n: code.length, max: maxChars }))
  }
  return code
}

/** True when the text looks like a code (so the page can tell a pasted code from pasted file text). */
export function looksLikeCode(text: string): boolean {
  return /^\s*GCC-[A-Za-z]{2}\d+-/.test(text)
}

export function decodeCode(text: string): RunCardEnvelope {
  const code = text.trim().replace(/\s+/g, '')
  if (code === '') throw new RunCardError(t('runcard.err.codeEmpty', { prefix: RUNCARD_CODE_PREFIX }))
  if (code.length > MAX_CODE_CHARS) {
    throw new RunCardError(t('runcard.err.codeTooLong', { n: code.length, max: MAX_CODE_CHARS }))
  }
  const m = /^GCC-([A-Za-z]{2})(\d+)-(.*)$/.exec(code)
  if (!m) throw new RunCardError(t('runcard.err.notCode', { prefix: RUNCARD_CODE_PREFIX }))
  const [, kind, version, rest] = m
  if (kind !== 'RC') throw new RunCardError(t('runcard.err.otherCode', { code: `GCC-${kind}${version}`, prefix: RUNCARD_CODE_PREFIX }))
  if (version !== '1') throw new RunCardError(t('runcard.err.codeNewer', { version: String(version) }))
  if (!rest || !/^[A-Za-z0-9_-]+$/.test(rest)) {
    throw new RunCardError(t('runcard.err.codeChars', { prefix: RUNCARD_CODE_PREFIX }))
  }
  if (rest.length % 4 === 1) throw new RunCardError(t('runcard.err.codeCount'))
  const bytes = fromBase64Url(rest)
  if (bytes.length < 4) throw new RunCardError(t('runcard.err.codeShort'))
  const body = bytes.subarray(0, bytes.length - 2)
  const crc = ((bytes[bytes.length - 2] ?? 0) << 8) | (bytes[bytes.length - 1] ?? 0)
  if (crc16(body) !== crc) throw new RunCardError(t('runcard.err.codeCrc'))
  let json: string
  try {
    json = inflateRawSync(body, { maxOutputLength: MAX_CARD_FILE_BYTES }).toString('utf8')
  } catch {
    throw new RunCardError(t('runcard.err.codeUnpack'))
  }
  return parseEnvelopeText(json)
}

/** A code or the text of a card file. */
export function parseCardInput(text: string): { envelope: RunCardEnvelope; via: 'code' | 'file' } {
  if (looksLikeCode(text)) return { envelope: decodeCode(text), via: 'code' }
  return { envelope: parseEnvelopeText(text), via: 'file' }
}

// runcard: end
