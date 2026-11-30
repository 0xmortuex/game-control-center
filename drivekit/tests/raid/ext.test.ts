import { describe, expect, it } from 'vitest'
import { BufferDevice } from '../../src/engine/device'
import { readLogical } from '../../src/engine/extents'
import { collectFiles, ExtVolume } from '../../src/engine/raid/ext'
import { identifyVolume, summarizeArray } from '../../src/engine/raid/probe'
import { makeExt2, makeExt4 } from './fixtures'

describe('ext4 reader', () => {
  const fx = makeExt4()
  const dev = new BufferDevice(fx.img)

  it('reads the superblock', async () => {
    const vol = await ExtVolume.open(dev)
    expect(vol.info).toMatchObject({ kind: 'ext4', blockSize: 4096, blocksCount: 512, groupCount: 1, inodeSize: 256, label: 'nasvol' })
  })

  it('lists the root folder with names, types and sizes', async () => {
    const vol = await ExtVolume.open(dev)
    const { entries, problems } = await vol.listDir('/')
    expect(problems).toEqual([])
    expect(entries.map((e) => [e.name, e.type])).toEqual([
      ['docs', 'dir'],
      ['lost+found', 'dir'],
      ['big.bin', 'file'],
      ['hello.txt', 'file'],
      ['link', 'symlink'],
      ['zeros.bin', 'file']
    ])
    const hello = entries.find((e) => e.name === 'hello.txt')!
    expect(hello).toMatchObject({ path: '/hello.txt', size: 13, mtime: 1690000000 * 1000 })
  })

  it('lists a subfolder', async () => {
    const vol = await ExtVolume.open(dev)
    const { entries } = await vol.listDir('/docs')
    expect(entries.map((e) => e.path)).toEqual(['/docs/note.md'])
  })

  it('reads files through extents, a depth-1 extent tree, holes and unwritten extents', async () => {
    const vol = await ExtVolume.open(dev)
    for (const [path, want] of Object.entries(fx.files)) {
      const ino = await vol.lookup(path)
      const got = await vol.readFile(ino, 0, ino.size)
      expect(got.equals(want), path).toBe(true)
    }
    const big = await vol.fileExtents(await vol.lookup('/big.bin'))
    expect(big).toEqual([
      { offset: 120 * 4096, length: 2 * 4096 },
      { offset: 200 * 4096, length: 3 * 4096 },
      { offset: -1, length: 4096 },
      { offset: 300 * 4096, length: 2 * 4096 - 100 }
    ])
  })

  it('collects selected files and folders for recovery, skipping symlinks', async () => {
    const vol = await ExtVolume.open(dev)
    const { files, skipped } = await collectFiles(vol, ['/docs', '/hello.txt', '/link'])
    expect(files.map((f) => [f.dir, f.name, f.size])).toEqual([
      ['docs', 'note.md', 3000],
      ['', 'hello.txt', 13]
    ])
    expect(skipped).toEqual(['/link: symbolic link, not copied'])
    const data = await readLogical(dev, files[0]!.extents, 0, 3000)
    expect(data.equals(fx.files['/docs/note.md']!)).toBe(true)
  })

  it('throws clear errors for missing paths', async () => {
    const vol = await ExtVolume.open(dev)
    await expect(vol.listDir('/nope')).rejects.toThrow('/nope was not found')
    await expect(vol.listDir('/hello.txt')).rejects.toThrow(/not a folder/)
  })

  it('is reported as browsable in the array summary', async () => {
    const s = await summarizeArray(dev)
    expect(s.scheme).toBe('none')
    expect(s.volumes[0]).toMatchObject({ kind: 'ext4', label: 'nasvol', browsable: true })
    expect(s.volumes[0]!.notes.join(' ')).toMatch(/Deleted files on ext4/)
  })
})

describe('ext2 reader (block maps)', () => {
  const fx = makeExt2()
  const dev = new BufferDevice(fx.img)

  it('detects ext2 with 1 KiB blocks', async () => {
    const vol = await ExtVolume.open(dev)
    expect(vol.info).toMatchObject({ kind: 'ext2', blockSize: 1024, blocksCount: 2048, inodeSize: 128 })
  })

  it('lists folders without the filetype feature', async () => {
    const vol = await ExtVolume.open(dev)
    expect((await vol.listDir('/')).entries.map((e) => [e.name, e.type])).toEqual([
      ['sub', 'dir'],
      ['data.bin', 'file'],
      ['readme.txt', 'file']
    ])
    expect((await vol.listDir('/sub')).entries.map((e) => e.name)).toEqual(['deep.txt'])
  })

  it('reads direct blocks, a hole and the single indirect block', async () => {
    const vol = await ExtVolume.open(dev)
    for (const [path, want] of Object.entries(fx.files)) {
      const ino = await vol.lookup(path)
      expect((await vol.readFile(ino, 0, ino.size)).equals(want), path).toBe(true)
    }
    const ext = await vol.fileExtents(await vol.lookup('/data.bin'))
    expect(ext).toEqual([
      { offset: 100 * 1024, length: 5 * 1024 },
      { offset: -1, length: 1024 },
      { offset: 106 * 1024, length: 6 * 1024 },
      { offset: 200 * 1024, length: 3 * 1024 - 10 }
    ])
  })
})

describe('other NAS file systems', () => {
  it('detects Btrfs and says it is not browsable', async () => {
    const img = Buffer.alloc(1 << 20)
    img.write('_BHRfS_M', 0x10040, 'latin1')
    const v = await identifyVolume(new BufferDevice(img))
    expect(v.kind).toBe('btrfs')
    expect(v.browsable).toBe(false)
    expect(v.notes[0]).toMatch(/Btrfs browsing is not supported yet.*Deep Scan/)
  })

  it('detects LVM', async () => {
    const img = Buffer.alloc(1 << 20)
    img.write('LABELONE', 512, 'latin1')
    img.write('LVM2 001', 512 + 24, 'latin1')
    expect((await identifyVolume(new BufferDevice(img))).kind).toBe('lvm')
  })
})
