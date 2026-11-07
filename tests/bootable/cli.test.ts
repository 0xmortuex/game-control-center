import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCli, type CliIo } from '../../src/cli/run'
import { parseIds, parseResults, type ResultsFile } from '../../src/cli/results'
import { discoverSize, volumeSizeFromBoot } from '../../src/cli/size'
import { BufferDevice, openDevice, type BlockDevice, type OpenOptions } from '../../src/engine/device'
import { dirent, makeFat, sampleJpeg, samplePng } from '../util/images'

const PART_LBA = 2048

/** MBR disk with one FAT16 partition: KEEP.TXT (existing), Photo.png (deleted), and a JPEG in a free cluster. */
function buildDisk() {
  const f = makeFat(16)
  const png = samplePng()
  const jpg = sampleJpeg()
  const keep = Buffer.from('keep me')
  f.writeCluster(3, keep)
  f.setFat(3, 0xffff)
  f.writeCluster(4, png)
  f.writeCluster(20, jpg) // never referenced: only Deep Scan can find it
  f.writeRoot([...dirent('KEEP.TXT', { cluster: 3, size: keep.length }), ...dirent('PHOTO~1.PNG', { deleted: true, cluster: 4, size: png.length, longName: 'Photo.png' })])
  const vol = f.img
  const disk = Buffer.alloc(PART_LBA * 512 + vol.length + 64 * 512)
  vol.copy(disk, PART_LBA * 512)
  const o = 446
  disk[o + 4] = 0x06
  disk.writeUInt32LE(PART_LBA, o + 8)
  disk.writeUInt32LE(vol.length / 512, o + 12)
  disk[510] = 0x55
  disk[511] = 0xaa
  return { disk, vol, png, jpg, keep, jpgOffset: PART_LBA * 512 + f.clusterOffset(20) }
}

interface Captured {
  io: CliIo
  out(): string
  err(): string
}

function capture(extra: Partial<CliIo> = {}): Captured {
  let o = ''
  let e = ''
  return {
    io: {
      stdout: (t) => void (o += t),
      stderr: (t) => void (e += t),
      // Distinct GUIDs: the output folder is never on the same volume as a source letter here.
      guidsOf: async (paths) => paths.map((_p, i) => `\\\\?\\volume{${i}}\\`),
      probeLetters: [],
      ...extra
    },
    out: () => o,
    err: () => e
  }
}

const enoent = (p: string) => Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: 'ENOENT' })

/** Raw paths map to in-memory devices; everything else is a real file. */
function fakeOpen(raw: Record<string, Buffer | Error>) {
  return async (path: string, opts: OpenOptions): Promise<BlockDevice> => {
    if (!path.startsWith('\\\\.\\')) return openDevice(path, opts)
    const v = raw[path]
    if (!v) throw enoent(path)
    if (v instanceof Error) throw v
    if (!opts.size) throw new Error('raw device opened without a size')
    return new BufferDevice(v, path)
  }
}

let dir: string
let imgPath: string
let d: ReturnType<typeof buildDisk>

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'drivekit-cli-test-'))
  d = buildDisk()
  imgPath = join(dir, 'disk.img')
  await writeFile(imgPath, d.disk)
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function loadResults(p: string): Promise<ResultsFile> {
  return parseResults(await readFile(p, 'utf8'))
}

describe('drivekit-cli layout', () => {
  it('prints the partition table of an image', async () => {
    const c = capture()
    expect(await runCli(['layout', imgPath], c.io)).toBe(0)
    expect(c.out()).toContain('Partition table: MBR')
    expect(c.out()).toMatch(/1\s+offset\s+1048576\s+.*FAT16\s+type 06/)
    expect(c.out()).toContain(`(${d.disk.length} bytes)`)
  })

  it('works on a raw disk without being told its size, and finds its drive letters', async () => {
    const c = capture({ open: fakeOpen({ '\\\\.\\PhysicalDrive0': d.disk, '\\\\.\\E:': d.vol, '\\\\.\\F:': makeFat(32).img }), probeLetters: ['E', 'F', 'G'] })
    expect(await runCli(['layout', '0'], c.io)).toBe(0)
    expect(c.out()).toContain('\\\\.\\PhysicalDrive0')
    expect(c.out()).toContain('Size: at least')
    expect(c.out()).toContain('end of the last partition')
    expect(c.out()).toContain('Drive letters on this source: E:\n')
  })
})

describe('drivekit-cli scan', () => {
  it('quick scan lists the deleted file, numbered, and saves the results', async () => {
    const out = join(dir, 'quick.json')
    const c = capture()
    expect(await runCli(['scan', imgPath, '--quick', '--out', out], c.io)).toBe(0)
    expect(c.out()).toMatch(/\s+1\s+deleted\s+.*Partition 1\/Photo\.png/)
    expect(c.out()).not.toContain('KEEP.TXT')
    expect(c.out()).toContain(`1 file(s) found. Results saved to ${out}`)
    const r = await loadResults(out)
    expect(r.source).toMatchObject({ kind: 'image', size: d.disk.length, letters: [] })
    expect(r.files.map((f) => [f.id, f.name, f.status])).toEqual([[1, 'Photo.png', 'deleted']])
    // Extents are absolute disk offsets, not partition-relative.
    expect(r.files[0]!.extents[0]!.offset).toBeGreaterThan(PART_LBA * 512)
  })

  it('--existing also lists files that are not deleted', async () => {
    const out = join(dir, 'existing.json')
    const c = capture()
    expect(await runCli(['scan', imgPath, '--quick', '--existing', '--out', out], c.io)).toBe(0)
    expect((await loadResults(out)).files.map((f) => f.name).sort()).toEqual(['KEEP.TXT', 'Photo.png'])
  })

  it('deep scan finds files by content', async () => {
    const out = join(dir, 'deep.json')
    const c = capture()
    expect(await runCli(['scan', imgPath, '--deep', '--out', out], c.io)).toBe(0)
    const r = await loadResults(out)
    expect(r.files.map((f) => [f.status, f.ext]).sort()).toEqual([
      ['carved', 'jpg'],
      ['carved', 'png']
    ])
    expect(r.files.find((f) => f.ext === 'jpg')!.extents).toEqual([{ offset: d.jpgOffset, length: d.jpg.length }])
    expect(c.out()).toMatch(/by content.*Deep Scan|by content\s+.*jpg\/file_/)
    expect(c.err()).toContain('[1/1] Deep Scan')
  })

  it('quick + deep (the default) keeps the named copy and adds what only Deep Scan found', async () => {
    const out = join(dir, 'both.json')
    const c = capture()
    expect(await runCli(['scan', imgPath, '--out', out], c.io)).toBe(0)
    const r = await loadResults(out)
    expect(r.files.map((f) => [f.id, f.status, f.ext])).toEqual([
      [1, 'deleted', 'png'],
      [2, 'carved', 'jpg']
    ])
  })

  it('scans only the given range', async () => {
    const out = join(dir, 'range.json')
    const c = capture()
    // Only the partition: Quick Scan is not given a volume label then.
    expect(await runCli(['scan', imgPath, '--quick', '--offset', String(PART_LBA * 512), '--size', String(d.vol.length), '--out', out], c.io)).toBe(0)
    const r = await loadResults(out)
    expect(r.range).toEqual({ offset: PART_LBA * 512, size: d.vol.length })
    expect(r.files[0]!.volume).toBeUndefined()
  })

  it('reports NTFS and unknown partitions in notes instead of failing', async () => {
    const c = capture()
    const blank = join(dir, 'blank.img')
    const img = Buffer.alloc(4096 * 512)
    img[446 + 4] = 0x07
    img.writeUInt32LE(8, 446 + 8)
    img.writeUInt32LE(100, 446 + 12)
    img[510] = 0x55
    img[511] = 0xaa
    await writeFile(blank, img)
    expect(await runCli(['scan', blank, '--quick', '--out', join(dir, 'blank.json')], c.io)).toBe(0)
    expect(c.out()).toContain('Partition 1: no FAT or exFAT file system found')
  })

  it('refuses to save the results file onto the drive being scanned', async () => {
    const c = capture({ open: fakeOpen({ '\\\\.\\E:': d.vol }) })
    expect(await runCli(['scan', 'E:', '--quick', '--out', 'E:\\results.json'], c.io)).toBe(1)
    expect(c.err()).toContain("Can't save to E:")
  })

  it('reads a raw volume, sizing it from its boot sector', async () => {
    const out = join(dir, 'vol.json')
    const c = capture({ open: fakeOpen({ '\\\\.\\E:': d.vol }) })
    expect(await runCli(['scan', 'E:', '--quick', '--out', out], c.io)).toBe(0)
    expect(c.out()).toContain('from the file system boot sector')
    const r = await loadResults(out)
    expect(r.source).toMatchObject({ path: '\\\\.\\E:', kind: 'volume', size: d.vol.length, letters: ['E'] })
  })
})

describe('drivekit-cli recover', () => {
  it('recovers all files with their exact contents', async () => {
    const res = join(dir, 'all.json')
    expect(await runCli(['scan', imgPath, '--out', res], capture().io)).toBe(0)
    const outDir = join(dir, 'rec-all')
    const c = capture()
    expect(await runCli(['recover', res, 'all', outDir], c.io)).toBe(0)
    expect(c.out()).toContain('Recovered 2 of 2 file(s)')
    expect((await readFile(join(outDir, 'Partition 1', 'Photo.png'))).equals(d.png)).toBe(true)
    const carved = await readdir(join(outDir, 'Deep Scan', 'jpg'))
    expect(carved).toHaveLength(1)
    expect((await readFile(join(outDir, 'Deep Scan', 'jpg', carved[0]!))).equals(d.jpg)).toBe(true)
  })

  it('recovers only the chosen numbers', async () => {
    const res = join(dir, 'pick.json')
    expect(await runCli(['scan', imgPath, '--out', res], capture().io)).toBe(0)
    const outDir = join(dir, 'rec-pick')
    const c = capture()
    expect(await runCli(['recover', res, '2', outDir], c.io)).toBe(0)
    expect(c.out()).toContain('Recovered 1 of 1 file(s)')
    expect(await readdir(outDir)).toEqual(['Deep Scan'])
  })

  it('recovers from a raw disk, and refuses a folder on one of its drives', async () => {
    const open = fakeOpen({ '\\\\.\\PhysicalDrive0': d.disk, '\\\\.\\E:': d.vol })
    const res = join(dir, 'raw.json')
    expect(await runCli(['scan', 'PhysicalDrive0', '--quick', '--out', res], capture({ open, probeLetters: ['E'] }).io)).toBe(0)
    expect((await loadResults(res)).source).toMatchObject({ path: '\\\\.\\PhysicalDrive0', kind: 'disk', letters: ['E'] })

    const bad = capture({ open, probeLetters: ['E'] })
    expect(await runCli(['recover', res, 'all', 'E:\\Recovered'], bad.io)).toBe(1)
    expect(bad.err()).toContain("Can't save to E:")

    const outDir = join(dir, 'rec-raw')
    const ok = capture({ open, probeLetters: ['E'] })
    expect(await runCli(['recover', res, 'all', outDir], ok.io)).toBe(0)
    expect((await readFile(join(outDir, 'Partition 1', 'Photo.png'))).equals(d.png)).toBe(true)
  })

  it('refuses when the volume GUIDs show the folder is on the source drive', async () => {
    const open = fakeOpen({ '\\\\.\\PhysicalDrive0': d.disk, '\\\\.\\E:': d.vol })
    const res = join(dir, 'guid.json')
    expect(await runCli(['scan', '0', '--quick', '--out', res], capture({ open, probeLetters: ['E'] }).io)).toBe(0)
    const c = capture({ open, probeLetters: ['E'], guidsOf: async (paths) => paths.map(() => '\\\\?\\volume{same}\\') })
    expect(await runCli(['recover', res, 'all', join(dir, 'rec-guid')], c.io)).toBe(1)
    expect(c.err()).toContain("Can't save to E:")
  })

  it('rejects bad numbers and broken results files', async () => {
    const res = join(dir, 'ids.json')
    expect(await runCli(['scan', imgPath, '--out', res], capture().io)).toBe(0)
    for (const [spec, msg] of [
      ['abc', 'Invalid file numbers'],
      ['7', 'no file number 7'],
      ['2-1', 'Invalid range']
    ]) {
      const c = capture()
      expect(await runCli(['recover', res, spec!, join(dir, 'x')], c.io)).toBe(1)
      expect(c.err()).toContain(msg)
    }
    const broken = join(dir, 'broken.json')
    const r = JSON.parse(await readFile(res, 'utf8')) as ResultsFile
    r.files[0]!.extents = [{ offset: r.source.size, length: 10 }]
    await writeFile(broken, JSON.stringify(r))
    const c = capture()
    expect(await runCli(['recover', broken, 'all', join(dir, 'x')], c.io)).toBe(1)
    expect(c.err()).toContain('outside the source')
    await writeFile(broken, '{"format":"something-else"}')
    const c2 = capture()
    expect(await runCli(['recover', broken, 'all', join(dir, 'x')], c2.io)).toBe(1)
    expect(c2.err()).toContain('Not a valid DriveKit results file')
  })
})

describe('drivekit-cli list and arguments', () => {
  it('lists the disks that exist and skips missing numbers', async () => {
    const c = capture({ open: fakeOpen({ '\\\\.\\PhysicalDrive0': d.disk, '\\\\.\\PhysicalDrive2': d.vol }), maxDisk: 4 })
    expect(await runCli(['list'], c.io)).toBe(0)
    const lines = c.out().trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^Disk 0\s+at least .*MBR\s+1:FAT16/)
    expect(lines[1]).toMatch(/^Disk 2\s+\d.*no table\s+1:FAT16/)
  })

  it('says to run as administrator when access is denied', async () => {
    const denied = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
    const c = capture({ open: fakeOpen({ '\\\\.\\PhysicalDrive0': denied }) })
    expect(await runCli(['list'], c.io)).toBe(1)
    expect(c.err()).toContain('Run this tool as administrator')
  })

  it('refuses bad arguments with exit code 2', async () => {
    const cases: [string[], string][] = [
      [['frobnicate'], 'Unknown command'],
      [['scan'], 'exactly one source'],
      [['scan', imgPath, '--offset'], '--offset needs a value'],
      [['scan', imgPath, '--offset', 'ten'], '--offset must be a number'],
      [['scan', imgPath, '--offset', '1', '--size', String(d.disk.length)], 'outside the source'],
      [['scan', imgPath, '--bogus'], 'Unknown option --bogus'],
      [['layout', imgPath, '--sector', '1000'], '--sector must be a power of two'],
      [['recover', 'a.json', 'all'], 'recover needs'],
      [['list', 'extra'], 'list takes no arguments']
    ]
    for (const [argv, msg] of cases) {
      const c = capture()
      expect(await runCli(argv, c.io), argv.join(' ')).toBe(2)
      expect(c.err()).toContain(msg)
    }
    const h = capture()
    expect(await runCli(['help'], h.io)).toBe(0)
    expect(h.out()).toContain('drivekit-cli recover')
  })

  it('fails clearly on a raw disk with no size information unless --disk-size is given', async () => {
    const blank = Buffer.alloc(1 << 20)
    const c = capture({ open: fakeOpen({ '\\\\.\\PhysicalDrive3': blank }) })
    expect(await runCli(['layout', '3'], c.io)).toBe(1)
    expect(c.err()).toContain('Pass --disk-size')
    const c2 = capture({ open: fakeOpen({ '\\\\.\\PhysicalDrive3': blank }) })
    expect(await runCli(['layout', '3', '--disk-size', '1M'], c2.io)).toBe(0)
    expect(c2.out()).toContain('from the --disk-size')
  })
})

describe('size discovery and parsing helpers', () => {
  it('reads the exact size of a GPT disk from the backup header location', async () => {
    const sectors = 4096
    const img = Buffer.alloc(64 * 512)
    img[446 + 4] = 0xee
    img[510] = 0x55
    img[511] = 0xaa
    img.write('EFI PART', 512, 'latin1')
    img.writeBigUInt64LE(BigInt(sectors - 1), 512 + 32) // AlternateLBA
    img.writeBigUInt64LE(BigInt(sectors - 34), 512 + 48) // LastUsableLBA
    expect(await discoverSize(new BufferDevice(img))).toEqual({ size: sectors * 512, exact: true, how: 'GPT backup header location' })
  })

  it('reads volume sizes from FAT, NTFS and exFAT boot sectors', () => {
    expect(volumeSizeFromBoot(makeFat(16).img.subarray(0, 512))).toBe(20000 * 512)
    expect(volumeSizeFromBoot(makeFat(32).img.subarray(0, 512))).toBe(70000 * 512)
    const ntfs = Buffer.alloc(512)
    ntfs.write('NTFS    ', 3, 'latin1')
    ntfs.writeUInt16LE(512, 11)
    ntfs.writeBigUInt64LE(999n, 0x28)
    ntfs[510] = 0x55
    ntfs[511] = 0xaa
    expect(volumeSizeFromBoot(ntfs)).toBe(1000 * 512)
    expect(volumeSizeFromBoot(Buffer.alloc(512))).toBeNull()
  })

  it('parses file number lists', () => {
    const known = new Set([1, 2, 3, 4, 5, 10])
    expect(parseIds('all', known)).toBe('all')
    expect(parseIds('1, 3-5,10', known)).toEqual([1, 3, 4, 5, 10])
    expect(() => parseIds('6', known)).toThrow('no file number 6')
    expect(() => parseIds('1;2', known)).toThrow('Invalid file numbers')
  })
})

describe('results file source paths', () => {
  const results = (source: Record<string, unknown>) =>
    JSON.stringify({ format: 'drivekit-scan-results', version: 1, createdAt: '', source: { size: 1024 * 1024, sectorSize: 512, letters: [], ...source }, range: { offset: 0, size: 1024 * 1024 }, files: [] })

  it('accepts paths that match their kind', () => {
    expect(parseResults(results({ kind: 'disk', path: '\\\\.\\PhysicalDrive1' })).source.path).toBe('\\\\.\\PhysicalDrive1')
    expect(parseResults(results({ kind: 'volume', path: '\\\\.\\e:' })).source.kind).toBe('volume')
    expect(parseResults(results({ kind: 'image', path: 'D:\\images\\disk.img' })).source.kind).toBe('image')
  })

  it('refuses a raw device disguised as an image, and paths of the wrong kind', () => {
    for (const [kind, path] of [
      ['image', '\\\\.\\C:'],
      ['image', '\\\\.\\PhysicalDrive0'],
      ['image', '\\\\?\\GLOBALROOT\\Device\\Harddisk0\\Partition1'],
      ['image', '//./C:'],
      ['image', '\\\\.\\HarddiskVolume3'],
      ['image', ''],
      ['disk', '\\\\.\\C:'],
      ['disk', 'D:\\disk.img'],
      ['disk', '\\\\.\\PhysicalDrive0\\x'],
      ['volume', '\\\\.\\PhysicalDrive0'],
      ['volume', 'C:'],
      ['volume', '\\\\.\\CD:']
    ] as const) {
      expect(() => parseResults(results({ kind, path })), `${kind} ${path}`).toThrow(/Not a valid DriveKit results file: source\.path/)
    }
    expect(() => parseResults(results({ kind: 'file', path: 'D:\\x.img' }))).toThrow('source.kind')
  })

  it('recover gives a clear error (not a crash) for a volume source with a disk path', async () => {
    const res = join(dir, 'vol-disk.json')
    await writeFile(res, results({ kind: 'volume', path: '\\\\.\\PhysicalDrive0' }))
    const c = capture()
    expect(await runCli(['recover', res, 'all', join(dir, 'x')], c.io)).toBe(1)
    expect(c.err()).toContain('is not a volume path')
    expect(c.err()).not.toContain('Cannot read properties')
  })

  it('recover refuses an edited file that points an "image" at the Windows drive', async () => {
    const res = join(dir, 'img-raw.json')
    await writeFile(res, results({ kind: 'image', path: '\\\\.\\C:' }))
    const c = capture()
    expect(await runCli(['recover', res, 'all', join(dir, 'x')], c.io)).toBe(1)
    expect(c.err()).toContain('is a device path, not an image file')
  })
})

describe('drive letters of partitions DriveKit cannot read', () => {
  const SECTORS = 20000

  /** MBR disk with one partition at PART_LBA whose raw first sector is `head`. */
  function diskWith(head: Buffer, type = 0x07) {
    const disk = Buffer.alloc((PART_LBA + SECTORS + 64) * 512)
    head.copy(disk, PART_LBA * 512)
    disk[446 + 4] = type
    disk.writeUInt32LE(PART_LBA, 446 + 8)
    disk.writeUInt32LE(SECTORS, 446 + 12)
    disk[510] = 0x55
    disk[511] = 0xaa
    return disk
  }

  function sector(oem: string) {
    const b = Buffer.alloc(512, 0x5a)
    b.write(oem, 3, 'latin1')
    b[510] = 0x55
    b[511] = 0xaa
    return b
  }

  /** What \\.\E: shows for an unlocked BitLocker volume: the decrypted file system, placed at `lba`. */
  function decryptedVolume(lba: number, sectors = SECTORS) {
    const v = makeFat(16).img
    v.writeUInt32LE(lba, 0x1c)
    v.writeUInt16LE(sectors, 0x13)
    return v
  }

  it('ties an unlocked BitLocker volume to its partition by offset and length', async () => {
    const disk = diskWith(sector('-FVE-FS-'))
    const c = capture({ open: fakeOpen({ '\\\\.\\PhysicalDrive0': disk, '\\\\.\\E:': decryptedVolume(PART_LBA), '\\\\.\\F:': decryptedVolume(PART_LBA, 1000) }), probeLetters: ['E', 'F'] })
    expect(await runCli(['layout', '0'], c.io)).toBe(0)
    // F: starts at the same offset on some other disk but is a different size: not this partition.
    expect(c.out()).toContain('Drive letters on this source: E:\n')
    expect(c.err()).not.toContain("file system DriveKit can't read")
  })

  it('matches a ReFS (or any unknown) volume by its first sector', async () => {
    const head = sector('ReFS\0\0\0\0')
    const c = capture({ open: fakeOpen({ '\\\\.\\PhysicalDrive0': diskWith(head), '\\\\.\\G:': head }), probeLetters: ['E', 'G'] })
    expect(await runCli(['layout', '0'], c.io)).toBe(0)
    expect(c.out()).toContain('Drive letters on this source: G:\n')
  })

  it('warns when an unknown partition cannot be tied to any letter, and recover refuses its letter once found', async () => {
    const disk = diskWith(sector('-FVE-FS-'))
    const c = capture({ open: fakeOpen({ '\\\\.\\PhysicalDrive0': disk }), probeLetters: ['E'] })
    expect(await runCli(['layout', '0'], c.io)).toBe(0)
    expect(c.err()).toContain("partition 1 on this disk has a file system DriveKit can't read")

    const res = join(dir, 'bitlocker.json')
    await writeFile(res, JSON.stringify({ format: 'drivekit-scan-results', version: 1, createdAt: '', source: { path: '\\\\.\\PhysicalDrive0', kind: 'disk', size: disk.length, sectorSize: 512, letters: [] }, range: { offset: 0, size: disk.length }, files: [{ id: 1, origin: 'carved', status: 'carved', name: 'a.bin', dir: '', ext: 'bin', category: 'other', size: 1, quality: 'unknown', extents: [{ offset: 0, length: 1 }] }] }))
    const r = capture({ open: fakeOpen({ '\\\\.\\PhysicalDrive0': disk, '\\\\.\\E:': decryptedVolume(PART_LBA) }), probeLetters: ['E'] })
    expect(await runCli(['recover', res, 'all', 'E:\\Recovered'], r.io)).toBe(1)
    expect(r.err()).toContain("Can't save to E:")
  })
})
