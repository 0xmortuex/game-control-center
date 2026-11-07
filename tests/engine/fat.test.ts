import { describe, expect, it } from 'vitest'
import type { FileEntry } from '../../src/shared/types'
import { BufferDevice } from '../../src/engine/device'
import { readLogical } from '../../src/engine/extents'
import { quickScan } from '../../src/engine/fs/detect'
import { dirent, dotEntries, makeFat, pattern } from '../util/images'

async function scan(img: Buffer, includeExisting = false) {
  const found: FileEntry[] = []
  const dev = new BufferDevice(img)
  const res = await quickScan(dev, { includeExisting, onFound: (f) => found.push(f) })
  return { found, res, dev }
}

for (const type of [16, 32] as const) {
  describe(`FAT${type} quick scan`, () => {
    const build = () => {
      const f = makeFat(type)
      const cs = f.clusterSize
      const keep = Buffer.from('hello keep')
      const photo = pattern(cs + 100, 1) // spans 2 clusters
      const report = pattern(100, 2)
      // root: keep.txt (cl 3), deleted "Holiday Photo.jpg" (cl 4-5), dir docs (cl 6), deleted over.bin claims cl 3 (in use)
      f.writeCluster(3, keep)
      f.setFat(3, 0x0fffffff)
      f.writeCluster(4, photo.subarray(0, cs))
      f.writeCluster(5, photo.subarray(cs))
      f.writeDir(6, [...dotEntries(6, 0), ...dirent('REPORT.PDF', { deleted: true, cluster: 7, size: 100 })])
      f.setFat(6, 0x0fffffff)
      f.writeCluster(7, report)
      // deleted folder "old" (cl 8) holding a file that was never individually deleted
      f.writeDir(8, [...dotEntries(8, 0), ...dirent('NOTES.TXT', { cluster: 9, size: 5 })])
      f.writeCluster(9, Buffer.from('notes'))
      f.writeRoot([
        ...dirent('KEEP.TXT', { cluster: 3, size: keep.length }),
        ...dirent('HOLIDA~1.JPG', { deleted: true, cluster: 4, size: photo.length, longName: 'Holiday Photo.jpg' }),
        ...dirent('DOCS', { dir: true, cluster: 6 }),
        ...dirent('OVER.BIN', { deleted: true, cluster: 3, size: 10 }),
        ...dirent('OLD', { dir: true, deleted: true, cluster: 8 })
      ])
      return { f, photo, report }
    }

    it('recovers a deleted file with its long name and exact contents', async () => {
      const { f, photo } = build()
      const { found, res, dev } = await scan(f.img)
      expect(res.fs).toBe(`fat${type}`)
      const p = found.find((x) => x.name === 'Holiday Photo.jpg')!
      expect(p).toBeDefined()
      expect(p.status).toBe('deleted')
      expect(p.dir).toBe('')
      expect(p.size).toBe(photo.length)
      expect(p.category).toBe('image')
      expect(p.quality).toBe('good')
      expect(new Date(p.mtime!).getFullYear()).toBe(2024)
      expect((await readLogical(dev, p.extents, 0, p.size)).equals(photo)).toBe(true)
    })

    it('reports deleted files in sub-folders, guessing the lost first letter', async () => {
      const { f, report } = build()
      const { found, dev } = await scan(f.img)
      const r = found.find((x) => x.dir === 'DOCS')!
      expect(r.name).toBe('_EPORT.PDF')
      expect(r.note).toMatch(/First letter/)
      expect((await readLogical(dev, r.extents, 0, r.size)).equals(report)).toBe(true)
    })

    it('treats files inside a deleted folder as deleted', async () => {
      const { f } = build()
      const { found } = await scan(f.img)
      const n = found.find((x) => x.name === 'NOTES.TXT')!
      expect(n.status).toBe('deleted')
      expect(n.dir).toBe('_LD')
    })

    it('flags a deleted file whose clusters were reused', async () => {
      const { f } = build()
      const { found } = await scan(f.img)
      expect(found.find((x) => x.name === '_VER.BIN')!.quality).toBe('overwritten')
    })

    it('lists existing files only when asked', async () => {
      const { f } = build()
      expect((await scan(f.img)).found.some((x) => x.name === 'KEEP.TXT')).toBe(false)
      const { found, dev } = await scan(f.img, true)
      const k = found.find((x) => x.name === 'KEEP.TXT')!
      expect(k.status).toBe('existing')
      expect((await readLogical(dev, k.extents, 0, k.size)).toString()).toBe('hello keep')
    })
  })
}
