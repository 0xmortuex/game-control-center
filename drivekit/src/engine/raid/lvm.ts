// Linux LVM2 reader, read-only: physical volume labels, the text metadata in the metadata area, and
// logical volumes with linear and striped segments exposed as BlockDevices.
//
// On-disk format (lib/format_text/layout.h, lib/label/label.h in the LVM2 sources):
//   label_header in one of the first four sectors: "LABELONE", sector_xl u64, crc_xl u32 (over bytes
//     20..511 of the sector), offset_xl u32 (to pv_header), type "LVM2 001".
//   pv_header: pv_uuid[32], device_size_xl u64, then {offset u64, size u64} data areas ending in a zero
//     entry, then metadata areas ending in a zero entry. Offsets are bytes from the start of the PV.
//   mda_header (512 bytes at the metadata area start): checksum_xl u32 (over bytes 4..511), magic[16],
//     version u32, start u64, size u64, raw_locn {offset u64, size u64, checksum u32, flags u32} list.
//     raw_locn[0] is the current metadata text, offset relative to the area; it wraps to byte 512 of the area.
//   Checksums are CRC-32 (reflected, 0xedb88320) started at 0xf597a6cf with no final inversion.
// The text format: `key = value`, `name { ... }` sections, "strings", numbers, [lists], # comments.

import { checkRange, type BlockDevice } from '../device'

export class LvmError extends Error {}

export const LVM_INITIAL_CRC = 0xf597a6cf
const MDA_MAGIC = ' LVM2 x[5A%r0N*>'
const MDA_HEADER_SIZE = 512
/** Metadata text larger than this is damage or hostile; real metadata is a few KiB to a few hundred. */
export const MAX_METADATA = 16 * 1024 * 1024
const MAX_DEPTH = 32
const MAX_SEGMENTS = 100000

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()

export function lvmCrc(b: Buffer, initial = LVM_INITIAL_CRC): number {
  let c = initial >>> 0
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]!) & 0xff]! ^ (c >>> 8)
  return c >>> 0
}

function u64(b: Buffer, o: number, what: string): number {
  const v = b.readBigUInt64LE(o)
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new LvmError(`LVM ${what} is too large`)
  return Number(v)
}

// ------------------------------------------------------------------ label

export interface Area {
  offset: number
  size: number
}

export interface PvLabel {
  /** Sector (0-3) holding the label. */
  sector: number
  /** 32-character PV UUID without dashes. */
  uuid: string
  deviceSize: number
  dataAreas: Area[]
  metadataAreas: Area[]
}

/** Parses the PV label in the first 2 KiB of a device. Null when there is none; throws when one is there but damaged. */
export function parsePvLabel(head: Buffer): PvLabel | null {
  for (let s = 0; s < 4; s++) {
    const sec = head.subarray(s * 512, s * 512 + 512)
    if (sec.length < 512 || sec.toString('latin1', 0, 8) !== 'LABELONE') continue
    if (sec.toString('latin1', 24, 32) !== 'LVM2 001') throw new LvmError(`LVM label in sector ${s} has unknown type "${sec.toString('latin1', 24, 32)}"`)
    if (sec.readUInt32LE(16) !== lvmCrc(sec.subarray(20))) throw new LvmError(`LVM label in sector ${s} has a bad checksum`)
    if (u64(sec, 8, 'label sector') !== s) throw new LvmError(`LVM label in sector ${s} says it belongs in sector ${u64(sec, 8, 'label sector')}`)
    const ph = sec.readUInt32LE(20)
    if (ph < 32 || ph + 40 > 512) throw new LvmError(`LVM label in sector ${s} points its PV header outside the sector`)
    const uuid = sec.toString('latin1', ph, ph + 32)
    if (!/^[0-9A-Za-z!#]{32}$/.test(uuid)) throw new LvmError('LVM PV header has an invalid UUID')
    const deviceSize = u64(sec, ph + 32, 'device size')
    const lists: Area[][] = [[], []]
    let o = ph + 40
    for (const list of lists) {
      for (;;) {
        if (o + 16 > 512) throw new LvmError('LVM PV header area list runs off the end of the label sector')
        const offset = u64(sec, o, 'area offset')
        const size = u64(sec, o + 8, 'area size')
        o += 16
        if (offset === 0) break
        list.push({ offset, size })
      }
    }
    return { sector: s, uuid, deviceSize, dataAreas: lists[0]!, metadataAreas: lists[1]! }
  }
  return null
}

// ------------------------------------------------------------------ metadata area

async function readExact(dev: BlockDevice, at: number, len: number, what: string): Promise<Buffer> {
  const b = await dev.read(at, len)
  if (b.length !== len) throw new LvmError(`${what} at byte ${at} is past the end of ${dev.path}`)
  return b
}

/**
 * Reads the current metadata text from one metadata area. Null when the area holds no metadata or
 * is marked ignored (pvchange --metadataignore). Throws on damage.
 */
export async function readMetadataText(dev: BlockDevice, area: Area): Promise<string | null> {
  if (area.size < MDA_HEADER_SIZE * 2) throw new LvmError(`LVM metadata area at byte ${area.offset} is only ${area.size} bytes`)
  const h = await readExact(dev, area.offset, MDA_HEADER_SIZE, 'LVM metadata area header')
  if (h.toString('latin1', 4, 20) !== MDA_MAGIC) throw new LvmError(`No LVM metadata area header at byte ${area.offset}`)
  if (h.readUInt32LE(0) !== lvmCrc(h.subarray(4))) throw new LvmError(`LVM metadata area header at byte ${area.offset} has a bad checksum`)
  if (h.readUInt32LE(20) !== 1) throw new LvmError(`LVM metadata area version ${h.readUInt32LE(20)} is not supported`)
  if (u64(h, 24, 'metadata area start') !== area.offset) throw new LvmError(`LVM metadata area header at byte ${area.offset} says it starts at ${u64(h, 24, 'metadata area start')}`)
  const mdaSize = u64(h, 32, 'metadata area size')
  if (mdaSize !== area.size) throw new LvmError(`LVM metadata area at byte ${area.offset} is ${area.size} bytes in the PV header but ${mdaSize} in its own header`)
  const offset = u64(h, 40, 'metadata offset')
  const size = u64(h, 48, 'metadata size')
  const checksum = h.readUInt32LE(56)
  const flags = h.readUInt32LE(60)
  if (flags & 1) return null
  if (offset === 0 && size === 0) return null
  if (size > MAX_METADATA) throw new LvmError(`LVM metadata of ${size} bytes is implausibly large`)
  if (offset < MDA_HEADER_SIZE || offset >= mdaSize || size > mdaSize - MDA_HEADER_SIZE) throw new LvmError(`LVM metadata location ${offset}+${size} is outside its ${mdaSize}-byte area`)
  // The text area is a ring after the header: what runs past the end continues at byte 512.
  const first = Math.min(size, mdaSize - offset)
  const a = await readExact(dev, area.offset + offset, first, 'LVM metadata')
  const b = first < size ? await readExact(dev, area.offset + MDA_HEADER_SIZE, size - first, 'LVM metadata') : Buffer.alloc(0)
  if (lvmCrc(b, lvmCrc(a)) !== checksum) throw new LvmError(`LVM metadata text at byte ${area.offset + offset} has a bad checksum`)
  return Buffer.concat([a, b]).toString('utf8').replace(/\0+$/, '')
}

// ------------------------------------------------------------------ text format

export type LvmValue = string | number | LvmValue[] | LvmSection
export type LvmSection = Map<string, LvmValue>

/** Parses LVM text metadata into nested sections. Throws LvmError with the line number on bad syntax. */
export function parseLvmText(text: string): LvmSection {
  let i = 0
  let line = 1
  const fail = (msg: string): never => {
    throw new LvmError(`LVM metadata line ${line}: ${msg}`)
  }
  const skip = () => {
    for (;;) {
      const c = text[i]
      if (c === '\n') {
        line++
        i++
      } else if (c === ' ' || c === '\t' || c === '\r') i++
      else if (c === '#') while (i < text.length && text[i] !== '\n') i++
      else return
    }
  }
  const ident = (): string => {
    const m = /^[A-Za-z0-9_.+\-]+/.exec(text.slice(i, i + 256))
    if (!m) return fail(`expected a name, found ${JSON.stringify(text.slice(i, i + 12))}`)
    i += m[0].length
    return m[0]
  }
  const scalar = (): string | number => {
    if (text[i] === '"') {
      i++
      let s = ''
      for (;;) {
        if (i >= text.length) return fail('unterminated string')
        const c = text[i++]!
        if (c === '"') return s
        if (c === '\n') line++
        s += c === '\\' && i < text.length ? text[i++]! : c
      }
    }
    const m = /^[-+]?[0-9]+(\.[0-9]+)?/.exec(text.slice(i, i + 64))
    if (!m) return fail(`expected a value, found ${JSON.stringify(text.slice(i, i + 12))}`)
    i += m[0].length
    const v = Number(m[0])
    if (!m[1] && !Number.isSafeInteger(v)) return fail(`number ${m[0]} is too large`)
    return v
  }
  const section = (depth: number, top: boolean): LvmSection => {
    if (depth > MAX_DEPTH) return fail('sections nested too deeply')
    const out: LvmSection = new Map()
    for (;;) {
      skip()
      if (i >= text.length) {
        if (!top) fail('missing "}"')
        return out
      }
      if (text[i] === '}') {
        if (top) fail('unexpected "}"')
        i++
        return out
      }
      const key = ident()
      if (out.has(key)) fail(`"${key}" appears twice`)
      skip()
      if (text[i] === '{') {
        i++
        out.set(key, section(depth + 1, false))
      } else if (text[i] === '=') {
        i++
        skip()
        if (text[i] === '[') {
          i++
          const list: LvmValue[] = []
          for (;;) {
            skip()
            if (text[i] === ']') {
              i++
              break
            }
            if (list.length) {
              if (text[i] !== ',') fail('expected "," or "]" in a list')
              i++
              skip()
            }
            list.push(scalar())
          }
          out.set(key, list)
        } else out.set(key, scalar())
      } else fail(`expected "=" or "{" after "${key}"`)
    }
  }
  return section(0, true)
}

// ------------------------------------------------------------------ volume group model

export interface PvMeta {
  /** Name inside the metadata, e.g. "pv0". */
  name: string
  /** UUID without dashes, to match against PV labels. */
  uuid: string
  device: string
  /** Bytes from the start of the PV to its first extent. */
  peStart: number
  peCount: number
}

export interface StripeArea {
  pv: string
  /** First physical extent on that PV. */
  extent: number
}

export interface SegmentMeta {
  /** Byte range of the LV this segment covers. */
  start: number
  length: number
  /** Bytes per stripe chunk; the whole segment for one stripe. */
  stripeSize: number
  stripes: StripeArea[]
}

export interface LvMeta {
  name: string
  id: string
  visible: boolean
  size: number
  /** "linear", "striped", or the unsupported segment type. */
  kind: string
  segments: SegmentMeta[]
  /** Why this LV can't be read, when it can't. */
  unsupported?: string
}

export interface VgMeta {
  name: string
  id: string
  seqno: number
  /** Bytes. */
  extentSize: number
  pvs: PvMeta[]
  lvs: LvMeta[]
}

function sectionOf(s: LvmSection, key: string, where: string): LvmSection {
  const v = s.get(key)
  if (!(v instanceof Map)) throw new LvmError(`LVM metadata: ${where} has no "${key}" section`)
  return v
}

function numOf(s: LvmSection, key: string, where: string, min = 0): number {
  const v = s.get(key)
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) throw new LvmError(`LVM metadata: ${where} has no valid "${key}" (${String(v)})`)
  return v
}

function strOf(s: LvmSection, key: string, where: string): string {
  const v = s.get(key)
  if (typeof v !== 'string') throw new LvmError(`LVM metadata: ${where} has no "${key}" string`)
  return v
}

function sectorsToBytes(n: number, what: string): number {
  const b = n * 512
  if (!Number.isSafeInteger(b)) throw new LvmError(`LVM metadata: ${what} is too large`)
  return b
}

/** Builds the volume group model from parsed metadata. Throws on anything structurally wrong. */
export function vgFromText(text: string): VgMeta {
  const root = parseLvmText(text)
  const vgs = [...root].filter(([, v]) => v instanceof Map)
  if (vgs.length !== 1) throw new LvmError(`LVM metadata should describe one volume group, found ${vgs.length}`)
  const [name, vgv] = vgs[0]!
  const vg = vgv as LvmSection
  const where = `volume group "${name}"`
  const extentSize = sectorsToBytes(numOf(vg, 'extent_size', where, 1), 'extent size')
  const pvs: PvMeta[] = []
  for (const [pvName, pv] of sectionOf(vg, 'physical_volumes', where)) {
    if (!(pv instanceof Map)) throw new LvmError(`LVM metadata: physical volume "${pvName}" is not a section`)
    const w = `physical volume "${pvName}"`
    const dev = pv.get('device')
    pvs.push({ name: pvName, uuid: strOf(pv, 'id', w).replace(/-/g, ''), device: typeof dev === 'string' ? dev : '', peStart: sectorsToBytes(numOf(pv, 'pe_start', w), 'pe_start'), peCount: numOf(pv, 'pe_count', w) })
  }
  const lvs: LvMeta[] = []
  const lvSection = vg.get('logical_volumes')
  if (lvSection !== undefined && !(lvSection instanceof Map)) throw new LvmError('LVM metadata: "logical_volumes" is not a section')
  for (const [lvName, lv] of lvSection ?? new Map<string, LvmValue>()) {
    if (!(lv instanceof Map)) throw new LvmError(`LVM metadata: logical volume "${lvName}" is not a section`)
    lvs.push(lvFromSection(lvName, lv, extentSize, pvs))
  }
  return { name, id: strOf(vg, 'id', where), seqno: numOf(vg, 'seqno', where), extentSize, pvs, lvs }
}

function lvFromSection(name: string, lv: LvmSection, extentSize: number, pvs: PvMeta[]): LvMeta {
  const w = `logical volume "${name}"`
  const status = lv.get('status')
  const visible = Array.isArray(status) && status.includes('VISIBLE')
  const count = numOf(lv, 'segment_count', w, 1)
  if (count > MAX_SEGMENTS) throw new LvmError(`LVM metadata: ${w} claims ${count} segments`)
  const segments: SegmentMeta[] = []
  const kinds = new Set<string>()
  let unsupported: string | undefined
  let nextExtent = 0
  for (let n = 1; n <= count; n++) {
    const sw = `${w} segment ${n}`
    const seg = sectionOf(lv, `segment${n}`, w)
    const startExtent = numOf(seg, 'start_extent', sw)
    const extents = numOf(seg, 'extent_count', sw, 1)
    if (startExtent !== nextExtent) throw new LvmError(`LVM metadata: ${sw} starts at extent ${startExtent}, expected ${nextExtent}`)
    nextExtent += extents
    const type = strOf(seg, 'type', sw)
    if (type !== 'striped') {
      kinds.add(type)
      unsupported ??= `segment type "${type}" is not supported (only linear and striped)`
      continue
    }
    const stripeCount = numOf(seg, 'stripe_count', sw, 1)
    const list = seg.get('stripes')
    if (!Array.isArray(list) || list.length !== stripeCount * 2) throw new LvmError(`LVM metadata: ${sw} should list ${stripeCount} stripe(s)`)
    if (extents % stripeCount !== 0) throw new LvmError(`LVM metadata: ${sw} has ${extents} extents, not a multiple of ${stripeCount} stripes`)
    const perStripe = extents / stripeCount
    const stripes: StripeArea[] = []
    for (let s = 0; s < stripeCount; s++) {
      const pv = list[s * 2]
      const extent = list[s * 2 + 1]
      if (typeof pv !== 'string' || typeof extent !== 'number' || !Number.isSafeInteger(extent) || extent < 0) throw new LvmError(`LVM metadata: ${sw} stripe ${s + 1} is malformed`)
      const meta = pvs.find((p) => p.name === pv)
      if (!meta) throw new LvmError(`LVM metadata: ${sw} uses unknown physical volume "${pv}"`)
      if (extent + perStripe > meta.peCount) throw new LvmError(`LVM metadata: ${sw} runs past the ${meta.peCount} extents of "${pv}"`)
      stripes.push({ pv, extent })
    }
    let stripeSize = perStripe * extentSize
    if (stripeCount > 1) {
      stripeSize = sectorsToBytes(numOf(seg, 'stripe_size', sw, 1), 'stripe size')
      if ((stripeSize & (stripeSize - 1)) !== 0 || extentSize % stripeSize !== 0) throw new LvmError(`LVM metadata: ${sw} has stripe size ${stripeSize}, which does not divide the extent size`)
    }
    kinds.add(stripeCount > 1 ? 'striped' : 'linear')
    segments.push({ start: startExtent * extentSize, length: extents * extentSize, stripeSize, stripes })
  }
  // Checked once for the whole LV: every segment start and length is at most this.
  const size = nextExtent * extentSize
  if (!Number.isSafeInteger(size)) throw new LvmError(`LVM metadata: ${w} is too large`)
  return { name, id: typeof lv.get('id') === 'string' ? (lv.get('id') as string) : '', visible, size, kind: [...kinds].join('+'), segments, ...(unsupported ? { unsupported } : {}) }
}

// ------------------------------------------------------------------ physical and logical volumes

export interface PhysicalVolume {
  dev: BlockDevice
  label: PvLabel
  /** The VG metadata this PV carries; null when it has no metadata area in use (metadatacopies 0). */
  vg: VgMeta | null
}

/** Reads a PV: null when `dev` has no LVM label; throws LvmError when it has one but it or its metadata is damaged. */
export async function openPhysicalVolume(dev: BlockDevice): Promise<PhysicalVolume | null> {
  const label = parsePvLabel(await dev.read(0, 2048))
  if (!label) return null
  let vg: VgMeta | null = null
  for (const area of label.metadataAreas) {
    const text = await readMetadataText(dev, area)
    if (text === null) continue
    const v = vgFromText(text)
    if (!vg || v.seqno > vg.seqno) vg = v
  }
  return { dev, label, vg }
}

interface Piece {
  start: number
  length: number
  stripeSize: number
  /** Per stripe: device and byte offset of the stripe's first extent on it. */
  areas: { dev: BlockDevice; at: number }[]
}

/** A logical volume as a read-only device over its physical volumes. */
export class LogicalVolumeDevice implements BlockDevice {
  readonly path: string
  readonly size: number
  readonly vg: string
  readonly lv: LvMeta
  private pieces: Piece[]

  constructor(vg: VgMeta, lv: LvMeta, pvDevs: Map<string, BlockDevice>) {
    if (lv.unsupported) throw new LvmError(`Logical volume ${vg.name}/${lv.name}: ${lv.unsupported}`)
    this.vg = vg.name
    this.lv = lv
    this.size = lv.size
    this.path = `lvm:${vg.name}/${lv.name}`
    this.pieces = lv.segments.map((s) => ({
      start: s.start,
      length: s.length,
      stripeSize: s.stripeSize,
      areas: s.stripes.map((st) => {
        const dev = pvDevs.get(st.pv)
        if (!dev) throw new LvmError(`Logical volume ${vg.name}/${lv.name} needs physical volume "${st.pv}", which is not among the volumes here`)
        const pv = vg.pvs.find((p) => p.name === st.pv)!
        const at = pv.peStart + st.extent * vg.extentSize
        const need = at + s.length / s.stripes.length
        if (need > dev.size) throw new LvmError(`Logical volume ${vg.name}/${lv.name} needs ${need} bytes of physical volume "${st.pv}", which has only ${dev.size}`)
        return { dev, at }
      })
    }))
  }

  async read(offset: number, length: number): Promise<Buffer> {
    checkRange(offset, length)
    const end = Math.min(offset + length, this.size)
    if (end <= offset) return Buffer.alloc(0)
    const out = Buffer.allocUnsafe(end - offset)
    let pos = offset
    let p = this.pieces.findIndex((x) => x.start + x.length > pos)
    while (pos < end) {
      const piece = this.pieces[p]!
      if (pos >= piece.start + piece.length) {
        p++
        continue
      }
      // dm-stripe: chunk c of the segment is on stripe c % n, at chunk row floor(c / n) of that stripe.
      const rel = pos - piece.start
      const n = piece.areas.length
      const c = Math.floor(rel / piece.stripeSize)
      const within = rel - c * piece.stripeSize
      const area = piece.areas[c % n]!
      const len = Math.min(end - pos, piece.stripeSize - within, piece.start + piece.length - pos)
      const at = area.at + Math.floor(c / n) * piece.stripeSize + within
      const b = await area.dev.read(at, len)
      if (b.length !== len) throw new Error(`${area.dev.path} ended early: needed ${len} bytes at ${at}, got ${b.length}`)
      b.copy(out, pos - offset)
      pos += len
    }
    return out
  }

  /** The physical volumes belong to the caller. */
  async close(): Promise<void> {}
}

export interface LogicalVolumeEntry {
  vg: string
  lv: LvMeta
  /** Null when the LV can't be read; `problem` says why. */
  dev: LogicalVolumeDevice | null
  problem?: string
}

/**
 * Groups PVs into volume groups (newest metadata wins) and opens every visible logical volume.
 * An LV that can't be opened (unsupported segment type, PV not here) is listed with the reason.
 */
export function openLogicalVolumes(pvs: PhysicalVolume[]): LogicalVolumeEntry[] {
  const groups = new Map<string, VgMeta>()
  for (const pv of pvs) {
    if (!pv.vg) continue
    const prev = groups.get(pv.vg.id)
    if (!prev || pv.vg.seqno > prev.seqno) groups.set(pv.vg.id, pv.vg)
  }
  const out: LogicalVolumeEntry[] = []
  for (const vg of groups.values()) {
    const devs = new Map<string, BlockDevice>()
    for (const meta of vg.pvs) {
      const pv = pvs.find((p) => p.label.uuid === meta.uuid)
      if (pv) devs.set(meta.name, pv.dev)
    }
    for (const lv of vg.lvs) {
      if (!lv.visible) continue
      try {
        out.push({ vg: vg.name, lv, dev: new LogicalVolumeDevice(vg, lv, devs) })
      } catch (e) {
        if (!(e instanceof LvmError)) throw e
        out.push({ vg: vg.name, lv, dev: null, problem: e.message })
      }
    }
  }
  return out
}
