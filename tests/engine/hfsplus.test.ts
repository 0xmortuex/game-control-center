import { describe, expect, it } from 'vitest'
import type { FileEntry } from '../../src/shared/types'
import { BufferDevice, SliceDevice } from '../../src/engine/device'
import { readLogical } from '../../src/engine/extents'
import { detectFs, quickScan } from '../../src/engine/fs/detect'
import { readLayout } from '../../src/engine/partitions'
import { FILE_LINK_DIR, HfsBuilder, catalogKey, type HfsBuildOptions } from '../util/hfsplus'
import { pattern } from '../util/images'

function build(o: HfsBuildOptions = {}) {
  const x = new HfsBuilder({ catalogFragments: 12, ...o })
  const bs = x.blockSize
  const readme = Buffer.from('hello from a mac\n')
  const photo = pattern(bs + 300, 1)
  const frag = pattern(bs * 9 + 17, 2)
  const nested = pattern(900, 3)
  const linked = pattern(2000, 4)
  const lost = pattern(bs * 2 + 5, 5)
  const reused = pattern(100, 6)
  const inOld = pattern(333, 7)
  const cut = pattern(bs * 10, 8)

  const photos = x.folder(2, 'Photos')
  const docs = x.folder(2, 'Docs')
  const deep = x.folder(docs, 'Nested')
  const linkDir = x.folder(2, FILE_LINK_DIR)
  const readmeId = x.file(2, 'readme.txt', readme, { mtime: new Date(Date.UTC(2020, 0, 2, 3, 4, 5)) })
  x.file(photos, 'Café.jpg', photo) // stored decomposed, as HFS+ does
  x.file(2, 'が.txt', Buffer.from('ga')) // か + combining dakuten = が
  x.file(2, 'a/b.txt', Buffer.from('slash'))
  x.file(2, 'frag.bin', frag, { fragments: 10 })
  x.file(deep, 'deep.pdf', nested)
  x.file(2, 'squeezed.txt', Buffer.alloc(0), { compressed: true })
  x.hardLink(linkDir, docs, 'link.doc', linked, 77)

  x.staleNode()
  x.staleFile(photos, 'lost.mov', lost)
  x.staleFile(2, 'reused.doc', reused, { reused: true })
  x.staleCopy(readmeId, 'old name.txt')
  x.staleGarbage(Buffer.from('not a record at all'))
  x.staleNode()
  const old = x.staleFolder(2, 'Old')
  x.staleFile(old, 'in-old.txt', inOld)
  x.staleFile(2, 'cut.bin', cut, { fragments: 10 })
  x.build()
  return { x, readme, photo, frag, nested, linked, lost, reused, inOld, cut, readmeId }
}

async function scan(img: Buffer, includeExisting = true) {
  const found: FileEntry[] = []
  const dev = new BufferDevice(img)
  const res = await quickScan(dev, { includeExisting, onFound: (f) => found.push(f) })
  return { found, res, dev }
}

const byName = (found: FileEntry[], name: string) => {
  const f = found.find((e) => e.name === name)
  if (!f) throw new Error(`${name} not found; got ${found.map((e) => e.name).join(', ')}`)
  return f
}

describe('HFS+ quick scan', () => {
  it('lists existing files with folder paths, sizes, dates and recoverable contents', async () => {
    const t = build()
    const { found, res, dev } = await scan(t.x.img)
    expect(res).toEqual({ fs: 'hfsplus', cancelled: false, count: found.length })
    const r = byName(found, 'readme.txt')
    expect(r).toMatchObject({ origin: 'hfsplus', status: 'existing', dir: '', size: t.readme.length, quality: 'good', category: 'document' })
    expect(r.mtime).toBe(Date.UTC(2020, 0, 2, 3, 4, 5))
    expect((await readLogical(dev, r.extents, 0, r.size)).equals(t.readme)).toBe(true)
    const d = byName(found, 'deep.pdf')
    expect(d.dir).toBe('Docs/Nested')
    expect((await readLogical(dev, d.extents, 0, d.size)).equals(t.nested)).toBe(true)
  })

  it('outputs names in NFC and shows "/" as ":"', async () => {
    const t = build()
    const { found, dev } = await scan(t.x.img)
    const p = byName(found, 'Café.jpg')
    expect(p.name).toBe('Café.jpg')
    expect(p.dir).toBe('Photos')
    expect(p.category).toBe('image')
    expect((await readLogical(dev, p.extents, 0, p.size)).equals(t.photo)).toBe(true)
    expect(byName(found, 'が.txt').size).toBe(2)
    expect(byName(found, 'a:b.txt').dir).toBe('')
  })

  it('reads a fragmented catalog and a file with more than 8 extents through the extents overflow file', async () => {
    const t = build()
    expect(t.x.catalogExts).toHaveLength(12)
    const { found, dev } = await scan(t.x.img)
    const f = byName(found, 'frag.bin')
    expect(f.quality).toBe('good')
    expect(f.extents).toHaveLength(10)
    expect((await readLogical(dev, f.extents, 0, f.size)).equals(t.frag)).toBe(true)
  })

  it('resolves hard links and hides the private link folder', async () => {
    const t = build()
    const { found, dev } = await scan(t.x.img)
    const l = byName(found, 'link.doc')
    expect(l.dir).toBe('Docs')
    expect(l.size).toBe(t.linked.length)
    expect((await readLogical(dev, l.extents, 0, l.size)).equals(t.linked)).toBe(true)
    expect(found.some((f) => f.name.startsWith('iNode'))).toBe(false)
  })

  it('flags HFS+-compressed files instead of pretending their data is readable', async () => {
    const { found } = await scan(build().x.img)
    const s = byName(found, 'squeezed.txt')
    expect(s.quality).toBe('partial')
    expect(s.note).toMatch(/compression/)
  })

  it('reports deleted files left in free catalog nodes, and only those', async () => {
    const t = build()
    const { found, dev } = await scan(t.x.img, false)
    expect(found.every((f) => f.status === 'deleted')).toBe(true)
    expect(found.map((f) => f.name).sort()).toEqual(['cut.bin', 'in-old.txt', 'lost.mov', 'reused.doc'])
    const lost = byName(found, 'lost.mov')
    expect(lost).toMatchObject({ dir: 'Photos', quality: 'good', category: 'video', size: t.lost.length })
    expect((await readLogical(dev, lost.extents, 0, lost.size)).equals(t.lost)).toBe(true)
    // Its blocks are marked in use again.
    expect(byName(found, 'reused.doc').quality).toBe('overwritten')
    // Its folder was deleted too, but the folder's record survived next to it.
    const inOld = byName(found, 'in-old.txt')
    expect(inOld.dir).toBe('Old')
    expect((await readLogical(dev, inOld.extents, 0, inOld.size)).equals(t.inOld)).toBe(true)
  })

  it('marks a deleted file whose overflow extents are gone as partial and pads the rest with zeros', async () => {
    const t = build()
    const { found, dev } = await scan(t.x.img, false)
    const c = byName(found, 'cut.bin')
    expect(c.quality).toBe('partial')
    expect(c.note).toMatch(/Only the first \d+ bytes/)
    const got = await readLogical(dev, c.extents, 0, c.size)
    expect(got.length).toBe(t.cut.length)
    const known = c.extents.filter((e) => e.offset >= 0).reduce((n, e) => n + e.length, 0)
    expect(known).toBe(8 * t.x.blockSize)
    expect(got.subarray(0, known).equals(t.cut.subarray(0, known))).toBe(true)
    expect(got.subarray(known).every((v) => v === 0)).toBe(true)
  })

  it('does not report old copies of records that are still live', async () => {
    const { found } = await scan(build().x.img)
    expect(found.some((f) => f.name === 'old name.txt')).toBe(false)
    expect(found.filter((f) => f.name === 'readme.txt')).toHaveLength(1)
  })

  it('reads HFSX volumes', async () => {
    const t = build({ hfsx: true })
    const { found, res } = await scan(t.x.img)
    expect(res.fs).toBe('hfsx')
    expect(byName(found, 'readme.txt').status).toBe('existing')
  })

  it('follows map nodes when the header node map does not cover every node', async () => {
    const x = new HfsBuilder({ catalogNodeSize: 512, catalogNodes: 300, headerMapBytes: 16, mapNodeBytes: 16, totalBlocks: 256 })
    x.file(2, 'one.txt', Buffer.from('1'))
    x.staleNode()
    x.staleFile(2, 'gone.txt', Buffer.from('gone'))
    x.build()
    expect(x.mapNodeNumbers.length).toBe(2)
    const { found } = await scan(x.img)
    expect(found.map((f) => f.name).sort()).toEqual(['gone.txt', 'one.txt'])
  })

  it('stops when cancelled', async () => {
    const ac = new AbortController()
    ac.abort()
    const res = await quickScan(new BufferDevice(build().x.img), { includeExisting: true, signal: ac.signal, onFound: () => {} })
    expect(res.cancelled).toBe(true)
  })
})

describe('HFS+ detection', () => {
  it('detects a bare HFS+ volume and an Apple HFS+ GPT partition', async () => {
    const vol = build().x.img
    expect(await detectFs(new BufferDevice(vol))).toBe('hfsplus')
    const bare = await readLayout(new BufferDevice(vol))
    expect(bare.partitions).toEqual([{ index: 1, scheme: 'none', offset: 0, size: vol.length, type: '', fs: 'hfsplus' }])

    const startLba = 40
    const disk = Buffer.alloc(startLba * 512 + vol.length + 512 * 34)
    const mbr = 446
    disk[mbr + 4] = 0xee
    disk.writeUInt32LE(1, mbr + 8)
    disk.writeUInt32LE(disk.length / 512 - 1, mbr + 12)
    disk[510] = 0x55
    disk[511] = 0xaa
    const h = disk.subarray(512)
    h.write('EFI PART', 0, 'latin1')
    h.writeBigUInt64LE(2n, 72)
    h.writeUInt32LE(4, 80)
    h.writeUInt32LE(128, 84)
    const e = disk.subarray(1024, 1024 + 128)
    Buffer.from('005346480000aa11aa1100306543ecac', 'hex').copy(e, 0) // Apple HFS+ 48465300-0000-11AA-AA11-00306543ECAC
    e.writeBigUInt64LE(BigInt(startLba), 32)
    e.writeBigUInt64LE(BigInt(startLba + vol.length / 512 - 1), 40)
    vol.copy(disk, startLba * 512)
    const dev = new BufferDevice(disk)
    const l = await readLayout(dev)
    expect(l.scheme).toBe('gpt')
    expect(l.partitions[0]).toMatchObject({ offset: startLba * 512, fs: 'hfsplus', type: '48465300-0000-11AA-AA11-00306543ECAC' })
    const found: FileEntry[] = []
    await quickScan(new SliceDevice(dev, l.partitions[0]!.offset, l.partitions[0]!.size), { includeExisting: true, onFound: (f) => found.push(f) })
    expect(found.some((f) => f.name === 'frag.bin')).toBe(true)
  })

  it('does not mistake a PC boot sector for HFS+', async () => {
    const vol = build().x.img
    vol[510] = 0x55
    vol[511] = 0xaa
    expect(await detectFs(new BufferDevice(vol))).toBe(null)
  })
})

describe('HFS+ malformed structures', () => {
  const fails = async (img: Buffer, msg: RegExp) => {
    await expect(scan(img)).rejects.toThrow(msg)
  }
  const H = 1024

  it('rejects a bad block size', async () => {
    const img = build().x.img
    img.writeUInt32BE(1000, H + 40)
    await fails(img, /block size 1000/)
  })

  it('rejects a volume larger than the device', async () => {
    const img = build().x.img
    await fails(img.subarray(0, img.length - 4096), /larger than the partition/)
  })

  it('rejects a catalog extent outside the volume', async () => {
    const img = build().x.img
    img.writeUInt32BE(0xfffffff0, H + 272 + 16)
    await fails(img, /catalog file: its data location points outside the volume/)
  })

  it('rejects a catalog whose overflow extents are missing', async () => {
    const t = build()
    // Point the catalog's overflow record at another file ID.
    const ext = t.x.extentsExt.start * t.x.blockSize + 4096
    const rec = ext + t.x.img.readUInt16BE(ext + 4096 - 2)
    expect(t.x.img.readUInt32BE(rec + 4)).toBe(4)
    t.x.img.writeUInt32BE(5, rec + 4)
    await fails(t.x.img, /catalog file: part of its data location is missing/)
  })

  it('rejects a node count that does not fit in the catalog file', async () => {
    const t = build()
    t.x.img.writeUInt32BE(1 << 20, t.x.catalogNodeOffset(0) + 14 + 22)
    await fails(t.x.img, /do not fit/)
  })

  it('rejects a bad node size', async () => {
    const t = build()
    t.x.img.writeUInt16BE(1000, t.x.catalogNodeOffset(0) + 14 + 18)
    await fails(t.x.img, /node size 1000/)
  })

  it('rejects out-of-order record offsets in a live leaf node', async () => {
    const t = build()
    const n = t.x.catalogNodeOffset(1)
    const ns = t.x.catalogNodeSize
    t.x.img.writeUInt16BE(t.x.img.readUInt16BE(n + ns - 2) + 4000, n + ns - 2)
    await fails(t.x.img, /node 1 is damaged: record offsets are out of order|overlap/)
  })

  it('rejects a record count that cannot fit', async () => {
    const t = build()
    t.x.img.writeUInt16BE(0xffff, t.x.catalogNodeOffset(1) + 10)
    await fails(t.x.img, /node 1 is damaged: 65535 records do not fit/)
  })

  it('rejects a live record with a bad key length', async () => {
    const t = build()
    const n = t.x.catalogNodeOffset(1)
    t.x.img.writeUInt16BE(0xfff0, n + 14)
    await fails(t.x.img, /catalog node 1: key length/)
  })

  it('rejects an in-use node of unknown kind', async () => {
    const t = build()
    t.x.img.writeInt8(7, t.x.catalogNodeOffset(1) + 8)
    await fails(t.x.img, /unknown kind 7/)
  })

  it('rejects a looping or short map node chain', async () => {
    const mk = () => {
      const x = new HfsBuilder({ catalogNodeSize: 512, catalogNodes: 300, headerMapBytes: 16, mapNodeBytes: 16, totalBlocks: 256 })
      x.build()
      return x
    }
    const a = mk()
    a.img.writeUInt32BE(a.mapNodeNumbers[0]!, a.catalogNodeOffset(a.mapNodeNumbers[1]!))
    // The second map node now points back at the first, but the chain still needs a third.
    a.img.writeUInt16BE(14 + 2, a.catalogNodeOffset(a.mapNodeNumbers[1]!) + 512 - 4)
    await fails(a.img, /loops at node/)
    const b = mk()
    b.img.writeUInt32BE(0, b.catalogNodeOffset(0))
    await fails(b.img, /node map covers 128 of 300 nodes/)
  })

  it('ignores garbage in free nodes', async () => {
    const x = new HfsBuilder()
    x.file(2, 'ok.txt', Buffer.from('ok'))
    x.staleNode()
    x.staleGarbage(Buffer.concat([catalogKey(2, 'x'), Buffer.from([0x7f, 0x7f, 1, 2, 3])]))
    x.staleGarbage(Buffer.from([0xff, 0xff, 0, 0]))
    x.build()
    const { found } = await scan(x.img)
    expect(found.map((f) => f.name)).toEqual(['ok.txt'])
  })

  it('reports a live file whose extents point outside the volume as partial without failing the scan', async () => {
    const x = new HfsBuilder()
    x.file(2, 'bad.bin', Buffer.from('data'))
    x.file(2, 'good.bin', Buffer.from('data'))
    x.build()
    // Find bad.bin's record and break its first extent.
    const n = x.catalogNodeOffset(1)
    const at = x.img.indexOf(Buffer.from('bad.bin', 'utf16le').swap16(), n)
    const rec = at - 8
    const data = rec + 2 + x.img.readUInt16BE(rec)
    x.img.writeUInt32BE(0xfffffff0, data + 88 + 16)
    const { found } = await scan(x.img)
    expect(found.find((f) => f.name === 'bad.bin')).toMatchObject({ quality: 'partial', extents: [] })
    expect(found.find((f) => f.name === 'good.bin')!.quality).toBe('good')
  })
})
