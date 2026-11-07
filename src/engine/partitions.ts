// MBR and GPT partition table parsing (read-only).

import type { DeviceLayout, PartitionInfo } from '../shared/types'
import { SliceDevice, type BlockDevice } from './device'
import { detectFs, detectFsFromBoot } from './fs/detect'

function guidToString(b: Buffer): string {
  const h = b.toString('hex')
  const le = (s: string) => s.match(/../g)!.reverse().join('')
  return `${le(h.slice(0, 8))}-${le(h.slice(8, 12))}-${le(h.slice(12, 16))}-${h.slice(16, 20)}-${h.slice(20)}`.toUpperCase()
}

const ZERO_GUID = '00000000-0000-0000-0000-000000000000'

async function parseGpt(dev: BlockDevice, sector: number): Promise<PartitionInfo[] | null> {
  const hdr = await dev.read(sector, 92)
  if (hdr.length < 92 || hdr.toString('latin1', 0, 8) !== 'EFI PART') return null
  const entriesLba = Number(hdr.readBigUInt64LE(72))
  const count = hdr.readUInt32LE(80)
  const entrySize = hdr.readUInt32LE(84)
  if (count === 0 || count > 1024 || entrySize < 128 || entrySize > 4096) return null
  const table = await dev.read(entriesLba * sector, count * entrySize)
  const out: PartitionInfo[] = []
  for (let i = 0; i < count; i++) {
    const e = table.subarray(i * entrySize, (i + 1) * entrySize)
    if (e.length < 128) break
    const type = guidToString(e.subarray(0, 16))
    if (type === ZERO_GUID) continue
    const first = Number(e.readBigUInt64LE(32))
    const last = Number(e.readBigUInt64LE(40))
    if (last < first) continue
    const name = e.toString('utf16le', 56, 128).replace(/\0.*$/s, '')
    out.push({ index: out.length + 1, scheme: 'gpt', offset: first * sector, size: (last - first + 1) * sector, type, name: name || undefined, fs: null })
  }
  return out
}

async function parseMbr(dev: BlockDevice, mbr: Buffer): Promise<PartitionInfo[]> {
  const out: PartitionInfo[] = []
  const primary = (b: Buffer, base: number) => {
    const list: { type: number; start: number; sectors: number }[] = []
    for (let i = 0; i < 4; i++) {
      const o = 446 + 16 * i
      const type = b[o + 4]
      const start = b.readUInt32LE(o + 8)
      const sectors = b.readUInt32LE(o + 12)
      if (type !== 0 && sectors !== 0) list.push({ type, start: base + start, sectors })
    }
    return list
  }
  const isExtended = (t: number) => t === 0x05 || t === 0x0f || t === 0x85
  for (const p of primary(mbr, 0)) {
    if (!isExtended(p.type)) {
      out.push({ index: out.length + 1, scheme: 'mbr', offset: p.start * 512, size: p.sectors * 512, type: p.type.toString(16).padStart(2, '0'), fs: null })
      continue
    }
    // Walk the chain of extended boot records.
    const extStart = p.start
    let ebrLba = extStart
    for (let guard = 0; guard < 128; guard++) {
      const ebr = await dev.read(ebrLba * 512, 512)
      if (ebr.length < 512 || ebr[510] !== 0x55 || ebr[511] !== 0xaa) break
      const entries = primary(ebr, 0)
      const logical = entries.find((e) => !isExtended(e.type))
      if (logical) {
        out.push({ index: out.length + 1, scheme: 'mbr', offset: (ebrLba + logical.start) * 512, size: logical.sectors * 512, type: logical.type.toString(16).padStart(2, '0'), fs: null })
      }
      const next = entries.find((e) => isExtended(e.type))
      if (!next) break
      ebrLba = extStart + next.start
    }
  }
  return out
}

/** Reads the partition table. A volume with no table (common on USB sticks) is reported as one partition. */
export async function readLayout(dev: BlockDevice): Promise<DeviceLayout> {
  const s0 = await dev.read(0, 512)
  const bootFs = detectFsFromBoot(s0)
  if (bootFs) {
    return { scheme: 'none', partitions: [{ index: 1, scheme: 'none', offset: 0, size: dev.size, type: '', fs: bootFs }] }
  }
  let partitions: PartitionInfo[] = []
  let scheme: DeviceLayout['scheme'] = 'none'
  if (s0.length === 512 && s0[510] === 0x55 && s0[511] === 0xaa) {
    const protective = [0, 1, 2, 3].some((i) => s0[446 + 16 * i + 4] === 0xee)
    if (protective) {
      for (const sector of [512, 4096]) {
        const gpt = await parseGpt(dev, sector)
        if (gpt) {
          partitions = gpt
          scheme = 'gpt'
          break
        }
      }
    }
    if (scheme === 'none') {
      partitions = await parseMbr(dev, s0)
      if (partitions.length) scheme = 'mbr'
    }
  }
  const usable = partitions.filter((p) => p.offset + p.size <= dev.size && p.size > 0)
  for (const p of usable) p.fs = await detectFs(new SliceDevice(dev, p.offset, p.size))
  return { scheme, partitions: usable }
}
