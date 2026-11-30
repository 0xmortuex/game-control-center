// Builders for small GPT and MBR disk images used by the clone tests.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'

export const SS = 512
export const MIB = 1024 * 1024

/** Deterministic pseudo-random bytes. */
export function noise(len: number, seed: number): Buffer {
  const b = Buffer.alloc(len)
  let x = seed * 2654435761 + 1
  for (let i = 0; i < len; i++) {
    x = (x * 1103515245 + 12345) >>> 0
    b[i] = (x >>> 16) & 0xff
  }
  return b
}

export interface GptPart {
  first: number
  last: number
  name: string
}

const BASIC_DATA = Buffer.from('a2a0d0ebe5b9334487c068b6b72699c7', 'hex')

function header(totalLbas: number, myLba: number, altLba: number, entriesLba: number, entries: Buffer): Buffer {
  const h = Buffer.alloc(SS)
  h.write('EFI PART', 0, 'latin1')
  h.writeUInt32LE(0x00010000, 8)
  h.writeUInt32LE(92, 12)
  h.writeBigUInt64LE(BigInt(myLba), 24)
  h.writeBigUInt64LE(BigInt(altLba), 32)
  h.writeBigUInt64LE(34n, 40)
  h.writeBigUInt64LE(BigInt(totalLbas - 34), 48)
  Buffer.from('00112233445566778899aabbccddeeff', 'hex').copy(h, 56)
  h.writeBigUInt64LE(BigInt(entriesLba), 72)
  h.writeUInt32LE(128, 80)
  h.writeUInt32LE(128, 84)
  h.writeUInt32LE(crc32(entries), 88)
  h.writeUInt32LE(crc32(h.subarray(0, 92)), 16)
  return h
}

/**
 * A GPT disk of `size` bytes: protective MBR, primary + backup GPT with valid CRCs, each partition
 * filled with its own noise, and the gaps between them filled with "junk" noise.
 */
export function makeGpt(size: number, parts: GptPart[]): Buffer {
  const total = size / SS
  const img = noise(size, 999) // junk everywhere, overwritten below
  const mbr = Buffer.alloc(SS)
  mbr[446 + 4] = 0xee
  mbr.writeUInt32LE(1, 446 + 8)
  mbr.writeUInt32LE(Math.min(total - 1, 0xffffffff), 446 + 12)
  mbr[510] = 0x55
  mbr[511] = 0xaa
  mbr.copy(img, 0)
  const entries = Buffer.alloc(128 * 128)
  parts.forEach((p, i) => {
    const e = entries.subarray(i * 128, (i + 1) * 128)
    BASIC_DATA.copy(e, 0)
    noise(16, 50 + i).copy(e, 16)
    e.writeBigUInt64LE(BigInt(p.first), 32)
    e.writeBigUInt64LE(BigInt(p.last), 40)
    e.write(p.name, 56, 'utf16le')
    noise((p.last - p.first + 1) * SS, 100 + i).copy(img, p.first * SS)
  })
  header(total, 1, total - 1, 2, entries).copy(img, SS)
  entries.copy(img, 2 * SS)
  entries.copy(img, (total - 33) * SS)
  header(total, total - 1, 1, total - 33, entries).copy(img, (total - 1) * SS)
  return img
}

/** Two partitions with a 1 MiB gap of junk between them: 1..3 MiB and 4..6 MiB. */
export function standardGpt(size = 8 * MIB): Buffer {
  return makeGpt(size, [
    { first: 2048, last: 6143, name: 'one' },
    { first: 8192, last: 12287, name: 'two' }
  ])
}

/** MBR disk: primary at 1 MiB (1 MiB long), extended at 3 MiB holding one logical partition. Junk elsewhere. */
export function makeMbrWithLogical(size = 8 * MIB): { img: Buffer; ebrLba: number; logical: { offset: number; size: number } } {
  const img = noise(size, 777)
  const mbr = Buffer.alloc(SS)
  const entry = (b: Buffer, i: number, type: number, start: number, sectors: number) => {
    const o = 446 + 16 * i
    b[o + 4] = type
    b.writeUInt32LE(start, o + 8)
    b.writeUInt32LE(sectors, o + 12)
  }
  entry(mbr, 0, 0x07, 2048, 2048)
  entry(mbr, 1, 0x0f, 6144, 4096)
  mbr[510] = 0x55
  mbr[511] = 0xaa
  mbr.copy(img, 0)
  const ebr = Buffer.alloc(SS)
  entry(ebr, 0, 0x07, 2048, 2048) // logical at 6144 + 2048 = 8192
  ebr[510] = 0x55
  ebr[511] = 0xaa
  ebr.copy(img, 6144 * SS)
  noise(2048 * SS, 5).copy(img, 2048 * SS)
  noise(2048 * SS, 6).copy(img, 8192 * SS)
  return { img, ebrLba: 6144, logical: { offset: 8192 * SS, size: 2048 * SS } }
}

export async function tempDir(): Promise<{ dir: string; file(name: string): string; cleanup(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'drivekit-clone-'))
  return { dir, file: (n) => join(dir, n), cleanup: () => rm(dir, { recursive: true, force: true }) }
}

export async function writeImage(path: string, data: Buffer): Promise<string> {
  await writeFile(path, data)
  return path
}

export const readImage = (p: string) => readFile(p)
