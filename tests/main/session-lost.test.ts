import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { serveHelper } from '../../src/helper/core'
import { diskPosition, Session, type ScanDone } from '../../src/main/session'
import { HelperClient } from '../../src/shared/client'
import { dirent, makeFat, pattern, samplePng } from '../util/images'

const MiB = 1024 * 1024
const PART = 1 * MiB
const LOST = 12 * MiB
const JUNK = 24 * MiB

let dir: string
let imagePath: string
const png = samplePng()
const note = pattern(1500, 6)

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'drivekit-lost-'))
  const listed = makeFat(16)
  listed.writeRoot(dirent('LISTED.TXT', { cluster: 3, size: 10, deleted: true }))

  // A volume no partition entry points to: one existing PNG (Deep Scan carves it too) and a deleted file.
  const lost = makeFat(16)
  png.copy(lost.img, lost.clusterOffset(3))
  lost.setFat(3, 0xffff)
  note.copy(lost.img, lost.clusterOffset(10))
  lost.writeRoot([
    ...dirent('LOGO.PNG', { cluster: 3, size: png.length, longName: 'Castle logo.png' }),
    ...dirent('NOTES.BIN', { cluster: 10, size: note.length, deleted: true }),
    ...dirent('JUNK', { cluster: 20, dir: true })
  ])
  // A subfolder that was overwritten: its entries would read as junk names.
  lost.setFat(20, 0xffff)
  const bad = dirent('BADXNAME.BIN', { cluster: 30, size: 5 })[0]!
  bad[3] = 0x3a
  lost.writeDir(20, [...dirent('GOOD.TXT', { cluster: 31, size: 5 }), bad])

  // Another lost volume whose root directory was overwritten.
  const junk = makeFat(16)
  pattern(512 * 32, 2).copy(junk.img, (1 + 2 * junk.img.readUInt16LE(22)) * 512)

  const disk = Buffer.alloc(36 * MiB)
  listed.img.copy(disk, PART)
  lost.img.copy(disk, LOST)
  junk.img.copy(disk, JUNK)
  disk[446 + 4] = 0x06
  disk.writeUInt32LE(PART / 512, 446 + 8)
  disk.writeUInt32LE(listed.img.length / 512, 446 + 12)
  disk[510] = 0x55
  disk[511] = 0xaa
  imagePath = join(dir, 'disk.img')
  await writeFile(imagePath, disk)
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

function session() {
  return new Session({
    elevated: false,
    listDisks: async () => [],
    launch: async () => {
      const [a, b] = duplexPair()
      void serveHelper(b)
      return new HelperClient(a)
    }
  })
}

const waitDone = (s: Session, id: number) =>
  new Promise<ScanDone>((resolve) => s.on('scan-done', (d: ScanDone) => d.scanId === id && resolve(d)))

describe('lost partitions in a whole-disk scan', () => {
  it('Quick-Scans a volume found outside the partition table and reports a damaged one', async () => {
    const s = session()
    const src = await s.openImage(imagePath)
    expect(src.layout.partitions.map((p) => [p.offset, p.fs])).toEqual([[PART, 'fat16']])
    const id = s.startScan({ sourceId: src.id, offset: 0, size: src.size, quick: true, deep: true })
    const done = await waitDone(s, id)
    expect(done.errors).toEqual([])
    expect(done.notes).toEqual(['Lost FAT16 at 12 MB: 1 damaged folder skipped (JUNK).', 'Lost FAT16 at 24 MB: root directory damaged, so only Deep Scan covers it.'])
    const rows = s.query(id, { sort: { key: 'name', dir: 'asc' } }, 0, 100).rows
    // Existing files count on a lost volume: Windows can't open it.
    expect(rows.filter((r) => r.volume === 'Lost partition at 12 MB').map((r) => [r.name, r.status])).toEqual([
      ['_OTES.BIN', 'deleted'],
      ['Castle logo.png', 'existing']
    ])
    expect(rows.filter((r) => r.volume === 'Partition 1').map((r) => r.name)).toEqual(['_ISTED.TXT'])
    // The carved copy of the PNG is dropped in favour of the named one.
    expect(rows.filter((r) => r.status === 'carved' && r.ext === 'png')).toEqual([])

    const pick = rows.filter((r) => r.volume === 'Lost partition at 12 MB').map((r) => r.id)
    const out = join(dir, 'out')
    const res = await s.recover(id, { ids: pick }, out)
    expect(res.failed).toEqual([])
    expect(await readFile(join(out, 'Lost partition at 12 MB', 'Castle logo.png'))).toEqual(png)
    expect(await readFile(join(out, 'Lost partition at 12 MB', '_OTES.BIN'))).toEqual(note)
    s.shutdown()
  })

  it('does not look for lost partitions in a Quick Scan alone', async () => {
    const s = session()
    const src = await s.openImage(imagePath)
    const id = s.startScan({ sourceId: src.id, offset: 0, size: src.size, quick: true, deep: false })
    const done = await waitDone(s, id)
    expect(done.notes).toEqual([])
    expect(s.query(id, {}, 0, 100).rows.map((r) => r.volume)).toEqual(['Partition 1'])
    s.shutdown()
  })

  it('names disk positions', () => {
    expect(diskPosition(1048576)).toBe('1 MB')
    expect(diskPosition(14680064)).toBe('14 MB')
    expect(diskPosition(7157579776)).toBe('6.7 GB')
  })
})
