// RAID parameter detection. Two sources of candidates:
//  1. Linux md superblocks on the members, which state level, chunk, layout, member roles and data offset.
//  2. A search over levels, member orders, chunk sizes and RAID 5 layouts, each scored by the file
//     system structures found on the assembled volume (see probe.ts) and by RAID 5 parity / RAID 1
//     mirror consistency across the members.

import { CachedReader, SliceDevice, type BlockDevice } from '../device'
import { detectFsFromBoot } from '../fs/detect'
import { readLayout } from '../partitions'
import { describeConfig, MD_LAYOUT, RAID5_LAYOUTS, RaidDevice, type RaidConfig, type RaidLevel } from './array'
import { parseExtSuperblock } from './ext'
import { mdLevelName, readMdSuperblocks, type MdInfo } from './md'
import { isLvm, scoreVolume } from './probe'

export const CHUNK_SIZES = [4, 8, 16, 32, 64, 128, 256, 512, 1024].map((k) => k * 1024)
export const MAX_SEARCH_MEMBERS = 6

export interface MemberMd extends MdInfo {
  /** Partition number on the member that holds this superblock, or null for the whole member. */
  partition: number | null
  /** Byte offset of that partition on the member (0 for the whole member). */
  base: number
}

export interface MemberProbe {
  index: number
  path: string
  size: number
  md: MemberMd[]
}

export interface Candidate {
  config: RaidConfig
  description: string
  source: 'md' | 'search'
  score: number
  evidence: string[]
  /** Size of the assembled array in bytes. */
  size: number
}

export interface DetectOptions {
  /** Number of members that are missing (0, or 1 for RAID 5). */
  missing?: number
  levels?: RaidLevel[]
  chunks?: number[]
  /** Extra data offsets (bytes, same for every member) to try besides 0 and the md ones. */
  extraOffsets?: number[]
  maxResults?: number
  signal?: AbortSignal
  onProgress?(done: number, total: number): void
}

export interface DetectResult {
  members: MemberProbe[]
  candidates: Candidate[]
  notes: string[]
  cancelled: boolean
}

/** Detection makes many small reads of the same metadata areas, so each member gets a block cache. */
export function cachedDevice(dev: BlockDevice): BlockDevice {
  const c = new CachedReader(dev, 64 * 1024, 512)
  return { path: dev.path, size: dev.size, read: (o, l) => c.read(o, l), close: async () => {} }
}

export async function probeMember(dev: BlockDevice, index: number): Promise<MemberProbe> {
  const md: MemberMd[] = (await readMdSuperblocks(dev)).map((m) => ({ ...m, partition: null, base: 0 }))
  // NAS disks usually hold md members inside partitions (system, swap, data).
  const layout = await readLayout(dev)
  for (const p of layout.partitions) {
    for (const m of await readMdSuperblocks(new SliceDevice(dev, p.offset, p.size))) {
      md.push({ ...m, partition: p.index, base: p.offset, at: m.at + p.offset, dataOffset: m.dataOffset + p.offset })
    }
  }
  return { index, path: dev.path, size: dev.size, md }
}

const MD_LEVEL: Record<number, RaidLevel> = { [-1]: 'jbod', 0: 'raid0', 1: 'raid1', 5: 'raid5', 6: 'raid6', 10: 'raid10' }

/** md RAID 10 layout word: near copies in bits 0-7, far copies in bits 8-15, bit 16 the "offset" variant. */
export function decodeRaid10Layout(layout: number): { near: number; far: number; offset: boolean } {
  return { near: layout & 0xff, far: (layout >> 8) & 0xff, offset: (layout & 0x10000) !== 0 }
}

function mdCandidates(probes: MemberProbe[], notes: string[]): { config: RaidConfig; evidence: string[] }[] {
  const groups = new Map<string, { member: number; md: MemberMd }[]>()
  for (const p of probes) for (const md of p.md) groups.set(md.uuid, [...(groups.get(md.uuid) ?? []), { member: p.index, md }])
  const out: { config: RaidConfig; evidence: string[] }[] = []
  for (const [uuid, list] of groups) {
    const first = list[0]!.md
    const label = `md array ${first.name ? `"${first.name}" ` : ''}(${uuid})`
    const level = MD_LEVEL[first.level]
    if (!level) {
      notes.push(`${label} is ${mdLevelName(first.level)}, which is not supported yet. Enter parameters by hand only if you know it is equivalent.`)
      continue
    }
    if ((level === 'raid5' || level === 'raid6') && !MD_LAYOUT[first.layout]) {
      notes.push(`${label} uses ${level === 'raid5' ? 'RAID 5' : 'RAID 6'} layout ${first.layout}, which is not supported.`)
      continue
    }
    let copies: number | undefined
    if (level === 'raid10') {
      const g = decodeRaid10Layout(first.layout)
      if (g.far !== 1 || g.offset || g.near < 2) {
        const kind = g.offset ? `offset o${g.far}` : g.far !== 1 ? `far f${g.far}` : `near n${g.near}`
        notes.push(`${label} is RAID 10 with the ${kind} layout (0x${first.layout.toString(16)}). Only the near layout (n2, n3, ...) is supported.`)
        continue
      }
      copies = g.near
    }
    const evidence = [`${label}: md ${first.version} superblock on ${list.length} member(s) says ${mdLevelName(first.level)}, ${first.raidDisks} devices`]
    const order: number[] = Array(first.raidDisks).fill(-1)
    const maxEvents = Math.max(...list.map((x) => x.md.events))
    for (const { member, md } of list) {
      if (md.checksumOk === false) evidence.push(`member #${member + 1}: superblock checksum is wrong`)
      if (md.role === null) {
        evidence.push(`member #${member + 1} is a spare or marked faulty`)
        continue
      }
      if (md.events < maxEvents) evidence.push(`member #${member + 1} is out of date (events ${md.events} < ${maxEvents}); it dropped out of the array earlier`)
      if (md.role >= order.length) {
        evidence.push(`member #${member + 1} claims role ${md.role}, beyond ${order.length} devices`)
        continue
      }
      const prev = order[md.role]!
      if (prev >= 0) {
        evidence.push(`members #${prev + 1} and #${member + 1} both claim role ${md.role}`)
        if (list.find((x) => x.member === prev)!.md.events >= md.events) continue
      }
      order[md.role] = member
    }
    const missing = order.filter((m) => m < 0).length
    if (missing) evidence.push(`${missing} member(s) of this array are not among the images`)
    const offsets = probes.map((p) => list.find((x) => x.member === p.index)?.md.dataOffset ?? 0)
    const lengths = probes.map((p) => list.find((x) => x.member === p.index)?.md.dataSize)
    out.push({ config: { level, order, chunk: first.chunk || 65536, layout: MD_LAYOUT[first.layout] ?? 'left-symmetric', offsets, lengths, ...(copies ? { copies } : {}) }, evidence })
  }
  return out
}

function* permutations(items: number[]): Generator<number[]> {
  if (items.length <= 1) {
    yield [...items]
    return
  }
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)]
    for (const p of permutations(rest)) yield [items[i]!, ...p]
  }
}

interface Consistency {
  checked: number
  parityOk: number
  mirrorOk: number
}

/** Samples the members at the same data positions: RAID 5 stripes XOR to zero, RAID 1 copies are equal. */
async function consistency(devs: BlockDevice[], offsets: number[], samples = 48): Promise<Consistency> {
  const usable = Math.min(...devs.map((d, i) => d.size - offsets[i]!))
  const res: Consistency = { checked: 0, parityOk: 0, mirrorOk: 0 }
  if (usable < 8192 || devs.length < 2) return res
  for (let s = 0; s < samples; s++) {
    const at = Math.floor((s * (usable - 4096)) / samples / 4096) * 4096
    const blocks = await Promise.all(devs.map((d, i) => d.read(offsets[i]! + at, 4096)))
    if (blocks.some((b) => b.length !== 4096)) continue
    if (blocks.every((b) => !b.some((x) => x !== 0))) continue // all-zero stripes prove nothing
    res.checked++
    if (blocks.every((b) => b.equals(blocks[0]!))) res.mirrorOk++
    const x = Buffer.alloc(4096)
    for (const b of blocks) for (let i = 0; i < 4096; i++) x[i]! ^= b[i]!
    if (!x.some((v) => v !== 0)) res.parityOk++
  }
  return res
}

/** Cheap first look: does the assembled volume start with anything recognisable? */
async function quickLook(dev: BlockDevice): Promise<boolean> {
  const b = await dev.read(0, 2048)
  if (b.length < 2048) return false
  if (detectFsFromBoot(b.subarray(0, 512)) || parseExtSuperblock(b.subarray(1024, 2048)) || isLvm(b)) return true
  if (b[510] === 0x55 && b[511] === 0xaa) return true
  const bt = await dev.read(0x10040, 8)
  return bt.toString('latin1') === '_BHRfS_M'
}

/** Small preferences that only break ties between equally good candidates (md defaults first). */
function prior(c: RaidConfig): number {
  let p = 0
  if (c.level === 'raid5' && c.layout === 'left-symmetric') p += 0.3
  if (c.chunk === 65536 || c.chunk === 524288) p += 0.2
  if (c.order.every((m, i) => m === i || m < 0)) p += 0.1
  return p
}

const yieldNow = () => new Promise<void>((r) => setImmediate(r))

export async function detectArrays(rawMembers: BlockDevice[], opts: DetectOptions = {}): Promise<DetectResult> {
  const missing = opts.missing ?? 0
  if (missing !== 0 && missing !== 1) throw new Error('Only one missing member can be rebuilt')
  if (!rawMembers.length) throw new Error('Add the member images first')
  const members = rawMembers.map(cachedDevice)
  const notes: string[] = []
  const probes: MemberProbe[] = []
  for (let i = 0; i < members.length; i++) probes.push(await probeMember(members[i]!, i))
  const candidates: Candidate[] = []

  const evaluate = async (dev: RaidDevice, source: Candidate['source'], base: number, evidence: string[]) => {
    const config = dev.config
    const ev = await scoreVolume(dev)
    candidates.push({ config, description: describeConfig(config), source, score: base + ev.score + prior(config), evidence: [...evidence, ...ev.evidence], size: dev.size })
  }

  for (const md of mdCandidates(probes, notes)) {
    let dev: RaidDevice
    try {
      dev = new RaidDevice(members, md.config)
    } catch (e) {
      // An md array that can't be assembled (too many members missing) is still worth telling the user about.
      notes.push(`${md.evidence[0]}, but it can't be assembled: ${(e as Error).message}`)
      continue
    }
    await evaluate(dev, 'md', 100, md.evidence)
  }

  const n = members.length
  if (n > MAX_SEARCH_MEMBERS) {
    notes.push(`Auto-detect tries every member order for up to ${MAX_SEARCH_MEMBERS} members. With ${n} members, enter the parameters by hand.`)
  } else {
    const offsetSets: number[][] = [Array(n).fill(0)]
    for (const o of opts.extraOffsets ?? []) offsetSets.push(Array(n).fill(o))
    // When every member carries an md superblock, also search with their data offsets (roles may be wrong).
    if (probes.every((p) => p.md.length)) offsetSets.push(probes.map((p) => p.md[0]!.dataOffset))
    const uniqueOffsets = [...new Map(offsetSets.map((o) => [o.join(','), o])).values()]
    const levels = opts.levels ?? ['raid0', 'raid1', 'raid5', 'jbod']
    const chunks = opts.chunks ?? CHUNK_SIZES
    const slots = n + missing
    const ids = [...Array(n).keys(), ...(missing ? [-1] : [])]
    const perms = [...permutations(ids)]
    const jobs: { config: RaidConfig; extra: number; evidence: string[] }[] = []
    for (const offsets of uniqueOffsets) {
      if (offsets.some((o, i) => o >= members[i]!.size)) continue
      const cons = missing ? null : await consistency(members, offsets)
      const tag = offsets.every((o) => o === offsets[0]) ? `data offset ${offsets[0]}` : `data offsets ${offsets.join('/')}`
      const parityEv: string[] = []
      let p5 = 0
      let p0 = 0
      let p1 = 0
      if (cons && cons.checked >= 4) {
        const parity = cons.parityOk / cons.checked
        const mirror = cons.mirrorOk / cons.checked
        if (mirror > 0.95) {
          p1 = 30
          p0 = -20
          parityEv.push(`members are identical at ${cons.mirrorOk} of ${cons.checked} sampled places (${tag})`)
        } else {
          p1 = -50
          if (parity > 0.95 && n >= 3) {
            p5 = 30
            p0 = -20
            parityEv.push(`RAID 5 parity is consistent at ${cons.parityOk} of ${cons.checked} sampled stripes (${tag})`)
          } else {
            p5 = -30
            parityEv.push(`RAID 5 parity does not add up (${cons.parityOk} of ${cons.checked} sampled stripes, ${tag})`)
          }
        }
      }
      if (levels.includes('raid1')) {
        const order = [...Array(n).keys()]
        jobs.push({ config: { level: 'raid1', order, chunk: 65536, layout: 'left-symmetric', offsets }, extra: p1, evidence: parityEv })
      }
      for (const order of perms) {
        if (!missing && levels.includes('jbod')) jobs.push({ config: { level: 'jbod', order, chunk: 65536, layout: 'left-symmetric', offsets }, extra: p0, evidence: parityEv })
        for (const chunk of chunks) {
          if (!missing && levels.includes('raid0') && n >= 2) jobs.push({ config: { level: 'raid0', order, chunk, layout: 'left-symmetric', offsets }, extra: p0, evidence: parityEv })
          if (levels.includes('raid5') && slots >= 3) {
            for (const layout of RAID5_LAYOUTS) jobs.push({ config: { level: 'raid5', order, chunk, layout, offsets }, extra: p5, evidence: parityEv })
          }
        }
      }
    }
    let done = 0
    for (const job of jobs) {
      if (opts.signal?.aborted) return finish(true)
      if (++done % 64 === 0) {
        opts.onProgress?.(done, jobs.length)
        await yieldNow()
      }
      const dev = new RaidDevice(members, job.config)
      if (dev.size === 0 || !(await quickLook(dev))) continue
      await evaluate(dev, 'search', job.extra, job.evidence)
    }
    opts.onProgress?.(jobs.length, jobs.length)
  }
  return finish(false)

  function finish(cancelled: boolean): DetectResult {
    candidates.sort((a, b) => b.score - a.score)
    const counts = new Map<number, number>()
    for (const c of candidates) counts.set(Math.floor(c.score), (counts.get(Math.floor(c.score)) ?? 0) + 1)
    const top = candidates.slice(0, opts.maxResults ?? 20)
    // Same evidence from different configs means detection can't tell them apart: say so.
    for (const c of top) {
      const ties = counts.get(Math.floor(c.score))! - 1
      if (ties) c.evidence.push(`${ties} other configuration(s) fit equally well; check the files before trusting this one`)
    }
    if (!candidates.length) notes.push('No configuration produced a recognisable volume. Check that the images are complete, try marking a member as missing, or enter the parameters by hand.')
    return { members: probes, candidates: top, notes, cancelled }
  }
}
