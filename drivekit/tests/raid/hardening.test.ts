// Hostile and aliasing inputs found in review: each case used to crash the process, run away with
// memory or overwrite a member image.

import { link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { BufferDevice, type BlockDevice } from '../../src/engine/device'
import { RaidDevice } from '../../src/engine/raid/array'
import { detectArrays } from '../../src/engine/raid/detect'
import { exportImage } from '../../src/engine/raid/export'
import { ExtVolume, MAX_DIR_ENTRIES } from '../../src/engine/raid/ext'
import { readMdSuperblocks } from '../../src/engine/raid/md'
import { dirBlock, extentHeader, extentIndex, extentLeaf, makeExt2, makeExt4, md090Superblock, md1Superblock, noise, splitRaid0, type Md1Spec } from './fixtures'

// ------------------------------------------------------------------ export

describe('export never touches a member or a pre-existing file it did not finish', () => {
  const dirP = mkdtemp(join(tmpdir(), 'drivekit-raid-harden-'))
  afterAll(async () => rm(await dirP, { recursive: true, force: true }))
  const vol = noise(9 * 1024 * 1024, 5) // more than two 4 MiB export steps
  const members = splitRaid0(vol, 65536, 2).map((b, i) => new BufferDevice(b, `m${i}`))
  const dev = new RaidDevice(members, { level: 'raid0', order: [0, 1], chunk: 65536, layout: 'left-symmetric', offsets: [0, 0] })

  const memberFile = async (name: string) => {
    const dir = join(await dirP, name)
    await mkdir(dir)
    const p = join(dir, 'member.img')
    const content = noise(64 * 1024, name.length)
    await writeFile(p, content)
    return { dir, p, content }
  }

  it('refuses a hard link to a member and leaves the member intact', async () => {
    const m = await memberFile('hard')
    const alias = join(m.dir, 'alias.img')
    await link(m.p, alias)
    await expect(exportImage(dev, alias, [m.p])).rejects.toThrow(/member images/)
    expect((await readFile(m.p)).equals(m.content)).toBe(true)
  })

  it.runIf(process.platform === 'win32')('refuses a \\\\?\\ prefixed path to a member', async () => {
    const m = await memberFile('prefix')
    await expect(exportImage(dev, '\\\\?\\' + m.p, [m.p])).rejects.toThrow(/member images/)
    expect((await readFile(m.p)).equals(m.content)).toBe(true)
  })

  it('refuses a path through a junction to the member folder', async () => {
    const m = await memberFile('junction')
    const j = join(await dirP, 'junction-link')
    await symlink(m.dir, j, 'junction')
    await expect(exportImage(dev, join(j, 'member.img'), [m.p])).rejects.toThrow(/member images/)
    expect((await readFile(m.p)).equals(m.content)).toBe(true)
  })

  it('cancel leaves a pre-existing target untouched and removes its temporary file', async () => {
    const dir = join(await dirP, 'cancel')
    await mkdir(dir)
    const out = join(dir, 'existing.img')
    const before = Buffer.from('keep me')
    await writeFile(out, before)
    const ac = new AbortController()
    const r = await exportImage(dev, out, [], () => ac.abort(), ac.signal)
    expect(r.cancelled).toBe(true)
    expect((await readFile(out)).equals(before)).toBe(true)
    expect(await readdir(dir)).toEqual(['existing.img'])
  })

  it('a read error leaves a pre-existing target untouched', async () => {
    const dir = join(await dirP, 'error')
    await mkdir(dir)
    const out = join(dir, 'existing.img')
    await writeFile(out, 'keep me too')
    let n = 0
    const failing: BlockDevice = {
      path: 'x',
      size: dev.size,
      read: async (o, l) => {
        if (++n > 1) throw new Error('disk gone')
        return dev.read(o, l)
      },
      close: async () => {}
    }
    await expect(exportImage(failing, out, [])).rejects.toThrow(/disk gone/)
    expect((await readFile(out)).toString()).toBe('keep me too')
    expect(await readdir(dir)).toEqual(['existing.img'])
  })

  it('a finished export replaces the chosen file and leaves no temporary file', async () => {
    const dir = join(await dirP, 'replace')
    await mkdir(dir)
    const out = join(dir, 'existing.img')
    await writeFile(out, 'old')
    const r = await exportImage(dev, out, [])
    expect(r).toMatchObject({ cancelled: false, bytes: vol.length })
    expect((await readFile(out)).equals(vol)).toBe(true)
    expect(await readdir(dir)).toEqual(['existing.img'])
    expect((await stat(out)).size).toBe(vol.length)
  })
})

// ------------------------------------------------------------------ ext block maps and extent trees

describe('hostile ext metadata fails fast', () => {
  // makeExt2: 1 KiB blocks, inode table at block 5, 128-byte inodes; /data.bin is inode 13.
  const ext2Inode = (ino: number) => 5 * 1024 + (ino - 1) * 128

  const pointerBlock = (img: Buffer, blk: number, value: number) => {
    for (let i = 0; i < 256; i++) img.writeUInt32LE(value, blk * 1024 + i * 4)
  }

  const hugeFile = (img: Buffer, triple: number) => {
    const at = ext2Inode(13)
    img.writeUInt32LE(0, at + 4)
    img.writeUInt32LE(256, at + 108) // size 2^40
    img.writeUInt32LE(triple, at + 40 + 56)
  }

  it('rejects a triple indirect block that points to itself', async () => {
    const fx = makeExt2()
    pointerBlock(fx.img, 500, 500)
    hugeFile(fx.img, 500)
    const vol = await ExtVolume.open(new BufferDevice(fx.img))
    const ino = await vol.lookup('/data.bin')
    await expect(vol.fileExtents(ino)).rejects.toThrow(/points back to itself/)
  })

  it('stops an indirect map that fans out to millions of runs, with bounded memory', async () => {
    // triple -> 256 x double -> 256 x single -> 256 x the same data block: 16M runs from a 2 MiB image.
    const fx = makeExt2()
    pointerBlock(fx.img, 500, 501)
    pointerBlock(fx.img, 501, 502)
    pointerBlock(fx.img, 502, 600)
    hugeFile(fx.img, 500)
    const vol = await ExtVolume.open(new BufferDevice(fx.img))
    const ino = await vol.lookup('/data.bin')
    const heap = process.memoryUsage().heapUsed
    const t = Date.now()
    await expect(vol.fileExtents(ino)).rejects.toThrow(/more than 1000000 separate runs/)
    expect(Date.now() - t).toBeLessThan(20000)
    expect(process.memoryUsage().heapUsed - heap).toBeLessThan(512 * 1024 * 1024)
  })

  // makeExt4: 4 KiB blocks, inode table at block 4, 256-byte inodes; /hello.txt is 12, /docs is 13.
  const ext4Inode = (ino: number) => 4 * 4096 + (ino - 1) * 256

  it('stops an extent tree whose index nodes all point to the same child', async () => {
    const img = makeExt4().img
    const node = (blk: number, depth: number, entry: (i: number) => Buffer) => {
      img.fill(0, blk * 4096, (blk + 1) * 4096)
      Buffer.concat([extentHeader(340, 340, depth), ...Array.from({ length: 340 }, (_, i) => entry(i))]).copy(img, blk * 4096)
    }
    node(410, 2, (i) => extentIndex(i * 340 * 340, 411))
    node(411, 1, (i) => extentIndex(i * 340, 412))
    node(412, 0, (i) => extentLeaf(i, 1, 100))
    const at = ext4Inode(12)
    img.writeUInt32LE(0, at + 4)
    img.writeUInt32LE(1, at + 108)
    Buffer.concat([extentHeader(1, 4, 3), extentIndex(0, 410)]).copy(img, at + 40)
    const vol = await ExtVolume.open(new BufferDevice(img))
    await expect(vol.fileExtents(await vol.inode(12))).rejects.toThrow(/Extent tree has more than/)
  })

  it('stops a directory that claims more than the entry limit', async () => {
    // /docs remapped: depth-2 tree, 9 leaves of 340 one-block extents, all on one block packed with 341 names.
    const img = makeExt4().img
    const put = (blk: number, b: Buffer) => {
      img.fill(0, blk * 4096, (blk + 1) * 4096)
      b.copy(img, blk * 4096)
    }
    const leaves = 9
    put(420, Buffer.concat([extentHeader(leaves, 340, 1), ...Array.from({ length: leaves }, (_, j) => extentIndex(j * 340, 421 + j))]))
    for (let j = 0; j < leaves; j++) put(421 + j, Buffer.concat([extentHeader(340, 340, 0), ...Array.from({ length: 340 }, (_, k) => extentLeaf(j * 340 + k, 1, 440))]))
    put(440, dirBlock(4096, Array.from({ length: 341 }, () => [14, 'a', 1] as [number, string, number])))
    const at = ext4Inode(13)
    img.writeUInt32LE(leaves * 340 * 4096, at + 4)
    Buffer.concat([extentHeader(1, 4, 2), extentIndex(0, 420)]).copy(img, at + 40)
    const vol = await ExtVolume.open(new BufferDevice(img))
    await expect(vol.dirEntries(await vol.inode(13))).rejects.toThrow(new RegExp(`more than ${MAX_DIR_ENTRIES} entries`))
  })

  it('rejects impossible blocks-per-group and inodes-per-group counts', async () => {
    for (const field of [32, 40]) {
      const img = Buffer.from(makeExt4().img)
      img.writeUInt32LE(0x7fffffff, 1024 + field)
      await expect(ExtVolume.open(new BufferDevice(img))).rejects.toThrow(/per group/)
    }
  })
})

// ------------------------------------------------------------------ md superblocks

const spec = (o: Partial<Md1Spec> = {}): Md1Spec => ({
  uuid: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
  name: 'nas:0',
  level: 0,
  layout: 0,
  chunkSectors: 128,
  raidDisks: 2,
  dataOffsetSectors: 2048,
  dataSizeSectors: 2048,
  sizeSectors: 2048,
  devNumber: 0,
  roles: [0, 1],
  events: 10,
  ...o
})

const withSuper = (sb: Buffer, at: number, size = 2 * 1024 * 1024) => {
  const b = noise(size, 3)
  sb.copy(b, at)
  return new BufferDevice(b, 'm.img')
}

describe('hostile md superblocks', () => {
  it('ignores raid_disks = 0xFFFFFFFF instead of aborting detection', async () => {
    const dev = withSuper(md1Superblock(spec({ raidDisks: 0xffffffff }), 8), 4096)
    expect(await readMdSuperblocks(dev)).toEqual([])
    const r = await detectArrays([dev], { levels: ['jbod'], chunks: [65536] })
    expect(r.candidates.every((c) => c.source !== 'md')).toBe(true)
  })

  it('ignores raid_disks of 0 or above 32, and a role past raid_disks', async () => {
    expect(await readMdSuperblocks(withSuper(md1Superblock(spec({ raidDisks: 0 }), 8), 4096))).toEqual([])
    expect(await readMdSuperblocks(withSuper(md1Superblock(spec({ raidDisks: 33 }), 8), 4096))).toEqual([])
    expect(await readMdSuperblocks(withSuper(md1Superblock(spec({ roles: [5, 1] }), 8), 4096))).toEqual([])
    // A spare (0xffff) is still accepted.
    expect((await readMdSuperblocks(withSuper(md1Superblock(spec({ roles: [0xffff, 1] }), 8), 4096)))[0]).toMatchObject({ role: null, raidDisks: 2 })
  })

  it('ignores a v0.90 superblock with a huge raid_disks', async () => {
    const size = 1024 * 1024
    const at = size - 65536
    const bad = md090Superblock({ level: 1, raidDisks: 0xffffffff, chunk: 65536, layout: 0, sizeKb: 960, raidDisk: 0, uuid: [1, 2, 3, 4] })
    expect(await readMdSuperblocks(withSuper(bad, at, size))).toEqual([])
    const ok = md090Superblock({ level: 1, raidDisks: 2, chunk: 65536, layout: 0, sizeKb: 960, raidDisk: 0, uuid: [1, 2, 3, 4] })
    expect((await readMdSuperblocks(withSuper(ok, at, size)))[0]).toMatchObject({ version: '0.90', raidDisks: 2, role: 0 })
  })

  it('finds a v1.0 superblock at the end of a 3 TiB member', async () => {
    const size = 3 * 2 ** 40
    const sectors = size / 512
    const at = Math.floor((sectors - 16) / 8) * 8 * 512
    // The old 32-bit `& ~7` arithmetic lands somewhere else entirely.
    expect(((sectors - 16) & ~7) * 512).not.toBe(at)
    const sb = md1Superblock(spec({ dataOffsetSectors: 0 }), at / 512)
    const reads: number[] = []
    const fake: BlockDevice = {
      path: 'huge.img',
      size,
      read: async (offset, length) => {
        reads.push(offset)
        const len = Math.max(0, Math.min(length, size - offset))
        const b = Buffer.alloc(len)
        // Serves only the superblock region from memory; everything else reads as zeros.
        if (offset < at + sb.length && offset + len > at) sb.copy(b, Math.max(0, at - offset), Math.max(0, offset - at))
        return b
      },
      close: async () => {}
    }
    const found = await readMdSuperblocks(fake)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ version: '1.0', at, raidDisks: 2, role: 0, checksumOk: true })
    expect(reads).toContain(at)
  })
})
