// Small GPT and MBR disk images for the partition move tests, and an independent check of a move's
// result. In-memory only.

import { expect } from 'vitest'
import { checkGpt } from '../../src/engine/clone/gpt'
import { gptGuidString } from '../../src/engine/clone/partcheck'
import { BufferDevice } from '../../src/engine/device'
import { readLayout } from '../../src/engine/partitions'
import { chsOf, startMove, type MoveSpec } from '../../src/engine/partitions-ops/move'
import { journalSize } from '../../src/engine/partitions-ops/move-journal'
import { makeGpt, MIB, noise, SS } from '../clone/fixtures'
import { SimDevice, World } from './move-sim'

export { MIB, SS }
export const DISK = 16 * MIB
export const TOTAL = DISK / SS
/** Partition A: 1 MiB, 3 MiB + 64 KiB long (not a whole number of chunks). Partition B: 8 MiB, 2 MiB long. */
export const A = { first: 2048, last: 2048 + 6272 - 1 }
export const B = { first: 16384, last: 16384 + 4096 - 1 }
const PARTS = [A, B]
export const SIGNATURE = 0xa1b2c3d4

export function gptImage(): Buffer {
  return makeGpt(DISK, [
    { ...A, name: 'a' },
    { ...B, name: 'b' }
  ])
}

export function mbrEntry(mbr: Buffer, i: number, type: number, start: number, sectors: number): void {
  const o = 446 + 16 * i
  mbr[o + 4] = type
  mbr.writeUInt32LE(start, o + 8)
  mbr.writeUInt32LE(sectors, o + 12)
}

export function mbrImage(): Buffer {
  const img = noise(DISK, 4242)
  const mbr = Buffer.alloc(SS)
  mbr.writeUInt32LE(SIGNATURE, 440)
  mbrEntry(mbr, 0, 0x07, A.first, A.last - A.first + 1)
  mbrEntry(mbr, 1, 0x0c, B.first, B.last - B.first + 1)
  mbr[510] = 0x55
  mbr[511] = 0xaa
  mbr.copy(img, 0)
  return img
}

export function specOf(style: 'GPT' | 'MBR', img: Buffer, part: number, to: number): MoveSpec {
  const p = PARTS[part]!
  const base = { diskSize: img.length, sectorSize: SS, from: p.first * SS, to, length: (p.last - p.first + 1) * SS }
  if (style === 'MBR') return { ...base, style, diskGuid: null, signature: SIGNATURE, partGuid: null }
  const e = img.subarray(2 * SS + part * 128, 2 * SS + (part + 1) * 128)
  return { ...base, style, diskGuid: gptGuidString(img.subarray(SS + 56, SS + 72)), signature: null, partGuid: gptGuidString(e.subarray(16, 32)) }
}

export const imageOf = (style: 'GPT' | 'MBR') => (style === 'GPT' ? gptImage() : mbrImage())

/** Sectors the partition table lives in (they change on a move). */
function tableSectors(style: 'GPT' | 'MBR'): Set<number> {
  if (style === 'MBR') return new Set([0])
  const s = new Set<number>()
  for (let i = 1; i <= 33; i++) s.add(i)
  for (let i = TOTAL - 33; i < TOTAL; i++) s.add(i)
  return s
}

/** Checks the result against the image before the move, independently of the engine. */
export async function expectMoved(before: Buffer, after: Buffer, spec: MoveSpec): Promise<void> {
  expect(after.subarray(spec.to, spec.to + spec.length).equals(before.subarray(spec.from, spec.from + spec.length))).toBe(true)
  // Nothing else changed: only the new range and the table sectors may differ.
  const table = tableSectors(spec.style)
  for (let s = 0; s < TOTAL; s++) {
    const o = s * SS
    if (table.has(s) || (o >= spec.to && o < spec.to + spec.length)) continue
    if (!after.subarray(o, o + SS).equals(before.subarray(o, o + SS))) throw new Error(`sector ${s} changed outside the new range`)
  }
  const layout = await readLayout(new BufferDevice(after))
  expect(layout.scheme).toBe(spec.style.toLowerCase())
  const offsets = layout.partitions.map((p) => [p.offset, p.size])
  expect(offsets).toContainEqual([spec.to, spec.length])
  expect(offsets).not.toContainEqual([spec.from, spec.length])
  if (spec.style === 'GPT') {
    expect((await checkGpt(new BufferDevice(after))).problems).toEqual([])
    // Same partition (type and unique GUID, attributes, name); only its LBAs changed.
    const eb = before.subarray(2 * SS, 2 * SS + 128 * 128)
    const ea = after.subarray(2 * SS, 2 * SS + 128 * 128)
    const at = [...Array(128).keys()].find((i) => Number(ea.readBigUInt64LE(i * 128 + 32)) * SS === spec.to)
    expect(at).toBeDefined()
    expect(gptGuidString(ea.subarray(at! * 128 + 16, at! * 128 + 32))).toBe(spec.partGuid)
    expect(ea.subarray(at! * 128, at! * 128 + 32).equals(eb.subarray(at! * 128, at! * 128 + 32))).toBe(true)
    expect(ea.subarray(at! * 128 + 48, at! * 128 + 128).equals(eb.subarray(at! * 128 + 48, at! * 128 + 128))).toBe(true)
  } else {
    // The MBR: same signature, boot code and types; start LBA and CHS updated.
    expect(after.readUInt32LE(440)).toBe(SIGNATURE)
    expect(after.subarray(0, 440).equals(before.subarray(0, 440))).toBe(true)
    const o = [0, 1, 2, 3].map((i) => 446 + 16 * i).find((x) => after.readUInt32LE(x + 8) * SS === spec.to)!
    expect(after[o + 4]).toBe(before[o + 4])
    expect(after.readUInt32LE(o + 12)).toBe(spec.length / SS)
    expect([after[o + 1], after[o + 2], after[o + 3]]).toEqual(chsOf(spec.to / SS))
    expect([after[o + 5], after[o + 6], after[o + 7]]).toEqual(chsOf(spec.to / SS + spec.length / SS - 1))
  }
}

/** A move with no crash: the reference result, and how many writes + flushes it took. */
export async function cleanMove(img: Buffer, spec: MoveSpec, chunkSize: number): Promise<{ disk: Buffer; ops: number }> {
  const w = new World()
  const disk = new SimDevice(w, img)
  const journal = new SimDevice(w, Buffer.alloc(journalSize(chunkSize)))
  expect(await startMove(disk, journal, spec, { chunkSize })).toEqual({ moved: true, resumed: false })
  return { disk: Buffer.from(disk.bytes), ops: w.ops }
}
