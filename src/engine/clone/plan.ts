// Works out which byte ranges of a source must be copied and how big the target must be.

import type { BlockDevice } from '../device'
import { readLayout } from '../partitions'
import type { DeviceLayout } from '../../shared/types'
import { entriesSectors, findPrimaryGpt, readGptEntries, usedGptEntries, type GptHeader } from './gpt'

export type CloneMode = 'sector' | 'used'

export interface CopyRange {
  offset: number
  length: number
  /** What lives here, for the plan screen ("GPT header + entries", "Partition 2", ...). */
  what: string
}

export interface ClonePlan {
  mode: CloneMode
  scheme: DeviceLayout['scheme']
  sectorSize: number
  sourceSize: number
  /** Smallest target that can hold the copy. */
  requiredSize: number
  /** Sorted, non-overlapping ranges to copy. */
  ranges: CopyRange[]
  bytesToCopy: number
  /** True when the backup GPT must be rebuilt at the end of the target. */
  needsGptRelocation: boolean
  layout: DeviceLayout
}

const MIB = 1024 * 1024

export function mergeRanges(list: CopyRange[], size: number): CopyRange[] {
  const sorted = list
    .map((r) => ({ ...r, length: Math.min(r.length, size - r.offset) }))
    .filter((r) => r.offset < size && r.length > 0)
    .sort((a, b) => a.offset - b.offset)
  const out: CopyRange[] = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last && r.offset <= last.offset + last.length) {
      const end = Math.max(last.offset + last.length, r.offset + r.length)
      last.length = end - last.offset
      if (!last.what.split(', ').includes(r.what)) last.what += `, ${r.what}`
    } else out.push({ ...r })
  }
  return out
}

/** Sectors holding extended boot records of an MBR disk (they are not inside any logical partition). */
async function ebrSectors(dev: BlockDevice, ss: number): Promise<number[]> {
  const mbr = await dev.read(0, 512)
  const isExt = (t: number) => t === 0x05 || t === 0x0f || t === 0x85
  const out: number[] = []
  for (let i = 0; i < 4; i++) {
    const o = 446 + 16 * i
    if (!isExt(mbr[o + 4]!)) continue
    const extStart = mbr.readUInt32LE(o + 8)
    let lba = extStart
    for (let guard = 0; guard < 128; guard++) {
      const ebr = await dev.read(lba * ss, 512)
      if (ebr.length < 512 || ebr[510] !== 0x55 || ebr[511] !== 0xaa) break
      out.push(lba)
      let next = -1
      for (let j = 0; j < 4; j++) {
        const eo = 446 + 16 * j
        if (isExt(ebr[eo + 4]!) && ebr.readUInt32LE(eo + 12) !== 0) next = extStart + ebr.readUInt32LE(eo + 8)
      }
      if (next < 0 || next === lba) break
      lba = next
    }
  }
  return out
}

async function gptPartitionEnd(dev: BlockDevice, h: GptHeader): Promise<number> {
  const entries = usedGptEntries(h, await readGptEntries(dev, h))
  return entries.reduce((m, e) => Math.max(m, (e.lastLba + 1) * h.sectorSize), 0)
}

/**
 * Plans a copy of `source` onto a target of `targetSize` bytes.
 * 'sector' copies every byte. 'used' copies partition tables, boot areas and partitions, and
 * skips unallocated gaps. Partitions are copied whole (no file-system-level cluster skipping).
 * `opts.sectorSize` is the source's logical sector size (default 512, which is all an image file
 * can tell us). MBR tables count in those sectors.
 */
export async function planClone(source: BlockDevice, mode: CloneMode, targetSize: number, opts: { sectorSize?: number } = {}): Promise<ClonePlan> {
  const layout = await readLayout(source)
  const gpt = layout.scheme === 'gpt' ? await findPrimaryGpt(source) : null
  const sectorSize = gpt?.sectorSize ?? 512
  const all: CopyRange = { offset: 0, length: source.size, what: 'Whole device' }

  if (mode === 'sector') {
    // A bigger GPT target still needs its backup header moved to the new end.
    return finish(mode, layout, sectorSize, source.size, source.size, [all], gpt !== null && targetSize !== source.size)
  }
  if (layout.scheme === 'none') {
    // No partition table (or one we cannot read): copying everything is the only safe choice.
    return finish(mode, layout, sectorSize, source.size, source.size, [all], false)
  }

  const ranges: CopyRange[] = []
  for (const p of layout.partitions) ranges.push({ offset: p.offset, length: p.size, what: `Partition ${p.index}` })
  if (gpt) {
    const ss = gpt.sectorSize
    // Protective MBR, primary header and entries: everything before the first usable LBA.
    ranges.push({ offset: 0, length: gpt.firstUsableLba * ss, what: 'Protective MBR + GPT header + entries' })
    const partEnd = await gptPartitionEnd(source, gpt)
    const tail = (entriesSectors(gpt) + 1) * ss
    const required = Math.max(partEnd + tail, gpt.firstUsableLba * ss + tail)
    const backupStart = (gpt.lastUsableLba + 1) * ss
    // Copy the backup area only when the target is the same size; otherwise it is rebuilt.
    if (targetSize === source.size) ranges.push({ offset: backupStart, length: source.size - backupStart, what: 'Backup GPT' })
    const merged = mergeRanges(ranges, source.size)
    return finish(mode, layout, ss, source.size, Math.min(required, source.size), merged, targetSize !== source.size)
  }
  // MBR: sector 0 plus the gap before the first partition (boot loaders live there), and every EBR.
  const ss = opts.sectorSize ?? 512
  if (ss !== 512) {
    // The partition table reader (engine/partitions.ts) still counts MBR sectors as 512 bytes, so
    // the partition list above would be wrong. Refuse rather than skip data that is really in use.
    throw new Error(`Used-space copies of MBR disks with ${ss}-byte sectors are not supported yet; use sector-by-sector mode`)
  }
  const first = layout.partitions.reduce((m, p) => Math.min(m, p.offset), Math.min(source.size, MIB))
  ranges.push({ offset: 0, length: Math.max(ss, first), what: 'MBR + boot area' })
  for (const lba of await ebrSectors(source, ss)) ranges.push({ offset: lba * ss, length: ss, what: 'Extended boot record' })
  const merged = mergeRanges(ranges, source.size)
  const required = merged.reduce((m, r) => Math.max(m, r.offset + r.length), 0)
  return finish(mode, layout, ss, source.size, required, merged, false)
}

function finish(
  mode: CloneMode,
  layout: DeviceLayout,
  sectorSize: number,
  sourceSize: number,
  requiredSize: number,
  ranges: CopyRange[],
  needsGptRelocation: boolean
): ClonePlan {
  return {
    mode,
    scheme: layout.scheme,
    sectorSize,
    sourceSize,
    requiredSize,
    ranges,
    bytesToCopy: ranges.reduce((s, r) => s + r.length, 0),
    needsGptRelocation,
    layout
  }
}
