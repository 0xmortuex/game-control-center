// Re-checks, from the raw partition table, that a partition-range target is still exactly the
// partition that was planned. Run on the target disk after it is offline (nothing can change it
// any more) and before the first write.

import type { BlockDevice } from '../device'
import { readLayout } from '../partitions'
import { findPrimaryGpt, readGptEntries, usedGptEntries } from './gpt'

/** Windows' form of a GPT GUID ("{xxxxxxxx-...}", lower case) from its 16 on-disk bytes. */
export function gptGuidString(b: Buffer): string {
  const h = b.toString('hex')
  const le = (s: string) => s.match(/../g)!.reverse().join('')
  return `{${le(h.slice(0, 8))}-${le(h.slice(8, 12))}-${le(h.slice(12, 16))}-${h.slice(16, 20)}-${h.slice(20, 32)}}`
}

/**
 * Throws unless exactly one partition overlaps `range` and it starts and ends exactly there (and,
 * when `partGuid` is given on a GPT disk, has that unique GUID). `sectorSize` is the disk's.
 */
export async function assertPartitionAt(dev: BlockDevice, range: { offset: number; length: number }, sectorSize: number, partGuid?: string): Promise<void> {
  const layout = await readLayout(dev)
  if (layout.scheme === 'mbr' && sectorSize !== 512) {
    throw new Error(`DriveKit cannot read MBR tables on disks with ${sectorSize}-byte sectors yet, so it cannot re-check the target partition`)
  }
  if (layout.scheme === 'none') throw new Error('The target disk has no partition table any more; plan the job again')
  const end = range.offset + range.length
  const hits = layout.partitions.filter((p) => p.offset < end && p.offset + p.size > range.offset)
  if (hits.length !== 1 || hits[0]!.offset !== range.offset || hits[0]!.size !== range.length) {
    throw new Error('The target partition is not where it was planned (the partition table changed); nothing was written. Plan the job again.')
  }
  if (partGuid && layout.scheme === 'gpt') {
    const h = await findPrimaryGpt(dev)
    if (!h) throw new Error('Could not read the GPT of the target disk')
    const raw = await readGptEntries(dev, h)
    const e = usedGptEntries(h, raw).find((x) => x.firstLba * h.sectorSize === range.offset)
    if (!e) throw new Error('The target partition is not in the GPT; nothing was written')
    const guid = gptGuidString(raw.subarray(e.index * h.entrySize + 16, e.index * h.entrySize + 32))
    if (guid !== partGuid.toLowerCase()) throw new Error('The target partition has a different GUID than the one planned; nothing was written. Plan the job again.')
  }
}
