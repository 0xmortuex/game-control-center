import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { crc16, toBase64Url } from '../src/shared/crosshair-codes'
import { decodeCode, encodeCode, envelopeToFileText, looksLikeCode, parseCardInput, parseEnvelopeText, RunCardError, sealCard } from '../src/main/runcard/codec'
import { MAX_CODE_CHARS, RUNCARD_CODE_PREFIX } from '../src/shared/runcard'
import { card } from './runcard-fixtures'

const NOW = new Date('2026-10-13T10:00:00Z')

function codeFromJson(json: string): string {
  const body = deflateRawSync(Buffer.from(json, 'utf8'))
  const crc = crc16(body)
  const all = new Uint8Array(body.length + 2)
  all.set(body, 0)
  all[body.length] = crc >> 8
  all[body.length + 1] = crc & 0xff
  return RUNCARD_CODE_PREFIX + toBase64Url(all)
}

describe('run card code and file', () => {
  it('a code round-trips to the same envelope and is short', () => {
    const e = sealCard(card(), '1.2.3', NOW)
    const code = encodeCode(e)
    expect(code.startsWith('GCC-RC1-')).toBe(true)
    expect(code.length).toBeLessThan(2000)
    expect(decodeCode(code)).toEqual(e)
  })

  it('tolerates whitespace and line breaks added by a chat app', () => {
    const e = sealCard(card(), '1.2.3', NOW)
    const code = encodeCode(e)
    const wrapped = `  ${code.slice(0, 40)}\n${code.slice(40, 90)}\r\n ${code.slice(90)}  `
    expect(decodeCode(wrapped)).toEqual(e)
  })

  it('a file round-trips', () => {
    const e = sealCard(card(), '1.2.3', NOW)
    expect(parseEnvelopeText(envelopeToFileText(e))).toEqual(e)
    expect(parseCardInput(envelopeToFileText(e)).via).toBe('file')
    expect(parseCardInput(encodeCode(e)).via).toBe('code')
    expect(looksLikeCode('{"format":1}')).toBe(false)
  })

  it('a changed character is caught by the checksum', () => {
    const code = encodeCode(sealCard(card(), '1.2.3', NOW))
    const i = RUNCARD_CODE_PREFIX.length + 20
    const swapped = code.slice(0, i) + (code[i] === 'A' ? 'B' : 'A') + code.slice(i + 1)
    expect(() => decodeCode(swapped)).toThrow(/does not check out/)
  })

  it('a cut-off code is refused', () => {
    const code = encodeCode(sealCard(card(), '1.2.3', NOW))
    expect(() => decodeCode(code.slice(0, code.length - 9))).toThrow(RunCardError)
  })

  it('an edited card is caught by the hash even when the checksum was recomputed', () => {
    const e = sealCard(card(), '1.2.3', NOW)
    const edited = { ...e, card: { ...e.card, avgFps: 999 } }
    const code = codeFromJson(JSON.stringify(edited))
    expect(() => decodeCode(code)).toThrow(/changed since it was made/)
    expect(() => parseEnvelopeText(JSON.stringify(edited))).toThrow(/changed since it was made/)
  })

  it('refuses another kind of code, a newer format and junk', () => {
    expect(() => decodeCode('GCC-XH1-AAAA')).toThrow(/not a Run Card code/)
    expect(() => decodeCode('GCC-RC2-AAAA')).toThrow(/newer app/)
    expect(() => decodeCode('hello')).toThrow(/not a Game Control Center Run Card code/)
    expect(() => decodeCode('')).toThrow(/empty/)
    expect(() => decodeCode('GCC-RC1-***')).toThrow(/cannot be in a Run Card code/)
  })

  it('refuses a card file from a newer format and files that are not cards', () => {
    const e = JSON.parse(envelopeToFileText(sealCard(card(), '1.2.3', NOW))) as Record<string, unknown>
    expect(() => parseEnvelopeText(JSON.stringify({ ...e, version: 2 }))).toThrow(/newer app/)
    expect(() => parseEnvelopeText('not json')).toThrow(/not JSON/)
    expect(() => parseEnvelopeText('{"format":"gcc-backup"}')).toThrow(/not a Game Control Center Run Card/)
    expect(() => parseEnvelopeText('[]')).toThrow(RunCardError)
  })
})

describe('run card size limits', () => {
  it('refuses a pasted code over 8 KB without decoding it', () => {
    const big = RUNCARD_CODE_PREFIX + 'A'.repeat(MAX_CODE_CHARS + 1)
    expect(() => decodeCode(big)).toThrow(new RegExp(`never over ${MAX_CODE_CHARS}`))
  })

  it('refuses a file over 64 KB unread', () => {
    expect(() => parseEnvelopeText(' '.repeat(70_000))).toThrow(/larger than any Run Card/)
  })

  it('refuses a small code that unpacks to something huge (decompression bomb)', () => {
    const bomb = codeFromJson(' '.repeat(5_000_000))
    expect(bomb.length).toBeLessThan(MAX_CODE_CHARS)
    expect(() => decodeCode(bomb)).toThrow(/could not be unpacked/)
  })

  it('says so in plain words when a card is too big for a code', () => {
    // Every field is bounded by the schema, so a real card is far under the limit; the limit is lowered here to reach the refusal.
    const e = sealCard(card(), '1.2.3', NOW)
    expect(() => encodeCode(e, 100)).toThrow(/too big for a code.*Save it as a file/)
    expect(encodeCode(e).length).toBeLessThan(MAX_CODE_CHARS / 2)
  })

  it('the largest possible card still fits in a code', () => {
    const long = (n: number, seed: number): string => Array.from({ length: n }, (_v, i) => String.fromCharCode(97 + ((i * seed + (i >> 2)) % 26))).join('')
    const big = card({
      game: long(80, 7),
      note: long(280, 11),
      settings: { resolution: long(80, 3), preset: long(80, 5), boostPreset: long(80, 13), tweaks: Array.from({ length: 12 }, (_v, i) => long(80, 17 + i)) },
      hardware: { gpu: long(120, 19), cpu: long(120, 23), ramGb: 4096, osBuild: long(80, 29) }
    })
    expect(encodeCode(sealCard(big, '1.2.3', NOW)).length).toBeLessThan(MAX_CODE_CHARS)
  })
})
