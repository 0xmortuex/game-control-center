import { describe, expect, it } from 'vitest'
import { carve } from '../../src/engine/carve/carver'
import { BufferDevice, SliceDevice } from '../../src/engine/device'
import { quickScan } from '../../src/engine/fs/detect'
import { BootCopyDevice, BootSectorFinder, fatDirentValid, findLostVolumes, resolveLostVolumes } from '../../src/engine/fs/lost'
import { parseFatBoot } from '../../src/engine/fs/fat'
import type { FileEntry } from '../../src/shared/types'
import { dirent, dotEntries, exfatBitmapEntry, exfatFileSet, makeExfat, makeFat, pattern } from '../util/images'

const MiB = 1024 * 1024
const PART = 1 * MiB
const LOST = 16 * MiB

/** MBR disk with partition 1 = a FAT16 volume at 1 MiB; everything else is up to the test. */
function disk(size: number): Buffer {
  const d = Buffer.alloc(size)
  const f = makeFat(16)
  f.writeRoot(dirent('LISTED.TXT', { cluster: 3, size: 10 }))
  f.img.copy(d, PART)
  d[446 + 4] = 0x06
  d.writeUInt32LE(PART / 512, 446 + 8)
  d.writeUInt32LE(f.img.length / 512, 446 + 12)
  d[510] = 0x55
  d[511] = 0xaa
  return d
}

/** A FAT32 volume with a backup boot sector at sector 6, a label, and two named files. */
function lostFat32() {
  const f = makeFat(32)
  const data = pattern(3000, 9)
  data.copy(f.img, f.clusterOffset(3))
  f.setFat(3, 4)
  f.setFat(4, 5)
  f.setFat(5, 6)
  f.setFat(6, 0x0fffffff)
  f.writeRoot([
    ...dirent('CASTLE.BMP', { cluster: 3, size: data.length, longName: 'castlevania.bmp' }),
    ...dirent('OLD.TXT', { cluster: 20, size: 100, deleted: true })
  ])
  f.img[66] = 0x29
  f.img.write('SDCARD     ', 71, 'latin1')
  f.img.writeUInt16LE(6, 50)
  f.img.copy(f.img, 6 * 512, 0, 512)
  return { f, data }
}

async function names(dev: SliceDevice | BootCopyDevice): Promise<FileEntry[]> {
  const out: FileEntry[] = []
  await quickScan(dev, { includeExisting: true, onFound: (x) => out.push(x) })
  return out
}

describe('lost partition search', () => {
  it('finds a FAT32 volume outside the partition table, folding in its backup boot sector', async () => {
    const { f, data } = lostFat32()
    const d = disk(LOST + f.img.length + MiB)
    f.img.copy(d, LOST)
    const dev = new BufferDevice(d)
    const lost = await findLostVolumes(dev, { exclude: [PART] })
    expect(lost).toEqual([{ offset: LOST, size: f.img.length, kind: 'fat32', label: 'SDCARD' }])
    const files = await names(new SliceDevice(dev, LOST, lost[0]!.size))
    expect(files.map((x) => [x.name, x.status])).toEqual([
      ['castlevania.bmp', 'existing'],
      ['_LD.TXT', 'deleted']
    ])
    const bmp = files[0]!
    expect(bmp.extents[0]!.offset).toBe(f.clusterOffset(3))
    expect(d.subarray(LOST + bmp.extents[0]!.offset, LOST + bmp.extents[0]!.offset + data.length)).toEqual(data)
  })

  it('lists the partition table volume too when nothing is excluded', async () => {
    const dev = new BufferDevice(disk(16 * MiB))
    expect(await findLostVolumes(dev)).toEqual([{ offset: PART, size: makeFat(16).img.length, kind: 'fat16' }])
    expect(await findLostVolumes(dev, { exclude: [PART] })).toEqual([])
  })

  it('uses the backup boot sector when the primary is overwritten', async () => {
    const { f } = lostFat32()
    pattern(512, 3).copy(f.img, 0)
    const d = disk(LOST + f.img.length)
    f.img.copy(d, LOST)
    const dev = new BufferDevice(d)
    const lost = await findLostVolumes(dev, { exclude: [PART] })
    expect(lost).toEqual([{ offset: LOST, size: f.img.length, kind: 'fat32', label: 'SDCARD', bootCopy: 3072 }])
    const slice = new SliceDevice(dev, LOST, f.img.length)
    const files = await names(new BootCopyDevice(slice, await slice.read(3072, 512)))
    expect(files.map((x) => x.name)).toEqual(['castlevania.bmp', '_LD.TXT'])
  })

  it('reports a volume whose root directory is overwritten as damaged instead of reading junk names', async () => {
    const f = makeFat(16)
    // Root directory region of this FAT16 layout: reserved (1) + 2 FATs.
    const fatSize = f.img.readUInt16LE(22)
    pattern(512 * 32, 1).copy(f.img, (1 + 2 * fatSize) * 512)
    const d = disk(LOST + f.img.length)
    f.img.copy(d, LOST)
    expect(await findLostVolumes(new BufferDevice(d), { exclude: [PART] })).toEqual([{ offset: LOST, size: f.img.length, kind: 'fat16', damaged: ['root directory'] }])

    // A blank FAT is damage too: following its chains would return wrong data.
    f.img.fill(0, 512, 512 + 2 * fatSize * 512)
    f.img.copy(d, LOST)
    expect((await findLostVolumes(new BufferDevice(d), { exclude: [PART] }))[0]!.damaged).toEqual(['file allocation table', 'root directory'])
  })

  it('checks directory entries the way FAT drivers write them', () => {
    const ok = Buffer.concat(dirent('PHOTO.JPG', { cluster: 3, size: 1, longName: 'Holiday photo.jpg' }))
    for (let o = 0; o < ok.length; o += 32) expect(fatDirentValid(ok.subarray(o, o + 32))).toBe(true)
    const deleted = Buffer.concat(dirent('PHOTO.JPG', { cluster: 3, size: 1, deleted: true, longName: 'Holiday photo.jpg' }))
    for (let o = 0; o < deleted.length; o += 32) expect(fatDirentValid(deleted.subarray(o, o + 32))).toBe(true)
    const bad = (mutate: (e: Buffer) => void) => {
      const e = Buffer.from(dirent('PHOTO.JPG', { cluster: 3, size: 1 })[0]!)
      mutate(e)
      return fatDirentValid(e)
    }
    expect(bad((e) => (e[2] = 0x01))).toBe(false) // control character
    expect(bad((e) => (e[2] = 0x2a))).toBe(false) // '*'
    expect(bad((e) => (e[11] = 0x80))).toBe(false) // undefined attribute bit
    expect(bad((e) => (e[0] = 0x20))).toBe(false) // name starting with a space
    const lfn = Buffer.from(dirent('PHOTO.JPG', { cluster: 3, size: 1, longName: 'a' })[0]!)
    lfn.writeUInt16LE(0x3a, 3) // ':' in a long name
    expect(fatDirentValid(lfn)).toBe(false)
  })

  it('does not report random data or near-miss boot sectors', async () => {
    // Deterministic noise.
    let x = 0x12345678
    const d = Buffer.alloc(16 * MiB)
    for (let i = 0; i < d.length; i += 4) {
      x ^= x << 13
      x ^= x >>> 17
      x ^= x << 5
      d.writeInt32LE(x | 0, i)
    }
    const sector = (n: number) => d.subarray(n * 512, n * 512 + 512)
    // Sectors that pass the cheap pre-check (jump byte + 55AA) but not the full boot sector checks.
    for (let n = 100; n < 2000; n += 7) {
      const s = sector(n)
      s[0] = 0xeb
      s[510] = 0x55
      s[511] = 0xaa
    }
    // A real FAT boot sector whose volume runs past the end of the device.
    const big = makeFat(32).img.subarray(0, 512)
    big.copy(sector(4000))
    sector(4000).writeUInt32LE(10_000_000, 32)
    // An MBR: boot code, partition table and 55AA but no BPB.
    const mbr = sector(5000)
    mbr.fill(0)
    mbr[0] = 0xeb
    mbr[446 + 4] = 0x0c
    mbr.writeUInt32LE(2048, 446 + 8)
    mbr[510] = 0x55
    mbr[511] = 0xaa
    // An "NTFS" sector with impossible geometry.
    const nt = sector(6000)
    nt[0] = 0xeb
    nt.write('NTFS    ', 3, 'latin1')
    nt.writeUInt16LE(513, 11)
    nt[510] = 0x55
    nt[511] = 0xaa
    expect(await findLostVolumes(new BufferDevice(d))).toEqual([])
  })

  it('finds a lost exFAT volume, its label and its backup boot region', async () => {
    const x = makeExfat()
    const label = Buffer.alloc(32)
    label[0] = 0x83
    label[1] = 4
    label.write('CAMS', 2, 'utf16le')
    const upcase = Buffer.alloc(32)
    upcase[0] = 0x82
    Buffer.concat([exfatBitmapEntry(), upcase, label, ...exfatFileSet('clip.mp4', { cluster: 10, size: 100, deleted: true })]).copy(x.img, x.clusterOffset(4))
    x.img.copy(x.img, 12 * 512, 0, 512)
    const d = disk(LOST + x.img.length)
    x.img.copy(d, LOST)
    const dev = new BufferDevice(d)
    expect(await findLostVolumes(dev, { exclude: [PART] })).toEqual([{ offset: LOST, size: x.img.length, kind: 'exfat', label: 'CAMS' }])
    const files = await names(new SliceDevice(dev, LOST, x.img.length))
    expect(files.map((f) => f.name)).toEqual(['clip.mp4'])
  })

  it('lists a lost NTFS volume once, folding in the backup at its end', async () => {
    const total = 4096
    const boot = Buffer.alloc(512)
    boot[0] = 0xeb
    boot.write('NTFS    ', 3, 'latin1')
    boot.writeUInt16LE(512, 11)
    boot[13] = 8
    boot.writeBigUInt64LE(BigInt(total), 40)
    boot.writeBigUInt64LE(4n, 48)
    boot[510] = 0x55
    boot[511] = 0xaa
    const d = disk(LOST + (total + 8) * 512)
    boot.copy(d, LOST)
    boot.copy(d, LOST + total * 512)
    // Some formatters put the backup in the partition's last sector instead, up to a cluster later.
    boot.copy(d, LOST + (total + 7) * 512)
    expect(await findLostVolumes(new BufferDevice(d), { exclude: [PART] })).toEqual([{ offset: LOST, size: total * 512, kind: 'ntfs' }])
  })

  it('does not report the surviving backup boot sector of a listed partition', async () => {
    const { f } = lostFat32()
    pattern(512, 3).copy(f.img, 0)
    pattern(512, 4).copy(f.img, 32 * 512) // the FAT is gone too, so only the listed start can claim the backup
    const d = disk(LOST + f.img.length)
    f.img.copy(d, LOST)
    expect(await findLostVolumes(new BufferDevice(d), { exclude: [PART, LOST] })).toEqual([])
  })

  it('does not accept a FAT volume whose FAT cannot address its clusters', async () => {
    const f = makeFat(16)
    f.img.writeUInt16LE(1, 22) // one FAT sector holds 256 entries, far fewer than this volume's clusters
    const d = disk(LOST + f.img.length)
    f.img.copy(d, LOST)
    expect(await findLostVolumes(new BufferDevice(d), { exclude: [PART] })).toEqual([])
    // Only the lost partition search is this strict: a listed partition with this boot sector still reads.
    expect(parseFatBoot(f.img)).not.toBeNull()
  })

  it('does not accept an exFAT volume whose geometry does not fit together', async () => {
    const broken: [string, (b: Buffer) => void][] = [
      ['zero length', (b) => b.writeBigUInt64LE(0n, 72)],
      ['heap past the end of the volume', (b) => b.writeUInt32LE(5000, 92)],
      ['FAT too short for the clusters', (b) => b.writeUInt32LE(1, 84)],
      ['FAT overlapping the heap', (b) => b.writeUInt32LE(28, 88)]
    ]
    for (const [what, mutate] of broken) {
      const x = makeExfat()
      Buffer.concat([exfatBitmapEntry(), Buffer.from([0x82, ...Buffer.alloc(31)])]).copy(x.img, x.clusterOffset(4))
      mutate(x.img)
      const d = disk(LOST + x.img.length)
      x.img.copy(d, LOST)
      expect(await findLostVolumes(new BufferDevice(d), { exclude: [PART] }), what).toEqual([])
    }
  })

  it('counts a live folder whose start cluster is invalid as damaged, but not a deleted one', async () => {
    const { f } = lostFat32()
    f.writeRoot([
      ...dirent('DOCS', { cluster: 30, dir: true }),
      ...dirent('LOSTDIR', { cluster: 0x0ffffff0, dir: true }),
      ...dirent('OLDDIR', { cluster: 0x0ffffff0, dir: true, deleted: true })
    ])
    f.setFat(30, 0x0fffffff)
    f.writeDir(30, [...dotEntries(30, 0), ...dirent('README.TXT', { cluster: 31, size: 5 })])
    const d = disk(LOST + f.img.length)
    f.img.copy(d, LOST)
    const vols = await findLostVolumes(new BufferDevice(d), { exclude: [PART] })
    expect(vols).toHaveLength(1)
    expect(vols[0]!.damaged).toBeUndefined()
    expect(vols[0]!.damagedFolders).toEqual(['LOSTDIR'])
  })

  it('lists damaged subfolders of a lost volume so Quick Scan can leave them out', async () => {
    const { f } = lostFat32()
    f.writeRoot([
      ...dirent('CASTLE.BMP', { cluster: 3, size: 3000, longName: 'castlevania.bmp' }),
      ...dirent('DOCS', { cluster: 30, dir: true }),
      ...dirent('JUNK', { cluster: 40, dir: true })
    ])
    f.setFat(30, 0x0fffffff)
    f.setFat(40, 0x0fffffff)
    f.writeDir(30, [...dotEntries(30, 0), ...dirent('README.TXT', { cluster: 31, size: 5 })])
    // An overwritten folder: one entry still parses, the next holds a ':' no FAT driver writes.
    const bad = dirent('BADXNAME.BIN', { cluster: 50, size: 5 })[0]!
    bad[3] = 0x3a
    f.writeDir(40, [...dotEntries(40, 0), ...dirent('GOOD.TXT', { cluster: 41, size: 5 }), bad])
    const d = disk(LOST + f.img.length)
    f.img.copy(d, LOST)
    const dev = new BufferDevice(d)
    expect(await findLostVolumes(dev, { exclude: [PART] })).toEqual([{ offset: LOST, size: f.img.length, kind: 'fat32', label: 'SDCARD', damagedFolders: ['JUNK'] }])
    // What Quick Scan alone would report from it: the junk name the folder list lets the caller drop.
    const files = await names(new SliceDevice(dev, LOST, f.img.length))
    expect(files.map((x) => `${x.dir}/${x.name}`)).toEqual(['/castlevania.bmp', 'DOCS/README.TXT', 'JUNK/GOOD.TXT', 'JUNK/BAD:NAME.BIN'])
  })

  it('collects the same boot sectors during the Deep Scan pass', async () => {
    const { f } = lostFat32()
    const d = disk(LOST + f.img.length)
    f.img.copy(d, LOST)
    const dev = new BufferDevice(d)
    const finder = new BootSectorFinder()
    await carve(dev, { onFound: () => {}, onChunk: (pos, buf, lim) => finder.scan(pos, buf, lim) })
    expect(finder.found.map((c) => c.offset)).toEqual([PART, LOST, LOST + 3072])
    expect(await resolveLostVolumes(dev, finder.found, [PART])).toEqual(await findLostVolumes(dev, { exclude: [PART] }))
  })
})
