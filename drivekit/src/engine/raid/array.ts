// Virtual RAID arrays assembled from member images. Read-only: they implement BlockDevice and
// only ever read from the members.
//
// RAID 5 layouts follow Linux md (drivers/md/raid5.c, raid5_compute_sector). With n slots and
// d = n - 1 data chunks per stripe, chunk k lives in stripe s = floor(k / d) at data index i = k % d:
//   left-asymmetric:  parity = d - s % n,  disk = i < parity ? i : i + 1
//   right-asymmetric: parity = s % n,      disk = i < parity ? i : i + 1
//   left-symmetric:   parity = d - s % n,  disk = (parity + 1 + i) % n   (md default)
//   right-symmetric:  parity = s % n,      disk = (parity + 1 + i) % n
//
// RAID 6 (same function, level 6) with d = n - 2 data chunks per stripe, P on slot p and Q on slot q:
//   left-asymmetric:  p = n - 1 - s % n; if p = n - 1: q = 0, disk = i + 1; else q = p + 1, disk = i < p ? i : i + 2
//   right-asymmetric: p = s % n, then q and disk as for left-asymmetric
//   left-symmetric:   p = n - 1 - s % n, q = (p + 1) % n, disk = (p + 2 + i) % n   (md default)
//   right-symmetric:  p = s % n,         q = (p + 1) % n, disk = (p + 2 + i) % n
// Q's coefficient for a data slot is its position counting from the slot after Q (raid6_d0 and
// raid6_next_disk): z = (slot - q - 1) mod n. For the asymmetric layouts that is not the data index i.
//
// RAID 10 is md's "near" layout with c copies (drivers/md/raid10.c, far copies 1, no offset): chunk k
// is written c times, at device positions k*c .. k*c + c - 1 counted row by row across the n slots.
// With an even n and c = 2 that is plain striped mirrors: slots 1+2, 3+4, ... are mirror pairs.

import { checkRange, type BlockDevice } from '../device'
import { gfInv, gfMulXor, gfPow2, gfScale } from './gf256'

export type RaidLevel = 'raid0' | 'raid1' | 'raid5' | 'raid6' | 'raid10' | 'jbod'
export type Raid5Layout = 'left-asymmetric' | 'right-asymmetric' | 'left-symmetric' | 'right-symmetric'

export const RAID_LEVELS: RaidLevel[] = ['raid0', 'raid1', 'raid5', 'raid6', 'raid10', 'jbod']
export const RAID5_LAYOUTS: Raid5Layout[] = ['left-symmetric', 'left-asymmetric', 'right-symmetric', 'right-asymmetric']
/** md layout numbers (ALGORITHM_*). */
export const MD_LAYOUT: Record<number, Raid5Layout> = { 0: 'left-asymmetric', 1: 'right-asymmetric', 2: 'left-symmetric', 3: 'right-symmetric' }

export interface RaidConfig {
  level: RaidLevel
  /** Slot -> member index; -1 marks a missing member. Slot order is the array's disk order. */
  order: number[]
  /** Chunk (stripe unit) size in bytes. Ignored for RAID 1 and JBOD. */
  chunk: number
  /** RAID 5 and RAID 6. */
  layout: Raid5Layout
  /** RAID 10 only: near copies of each chunk (md "n2" is 2). */
  copies?: number
  /** Per member index: byte offset where that member's array data starts (partition start + md data offset). */
  offsets: number[]
  /** Per member index: usable data bytes after the offset. Default: the rest of the member. */
  lengths?: (number | undefined)[]
}

export function levelName(l: RaidLevel): string {
  return l === 'jbod' ? 'JBOD / linear' : `RAID ${l.slice(4)}`
}

function isStriped(l: RaidLevel): boolean {
  return l === 'raid0' || l === 'raid5' || l === 'raid6' || l === 'raid10'
}

export function describeConfig(c: RaidConfig): string {
  const order = c.order.map((m) => (m < 0 ? 'missing' : `#${m + 1}`)).join(', ')
  const parts = [levelName(c.level), `order ${order}`]
  if (isStriped(c.level)) parts.push(`chunk ${c.chunk / 1024} KiB`)
  if (c.level === 'raid5' || c.level === 'raid6') parts.push(c.layout)
  if (c.level === 'raid10') parts.push(`near, ${c.copies} copies`)
  const offs = [...new Set(c.order.filter((m) => m >= 0).map((m) => c.offsets[m]))]
  parts.push(`data offset ${offs.join('/')} B`)
  return parts.join(', ')
}

/** Where byte `pos` of a RAID 5 array lives: slot, byte offset inside the member's data area, and bytes left in the chunk. */
export function raid5Map(pos: number, slots: number, chunk: number, layout: Raid5Layout): { slot: number; parity: number; at: number; left: number } {
  const d = slots - 1
  const k = Math.floor(pos / chunk)
  const within = pos - k * chunk
  const s = Math.floor(k / d)
  const i = k % d
  const leftHand = layout === 'left-asymmetric' || layout === 'left-symmetric'
  const parity = leftHand ? d - (s % slots) : s % slots
  const symmetric = layout === 'left-symmetric' || layout === 'right-symmetric'
  const slot = symmetric ? (parity + 1 + i) % slots : i < parity ? i : i + 1
  return { slot, parity, at: s * chunk + within, left: chunk - within }
}

/** Where byte `pos` of a RAID 6 array lives: data slot, P and Q slots, byte offset in the member's data area, bytes left in the chunk. */
export function raid6Map(pos: number, slots: number, chunk: number, layout: Raid5Layout): { slot: number; p: number; q: number; at: number; left: number } {
  const n = slots
  const k = Math.floor(pos / chunk)
  const within = pos - k * chunk
  const s = Math.floor(k / (n - 2))
  const i = k % (n - 2)
  const p = layout === 'left-asymmetric' || layout === 'left-symmetric' ? n - 1 - (s % n) : s % n
  let q: number
  let slot: number
  if (layout === 'left-symmetric' || layout === 'right-symmetric') {
    q = (p + 1) % n
    slot = (p + 2 + i) % n
  } else if (p === n - 1) {
    q = 0
    slot = i + 1
  } else {
    q = p + 1
    slot = i < p ? i : i + 2
  }
  return { slot, p, q, at: s * chunk + within, left: chunk - within }
}

/** Q syndrome coefficient index of data slot `slot` in a stripe whose Q is on slot `q`. */
export function raid6Coeff(slot: number, q: number, slots: number): number {
  return (slot - q - 1 + slots) % slots
}

/** Slots holding the copies of RAID 10 chunk `k` (md near layout), and the chunk row of each on its member. */
export function raid10Copies(k: number, slots: number, copies: number): { slot: number; row: number }[] {
  const out: { slot: number; row: number }[] = []
  for (let j = 0; j < copies; j++) {
    const c = k * copies + j
    out.push({ slot: c % slots, row: Math.floor(c / slots) })
  }
  return out
}

function memberLen(c: RaidConfig, members: (BlockDevice | null)[], m: number): number {
  const dev = members[m]
  if (!dev) throw new Error(`Member #${m + 1} is not open`)
  const off = c.offsets[m]
  if (off === undefined) throw new Error(`No data offset for member #${m + 1}`)
  const avail = Math.max(0, dev.size - off)
  const want = c.lengths?.[m]
  return want === undefined ? avail : Math.min(want, avail)
}

export class RaidDevice implements BlockDevice {
  readonly path: string
  readonly size: number
  readonly config: RaidConfig
  private members: (BlockDevice | null)[]
  /** JBOD: cumulative end of each slot. */
  private ends: number[] = []

  constructor(members: (BlockDevice | null)[], config: RaidConfig) {
    this.members = members
    this.config = config
    const c = config
    const present = c.order.filter((m) => m >= 0)
    const missing = c.order.length - present.length
    if (c.order.length < 1) throw new Error('The array needs at least one member')
    if (new Set(present).size !== present.length) throw new Error('A member is used twice in the order')
    for (const m of present) if (!members[m]) throw new Error(`Member #${m + 1} is not open`)
    if (c.level === 'raid5') {
      if (c.order.length < 3) throw new Error('RAID 5 needs at least 3 members')
      if (missing > 1) throw new Error('RAID 5 can rebuild only one missing member')
    } else if (c.level === 'raid6') {
      if (c.order.length < 4) throw new Error('RAID 6 needs at least 4 members')
      if (missing > 2) throw new Error('RAID 6 can rebuild at most two missing members')
    } else if (c.level === 'raid10') {
      const n = c.order.length
      const copies = c.copies
      if (copies === undefined || !Number.isSafeInteger(copies) || copies < 2 || copies > n) throw new Error(`RAID 10 needs 2 to ${n} copies per chunk, got ${String(copies)}`)
      // The placement repeats every n chunks, so checking those finds any chunk whose copies are all gone.
      for (let k = 0; k < n; k++) {
        const where = raid10Copies(k, n, copies).map((x) => x.slot)
        if (where.every((s) => c.order[s]! < 0)) throw new Error(`RAID 10 has lost every copy of some data: positions ${where.map((s) => s + 1).join(' and ')} are all missing`)
      }
    } else if (c.level === 'raid1') {
      if (present.length === 0) throw new Error('RAID 1 needs at least one member')
    } else if (missing > 0) {
      throw new Error(`${levelName(c.level)} has no redundancy, so every member is needed`)
    }
    if (isStriped(c.level)) {
      if (!Number.isSafeInteger(c.chunk) || c.chunk < 512 || (c.chunk & (c.chunk - 1)) !== 0) throw new Error(`Invalid chunk size ${c.chunk}`)
    }
    if (c.level === 'jbod') {
      let end = 0
      for (const m of c.order) this.ends.push((end += memberLen(c, members, m)))
      this.size = end
    } else {
      const min = Math.min(...present.map((m) => memberLen(c, members, m)))
      const chunks = Math.floor(min / c.chunk)
      const n = c.order.length
      if (c.level === 'raid1') this.size = min
      // raid10_size: member chunks * devices / copies, rounded down to whole chunks.
      else if (c.level === 'raid10') this.size = Math.floor((chunks * n) / c.copies!) * c.chunk
      // Only whole chunks are striped; md ignores a trailing partial chunk.
      else this.size = chunks * c.chunk * (c.level === 'raid0' ? n : c.level === 'raid5' ? n - 1 : n - 2)
    }
    this.path = `${c.level}:${present.map((m) => members[m]!.path).join('+')}`
  }

  private async readMember(m: number, at: number, len: number): Promise<Buffer> {
    const dev = this.members[m]!
    const pos = this.config.offsets[m]! + at
    const b = await dev.read(pos, len)
    if (b.length !== len) throw new Error(`Member #${m + 1} (${dev.path}) ended early: needed ${len} bytes at ${pos}, got ${b.length}`)
    return b
  }

  /** Reads a slot of a RAID 5 stripe; a missing slot is rebuilt as the XOR of all the others. */
  private async readSlot5(slot: number, at: number, len: number): Promise<Buffer> {
    const m = this.config.order[slot]!
    if (m >= 0) return this.readMember(m, at, len)
    const out = Buffer.alloc(len)
    for (let s = 0; s < this.config.order.length; s++) {
      if (s === slot) continue
      const b = await this.readMember(this.config.order[s]!, at, len)
      for (let i = 0; i < len; i++) out[i]! ^= b[i]!
    }
    return out
  }

  /**
   * Reads data slot `slot` of a RAID 6 stripe (P on `p`, Q on `q`). A missing slot is rebuilt from P when
   * P and every other data slot are there, from Q when P is lost too, or from P and Q together when two
   * data slots are lost: the algebra of the kernel's raid6_datap_recov and raid6_2data_recov.
   */
  private async readSlot6(slot: number, p: number, q: number, at: number, len: number): Promise<Buffer> {
    const order = this.config.order
    const n = order.length
    if (order[slot]! >= 0) return this.readMember(order[slot]!, at, len)
    const data = [...Array(n).keys()].filter((s) => s !== p && s !== q)
    const lost = data.filter((s) => s !== slot && order[s]! < 0)
    const pOk = order[p]! >= 0
    if (!lost.length && pOk) {
      const out = Buffer.from(await this.readMember(order[p]!, at, len))
      for (const s of data) {
        if (s === slot) continue
        const b = await this.readMember(order[s]!, at, len)
        for (let i = 0; i < len; i++) out[i]! ^= b[i]!
      }
      return out
    }
    if (order[q]! < 0 || lost.length > 1 || (lost.length && !pOk)) throw new Error('RAID 6 can rebuild at most two missing members')
    // Qx = Q + sum of g^z D_z over the data slots that are there; Px likewise without coefficients.
    const qx = Buffer.from(await this.readMember(order[q]!, at, len))
    const px = pOk ? Buffer.from(await this.readMember(order[p]!, at, len)) : null
    for (const s of data) {
      if (s === slot || lost.includes(s)) continue
      const b = await this.readMember(order[s]!, at, len)
      gfMulXor(qx, b, gfPow2(raid6Coeff(s, q, n)))
      if (px) for (let i = 0; i < len; i++) px[i]! ^= b[i]!
    }
    const gx = gfPow2(raid6Coeff(slot, q, n))
    if (!px) {
      // Data and P lost: D_x = Qx / g^x.
      gfScale(qx, gfInv(gx))
      return qx
    }
    // Two data slots lost: D_x + D_y = Px and g^x D_x + g^y D_y = Qx, so D_x = (g^y Px + Qx) / (g^x + g^y).
    const gy = gfPow2(raid6Coeff(lost[0]!, q, n))
    gfMulXor(qx, px, gy)
    gfScale(qx, gfInv(gx ^ gy))
    return qx
  }

  /** Reads from RAID 10 chunk `k`, using the first copy whose member is there. */
  private async readChunk10(k: number, within: number, len: number): Promise<Buffer> {
    const c = this.config
    for (const { slot, row } of raid10Copies(k, c.order.length, c.copies!)) {
      const m = c.order[slot]!
      if (m >= 0) return this.readMember(m, row * c.chunk + within, len)
    }
    // The constructor refuses arrays that lose a chunk, so getting here is a bug, not bad input.
    throw new Error(`RAID 10 chunk ${k} has no copy on any member`)
  }

  async read(offset: number, length: number): Promise<Buffer> {
    checkRange(offset, length)
    const end = Math.min(offset + length, this.size)
    if (end <= offset) return Buffer.alloc(0)
    const c = this.config
    if (c.level === 'raid1') return this.readMember(c.order.find((x) => x >= 0)!, offset, end - offset)
    const out = Buffer.allocUnsafe(end - offset)
    let pos = offset
    while (pos < end) {
      let piece: Buffer
      if (c.level === 'jbod') {
        const slot = this.ends.findIndex((e) => e > pos)
        const start = slot === 0 ? 0 : this.ends[slot - 1]!
        piece = await this.readMember(c.order[slot]!, pos - start, Math.min(end, this.ends[slot]!) - pos)
      } else if (c.level === 'raid0') {
        const n = c.order.length
        const k = Math.floor(pos / c.chunk)
        const within = pos - k * c.chunk
        piece = await this.readMember(c.order[k % n]!, Math.floor(k / n) * c.chunk + within, Math.min(end - pos, c.chunk - within))
      } else if (c.level === 'raid10') {
        const k = Math.floor(pos / c.chunk)
        const within = pos - k * c.chunk
        piece = await this.readChunk10(k, within, Math.min(end - pos, c.chunk - within))
      } else if (c.level === 'raid6') {
        const loc = raid6Map(pos, c.order.length, c.chunk, c.layout)
        piece = await this.readSlot6(loc.slot, loc.p, loc.q, loc.at, Math.min(end - pos, loc.left))
      } else {
        const loc = raid5Map(pos, c.order.length, c.chunk, c.layout)
        piece = await this.readSlot5(loc.slot, loc.at, Math.min(end - pos, loc.left))
      }
      piece.copy(out, pos - offset)
      pos += piece.length
    }
    return out
  }

  /** Members belong to the caller, so closing the array leaves them open. */
  async close(): Promise<void> {}
}

const MAX_MEMBERS = 32

function int(v: unknown, what: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new Error(`Invalid ${what}: ${String(v)}`)
  return v
}

/** Checks a config that came from the UI against the open members. Throws a readable error for anything off. */
export function validateConfig(raw: unknown, memberSizes: number[]): RaidConfig {
  if (!raw || typeof raw !== 'object') throw new Error('Missing RAID parameters')
  const r = raw as Record<string, unknown>
  const level = r.level as RaidLevel
  if (!RAID_LEVELS.includes(level)) throw new Error(`Unknown RAID level ${String(r.level)}`)
  const layout = (r.layout ?? 'left-symmetric') as Raid5Layout
  if (!RAID5_LAYOUTS.includes(layout)) throw new Error(`Unknown RAID 5 / RAID 6 layout ${String(r.layout)}`)
  const n = memberSizes.length
  if (!Array.isArray(r.order) || r.order.length < 1 || r.order.length > MAX_MEMBERS) throw new Error('Invalid member order')
  const order = r.order.map((m, i) => int(m, `member for slot ${i + 1}`, -1, n - 1))
  const chunk = isStriped(level) ? int(r.chunk, 'chunk size', 512, 64 * 1024 * 1024) : 65536
  if ((chunk & (chunk - 1)) !== 0) throw new Error(`Chunk size must be a power of two, got ${chunk}`)
  if (!Array.isArray(r.offsets) || r.offsets.length !== n) throw new Error('Give a data offset for every member')
  const offsets = r.offsets.map((o, m) => {
    const v = int(o, `data offset of member #${m + 1}`, 0, memberSizes[m]!)
    if (v % 512 !== 0) throw new Error(`Data offset of member #${m + 1} must be a multiple of 512 bytes`)
    return v
  })
  let lengths: (number | undefined)[] | undefined
  if (r.lengths !== undefined) {
    if (!Array.isArray(r.lengths) || r.lengths.length !== n) throw new Error('Invalid member lengths')
    lengths = r.lengths.map((l, m) => (l === null || l === undefined ? undefined : int(l, `length of member #${m + 1}`, 0)))
  }
  const copies = level === 'raid10' ? { copies: int(r.copies, 'number of RAID 10 copies', 2, order.length) } : {}
  return { level, order, chunk, layout, offsets, ...copies, ...(lengths ? { lengths } : {}) }
}
