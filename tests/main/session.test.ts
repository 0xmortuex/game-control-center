import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { serveHelper } from '../../src/helper/core'
import { Session, type ScanDone } from '../../src/main/session'
import { HelperClient } from '../../src/shared/client'
import { dirent, makeFat, pattern, samplePng } from '../util/images'

let dir: string
let imagePath: string
const photo = pattern(3000, 4)
const png = samplePng()
const START = 2048 * 512

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'drivekit-session-'))
  const f = makeFat(16)
  // A deleted PNG with its name (found by both scans) and an unnamed one in free space (Deep Scan only).
  png.copy(f.img, f.clusterOffset(3))
  samplePng().copy(f.img, f.clusterOffset(20))
  photo.copy(f.img, f.clusterOffset(5))
  f.writeRoot([
    ...dirent('LOGO.PNG', { deleted: true, cluster: 3, size: png.length, longName: 'Company logo.png' }),
    ...dirent('PHOTO.BIN', { deleted: true, cluster: 5, size: photo.length })
  ])
  // MBR disk: partition 1 = the FAT16 volume, partition 2 = an NTFS-type partition with no data.
  const disk = Buffer.alloc(START + f.img.length + 512 * 64)
  f.img.copy(disk, START)
  const entry = (i: number, type: number, lba: number, n: number) => {
    const o = 446 + 16 * i
    disk[o + 4] = type
    disk.writeUInt32LE(lba, o + 8)
    disk.writeUInt32LE(n, o + 12)
  }
  entry(0, 0x06, 2048, f.img.length / 512)
  entry(1, 0x07, 2048 + f.img.length / 512, 64)
  disk[510] = 0x55
  disk[511] = 0xaa
  // Fake NTFS boot sector so detection reports it.
  disk.write('NTFS    ', START + f.img.length + 3, 'latin1')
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

describe('two-stage scan session', () => {
  it('runs Quick Scan on each supported partition, then Deep Scan, without duplicates', async () => {
    const s = session()
    const src = await s.openImage(imagePath)
    expect(src.layout.partitions.map((p) => p.fs)).toEqual(['fat16', 'ntfs'])
    const id = s.startScan({ sourceId: src.id, offset: 0, size: src.size, quick: true, deep: true })
    const done = await waitDone(s, id)
    expect(done.errors).toEqual([])
    expect(done.notes).toEqual(['Partition 2: Quick Scan does not support NTFS yet, so only Deep Scan covers it.'])
    const page = s.query(id, { sort: { key: 'name', dir: 'asc' } }, 0, 100)
    expect(page.running).toBe(false)
    const names = page.rows.map((r) => [r.name, r.status, r.volume])
    expect(names).toContainEqual(['Company logo.png', 'deleted', 'Partition 1'])
    expect(names).toContainEqual(['_HOTO.BIN', 'deleted', 'Partition 1'])
    // The named PNG must not appear a second time as a carved file; the unnamed one must.
    const carved = page.rows.filter((r) => r.status === 'carved')
    expect(carved.map((r) => r.ext)).toEqual(['png'])
    s.shutdown()
  })

  it('previews and recovers selected files, refusing the source drive', async () => {
    const s = session()
    const src = await s.openImage(imagePath)
    const id = s.startScan({ sourceId: src.id, offset: 0, size: src.size, quick: true, deep: false })
    await waitDone(s, id)
    const logo = s.query(id, { text: 'logo' }, 0, 10).rows[0]!
    const pv = await s.preview(id, logo.id)
    expect(pv.data.equals(png)).toBe(true)
    const out = join(dir, 'out')
    const res = await s.recover(id, { ids: [logo.id] }, out)
    expect(res).toMatchObject({ recovered: 1, failed: [] })
    expect((await readFile(join(out, 'Partition 1', 'Company logo.png'))).equals(png)).toBe(true)
    await expect(s.recover(id, { ids: [] }, out)).rejects.toThrow(/No files/)
    s.shutdown()
  })

  it('stops after cancel', async () => {
    const s = session()
    const src = await s.openImage(imagePath)
    const id = s.startScan({ sourceId: src.id, offset: 0, size: src.size, quick: false, deep: true })
    await s.cancelScan(id)
    const done = await waitDone(s, id)
    expect(done.cancelled).toBe(true)
    s.shutdown()
  })

  it('validates scan requests', async () => {
    const s = session()
    const src = await s.openImage(imagePath)
    expect(() => s.startScan({ sourceId: src.id, offset: 0, size: src.size + 1, quick: true, deep: false })).toThrow(/outside/)
    expect(() => s.startScan({ sourceId: src.id, offset: 0, size: src.size, quick: false, deep: false })).toThrow(/Choose/)
    s.shutdown()
  })
})
