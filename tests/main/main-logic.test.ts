import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkTarget, recoverFiles, sanitizeDir, sanitizeName } from '../../src/main/recover'
import { queryResults } from '../../src/main/results'
import { parseDiskJson } from '../../src/main/windisks'
import type { FoundFile } from '../../src/shared/types'

const file = (over: Partial<FoundFile>): FoundFile => ({
  id: 1,
  origin: 'fat',
  status: 'deleted',
  name: 'a.txt',
  dir: '',
  ext: 'txt',
  category: 'document',
  size: 3,
  quality: 'good',
  extents: [{ offset: 0, length: 3 }],
  ...over
})

describe('sanitising names from the scanned disk', () => {
  it('neutralises separators, traversal, reserved names and trailing dots', () => {
    expect(sanitizeName('..\\..\\evil.exe')).toBe('.._.._evil.exe')
    expect(sanitizeName('a/b:c*?.txt')).toBe('a_b_c__.txt')
    expect(sanitizeName('CON')).toBe('_CON')
    expect(sanitizeName('nul.txt')).toBe('_nul.txt')
    expect(sanitizeName('name. . ')).toBe('name')
    expect(sanitizeName('')).toBe('_')
    expect(sanitizeName('x'.repeat(300) + '.jpeg')).toHaveLength(180)
    expect(sanitizeDir('/../a/./b\\..\\c')).toEqual(['_', 'a', 'b', '_', 'c'])
  })

  it('refuses an output folder on the drive being recovered', () => {
    expect(() => checkTarget('E:\\Recovered', ['e', 'F'])).toThrow(/different drive/)
    expect(() => checkTarget('D:\\Recovered', ['E', 'F'])).not.toThrow()
  })
})

describe('writing recovered files', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'drivekit-recover-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const source = Buffer.from('0123456789abcdef')
  const read = async (f: FoundFile, off: number, len: number) => source.subarray(f.extents[0]!.offset + off, f.extents[0]!.offset + off + len)

  it('recreates folders, keeps names unique and sets the modified time', async () => {
    const mtime = new Date('2024-05-17T12:00:00Z').getTime()
    const res = await recoverFiles(
      [
        file({ id: 1, name: 'a.txt', dir: 'Docs/Work', extents: [{ offset: 0, length: 3 }], mtime }),
        file({ id: 2, name: 'a.txt', dir: 'Docs/Work', extents: [{ offset: 3, length: 3 }] }),
        file({ id: 3, name: '..', dir: '../../escape', extents: [{ offset: 6, length: 3 }] }),
        file({ id: 4, name: 'x.jpg', dir: 'jpg', status: 'carved', extents: [{ offset: 9, length: 3 }] }),
        file({ id: 5, name: 'small.txt', inline: Buffer.from('hi').toString('base64'), size: 2, extents: [] })
      ],
      dir,
      read
    )
    expect(res).toMatchObject({ recovered: 5, failed: [] })
    expect(await readFile(join(dir, 'Docs', 'Work', 'a.txt'), 'utf8')).toBe('012')
    expect(await readFile(join(dir, 'Docs', 'Work', 'a (1).txt'), 'utf8')).toBe('345')
    expect(await readFile(join(dir, '_', '_', 'escape', '_'), 'utf8')).toBe('678')
    expect(await readFile(join(dir, 'Deep Scan', 'jpg', 'x.jpg'), 'utf8')).toBe('9ab')
    expect(await readFile(join(dir, 'small.txt'), 'utf8')).toBe('hi')
    expect((await stat(join(dir, 'Docs', 'Work', 'a.txt'))).mtimeMs).toBe(mtime)
    expect(await readdir(join(dir, '..'))).not.toContain('escape')
  })

  it('reports a file that could not be read instead of hiding it', async () => {
    const res = await recoverFiles([file({ name: 'bad.bin' })], dir, async () => {
      throw new Error('disk read failed')
    })
    expect(res.recovered).toBe(0)
    expect(res.failed).toEqual([{ name: 'bad.bin', error: 'disk read failed' }])
  })

  it('never overwrites an existing file', async () => {
    await writeFile(join(dir, 'a.txt'), 'original')
    await recoverFiles([file({})], dir, read)
    expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('original')
    expect(await readFile(join(dir, 'a (1).txt'), 'utf8')).toBe('012')
  })
})

describe('result filtering', () => {
  const files = [
    file({ id: 1, name: 'b.jpg', category: 'image', size: 50 }),
    file({ id: 2, name: 'a.mp4', category: 'video', size: 500, status: 'carved' }),
    file({ id: 3, name: 'c.jpg', category: 'image', size: 5, dir: 'Holiday' })
  ]
  it('filters by category, size and text, sorts, and counts facets over everything', () => {
    const p = queryResults(files, { categories: ['image'], sort: { key: 'size', dir: 'desc' } }, 0, 10)
    expect(p.rows.map((r) => r.id)).toEqual([1, 3])
    expect(p.facets.category).toEqual({ image: 2, video: 1 })
    expect(p.facets.status).toEqual({ deleted: 2, carved: 1 })
    expect(queryResults(files, { text: 'holi' }, 0, 10).rows.map((r) => r.id)).toEqual([3])
    expect(queryResults(files, { minSize: 10, maxSize: 100 }, 0, 10).rows.map((r) => r.id)).toEqual([1])
    expect(queryResults(files, { sort: { key: 'name', dir: 'asc' } }, 1, 1)).toMatchObject({ total: 3, rows: [{ id: 1 }] })
  })
})

describe('Windows disk listing', () => {
  it('maps numeric enums, letters and volumes', () => {
    const json = JSON.stringify({
      disks: [{ Number: 2, FriendlyName: 'USB Stick', Size: 1000, BusType: 7, PartitionStyle: 1, LogicalSectorSize: 512, IsSystem: false, IsBoot: false }],
      partitions: [
        { DiskNumber: 2, PartitionNumber: 2, Offset: 600, Size: 400, Type: 'IFS', Letter: null },
        { DiskNumber: 2, PartitionNumber: 1, Offset: 100, Size: 500, Type: 'FAT32', Letter: 'e' }
      ],
      volumes: [{ Letter: 'E', FileSystemLabel: 'CAMERA', FileSystem: 'FAT32' }]
    })
    const [d] = parseDiskJson(json)
    expect(d).toMatchObject({ busType: 'USB', partitionStyle: 'MBR' })
    expect(d!.partitions.map((p) => [p.number, p.letter, p.label, p.fileSystem])).toEqual([
      [1, 'E', 'CAMERA', 'FAT32'],
      [2, null, null, null]
    ])
  })
})
