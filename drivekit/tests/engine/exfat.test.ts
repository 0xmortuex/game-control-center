import { describe, expect, it } from 'vitest'
import type { FileEntry } from '../../src/shared/types'
import { BufferDevice } from '../../src/engine/device'
import { readLogical } from '../../src/engine/extents'
import { quickScan } from '../../src/engine/fs/detect'
import { exfatBitmapEntry, exfatFileSet, makeExfat, pattern } from '../util/images'

function build() {
  const x = makeExfat()
  const cs = x.clusterSize
  const video = pattern(cs + 400, 5)
  const chained = pattern(cs * 2, 6)
  const inner = pattern(50, 7)
  // existing a.txt in cluster 5
  x.img.write('aaaa', x.clusterOffset(5))
  x.setBitmap(5, true)
  // deleted contiguous video in clusters 6-7 (bitmap cleared)
  video.copy(x.img, x.clusterOffset(6))
  // deleted file with a FAT chain 9 -> 11 (non-contiguous), chain left in the FAT
  chained.copy(x.img, x.clusterOffset(9), 0, cs)
  chained.copy(x.img, x.clusterOffset(11), cs)
  x.setFat(9, 11)
  x.setFat(11, 0xffffffff)
  // existing folder Sub (cluster 12) with a deleted file in cluster 13
  // (the deleted reused.txt points at cluster 5, which now belongs to a.txt)
  Buffer.concat([
    ...exfatFileSet('inner.doc', { deleted: true, cluster: 13, size: inner.length, noFatChain: true }),
    ...exfatFileSet('reused.txt', { deleted: true, cluster: 5, size: 4, noFatChain: true })
  ]).copy(x.img, x.clusterOffset(12))
  x.setBitmap(12, true)
  x.setFat(12, 0xffffffff)
  inner.copy(x.img, x.clusterOffset(13))
  const root = Buffer.concat([
    exfatBitmapEntry(),
    ...exfatFileSet('a.txt', { cluster: 5, size: 4, noFatChain: true }),
    ...exfatFileSet('Vacation Clip.mp4', { deleted: true, cluster: 6, size: video.length, noFatChain: true }),
    ...exfatFileSet('chain.bin', { deleted: true, cluster: 9, size: chained.length }),
    ...exfatFileSet('Sub', { dir: true, cluster: 12, size: cs, noFatChain: true })
  ])
  if (root.length > cs) throw new Error('test root directory overflows its cluster')
  root.copy(x.img, x.clusterOffset(4))
  return { x, video, chained, inner }
}

async function scan(img: Buffer) {
  const found: FileEntry[] = []
  const dev = new BufferDevice(img)
  const res = await quickScan(dev, { onFound: (f) => found.push(f) })
  return { found, res, dev }
}

describe('exFAT quick scan', () => {
  it('recovers a deleted contiguous file with its full name and contents', async () => {
    const { x, video } = build()
    const { found, res, dev } = await scan(x.img)
    expect(res.fs).toBe('exfat')
    const v = found.find((f) => f.name === 'Vacation Clip.mp4')!
    expect(v.status).toBe('deleted')
    expect(v.quality).toBe('good')
    expect(v.category).toBe('video')
    expect(new Date(v.mtime!).getFullYear()).toBe(2023)
    expect((await readLogical(dev, v.extents, 0, v.size)).equals(video)).toBe(true)
  })

  it('follows a FAT chain that survived deletion', async () => {
    const { x, chained } = build()
    const { found, dev } = await scan(x.img)
    const c = found.find((f) => f.name === 'chain.bin')!
    expect(c.extents).toHaveLength(2)
    expect((await readLogical(dev, c.extents, 0, c.size)).equals(chained)).toBe(true)
  })

  it('finds deleted files in sub-folders and flags reused clusters', async () => {
    const { x, inner } = build()
    const { found, dev } = await scan(x.img)
    const i = found.find((f) => f.name === 'inner.doc')!
    expect(i.dir).toBe('Sub')
    expect((await readLogical(dev, i.extents, 0, i.size)).equals(inner)).toBe(true)
    expect(found.find((f) => f.name === 'reused.txt')!.quality).toBe('overwritten')
    expect(found.some((f) => f.name === 'a.txt')).toBe(false)
  })
})
