import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { SpaceTree } from '../src/main/tools/space'
import type { WalkIo, DirEntry, StatInfo } from '../src/main/tools/walk'
import { applyFixups, describeRecord, parseBoot, parseRecord, parseRuns, NtfsFormatError } from '../src/main/tools/mft/ntfs'
import { locateMft, scanMft, MftScanCancelledError } from '../src/main/tools/mft/scan'
import { REPARSE_CLOUD, REPARSE_MOUNT_POINT, REPARSE_SYMLINK, applyWriteFixups, buildRecord, buildVolume, encodeRuns, type RecordSpec } from './mft-fixture'

const MIB = 1024 * 1024

describe('NTFS boot sector', () => {
  it('reads sector, cluster and record sizes and where the $MFT is', () => {
    const v = buildVolume({}, { sectorsPerCluster: 8 })
    const boot = parseBoot(v.image.subarray(0, 4096))
    expect(boot).toMatchObject({ bytesPerSector: 512, bytesPerCluster: 4096, recordSize: 1024 })
    expect(boot.mftLcn * boot.bytesPerCluster).toBeGreaterThan(0)
  })
  it('reads a record size given as a number of clusters', () => {
    const v = buildVolume({}, { recordSize: 4096, sectorsPerCluster: 1, bytesPerSector: 4096 })
    expect(parseBoot(v.image.subarray(0, 4096)).recordSize).toBe(4096)
  })
  it('refuses a volume that is not NTFS, and numbers that make no sense', () => {
    const v = buildVolume({})
    const fat = Buffer.from(v.image.subarray(0, 4096))
    fat.write('MSDOS5.0', 3, 'ascii')
    expect(() => parseBoot(fat)).toThrow(/not NTFS/)
    const odd = Buffer.from(v.image.subarray(0, 4096))
    odd.writeUInt16LE(500, 0x0b)
    expect(() => parseBoot(odd)).toThrow(NtfsFormatError)
    const out = Buffer.from(v.image.subarray(0, 4096))
    out.writeUInt32LE(0xfffffff, 0x30)
    expect(() => parseBoot(out)).toThrow(/not inside the volume/)
  })
})

describe('file records', () => {
  const rs = 1024
  const make = (spec: RecordSpec, extra: Buffer[] = []): Buffer => {
    const r = buildRecord(spec, rs, extra)
    applyWriteFixups(r)
    return r
  }

  it('undoes the update sequence, and refuses a record whose strides do not carry it', () => {
    const raw = buildRecord({ names: [{ parent: 5, name: 'a.txt' }], size: 10 }, rs)
    raw[510] = 0xab
    raw[511] = 0xcd
    raw[1022] = 0x12
    raw[1023] = 0x34
    const r = Buffer.from(raw)
    applyWriteFixups(r)
    expect(r.readUInt16LE(510)).not.toBe(0xcdab)
    expect(applyFixups(r, 0, rs)).toBe(true)
    expect([r[510], r[511], r[1022], r[1023]]).toEqual([0xab, 0xcd, 0x12, 0x34])
    const torn = Buffer.from(raw)
    applyWriteFixups(torn)
    torn.writeUInt16LE(0x1111, 1022)
    expect(applyFixups(torn, 0, rs)).toBe(false)
  })

  it('reads names, ignoring the DOS alias, and the size of the unnamed stream only', () => {
    const r = make({
      names: [{ parent: 40, name: 'Report final.docx', namespace: 1 }, { parent: 40, name: 'REPORT~1.DOC', namespace: 2 }, { parent: 41, name: 'Link.docx', namespace: 1 }],
      size: 300,
      stream: { name: 'Zone.Identifier', size: 99999 }
    })
    applyFixups(r, 0, rs)
    const p = parseRecord(r, 0, rs)
    expect(p).toMatchObject({ inUse: true, isDirectory: false, base: 0, dataSize: 300, reparseTag: null })
    expect(p?.names.map((n) => [n.parent, n.name])).toEqual([[40, 'Report final.docx'], [41, 'Link.docx']])
  })

  it('knows a folder, a deleted record, a reparse tag and an extension record', () => {
    const dir = make({ names: [{ parent: 5, name: 'Users' }], dir: true })
    applyFixups(dir, 0, rs)
    expect(parseRecord(dir, 0, rs)).toMatchObject({ isDirectory: true, inUse: true })
    const gone = make({ names: [{ parent: 5, name: 'x' }], size: 1, inUse: false })
    applyFixups(gone, 0, rs)
    expect(parseRecord(gone, 0, rs)?.inUse).toBe(false)
    const link = make({ names: [{ parent: 5, name: 'j' }], dir: true, reparse: REPARSE_MOUNT_POINT })
    applyFixups(link, 0, rs)
    expect(parseRecord(link, 0, rs)?.reparseTag).toBe(REPARSE_MOUNT_POINT)
    const ext = make({ names: [], base: 77 })
    applyFixups(ext, 0, rs)
    expect(parseRecord(ext, 0, rs)).toMatchObject({ base: 77, names: [] })
  })

  it('returns null for anything that is not a record', () => {
    expect(parseRecord(Buffer.alloc(rs), 0, rs)).toBeNull()
    const bad = buildRecord({ names: [{ parent: 5, name: 'a' }], size: 1 }, rs)
    bad.writeUInt16LE(0xff00, 0x14)
    expect(parseRecord(bad, 0, rs)).toBeNull()
  })

  it('does not run past a record whose attribute lengths lie', () => {
    const r = buildRecord({ names: [{ parent: 5, name: 'a.txt' }], size: 10 }, rs)
    r.writeUInt32LE(0x7fff0000, 0x38 + 4) // the first attribute claims a huge length
    applyWriteFixups(r)
    applyFixups(r, 0, rs)
    expect(parseRecord(r, 0, rs)?.names).toEqual([])
  })
})

describe('describing a record', () => {
  it('lists every attribute, every name with the parent sequence, and the DOS names the scanner ignores', () => {
    const rs = 1024
    const r = buildRecord({ names: [{ parent: 40, name: 'Long name.txt' }, { parent: 40, name: 'LONGNA~1.TXT', namespace: 2 }], size: 300, reparse: REPARSE_CLOUD }, rs, [])
    applyWriteFixups(r)
    applyFixups(r, 0, rs)
    const f = describeRecord(r, 0, rs)
    expect(f).toMatchObject({ inUse: true, isDirectory: false, base: 0, dataSize: 300, reparseTag: REPARSE_CLOUD, hasAttributeList: false, sequence: 1 })
    expect(f?.names).toEqual([
      { parent: 40, parentSequence: 1, name: 'Long name.txt', namespace: 1 },
      { parent: 40, parentSequence: 1, name: 'LONGNA~1.TXT', namespace: 2 }
    ])
    expect(f?.attributes.map((a) => [a.type, a.nonResident])).toEqual([[0x30, false], [0x30, false], [0x80, false], [0xc0, false]])
    expect(describeRecord(Buffer.alloc(rs), 0, rs)).toBeNull()
  })
})

describe('run lists', () => {
  it('decodes runs with signed offsets and sparse runs', () => {
    const bytes = encodeRuns([{ lcn: 100, clusters: 10 }, { lcn: 40, clusters: 5 }, { lcn: null, clusters: 8 }, { lcn: 1000, clusters: 300 }])
    expect(parseRuns(bytes, 0, bytes.length)).toEqual([{ lcn: 100, clusters: 10 }, { lcn: 40, clusters: 5 }, { lcn: null, clusters: 8 }, { lcn: 1000, clusters: 300 }])
  })
  it('refuses a damaged list', () => {
    expect(() => parseRuns(Buffer.from([0x31, 0x05]), 0, 2)).toThrow(NtfsFormatError)
    expect(() => parseRuns(Buffer.from([0x11, 0x05, 0x80]), 0, 3)).toThrow(/before the start/)
  })
})

describe('finding the $MFT', () => {
  it('follows a fragmented $MFT', async () => {
    const files: Record<number, RecordSpec> = {}
    for (let i = 30; i < 150; i++) files[i] = { names: [{ parent: 5, name: `f${i}.txt` }], size: 100 }
    const v = buildVolume(files, { fragments: 4 })
    const located = await locateMft(v.source)
    expect(located.runs.length).toBe(4)
    const r = await scanMft(v.source, located)
    expect(r.stats.files).toBe(120)
  })

  it('reads the rest of the run list from an extension record of the $MFT', async () => {
    const files: Record<number, RecordSpec> = {}
    for (let i = 30; i < 400; i++) files[i] = { names: [{ parent: 5, name: `f${i}.txt` }], size: 100 }
    const v = buildVolume(files, { fragments: 3, continued: true })
    const located = await locateMft(v.source)
    expect(located.runs.length).toBe(3)
    expect((await scanMft(v.source, located)).stats.files).toBe(370)
  })

  it('reads an attribute list that is kept in clusters of its own, as on a drive used for years', async () => {
    const files: Record<number, RecordSpec> = {}
    for (let i = 30; i < 400; i++) files[i] = { names: [{ parent: 5, name: `f${i}.txt` }], size: 100 }
    const v = buildVolume(files, { fragments: 3, continued: true, nonResidentList: true })
    const located = await locateMft(v.source)
    expect(located.runs.length).toBe(3)
    expect((await scanMft(v.source, located)).stats.files).toBe(370)
  })

  it('refuses what is not a sound NTFS volume, naming the problem', async () => {
    const v = buildVolume({})
    const bad = Buffer.from(v.image)
    bad.writeUInt32LE(0, v.bytesPerCluster * 4) // wipe the signature of record 0
    const source = { readAt: async (p: number, l: number) => Buffer.from(bad.subarray(p, p + l)) }
    await expect(locateMft(source)).rejects.toThrow(/\$MFT record/)
  })
})

describe('what a scan counts', () => {
  const A = 30
  const scan = async (records: Record<number, RecordSpec>, chunkBytes?: number) => {
    const v = buildVolume(records, { sectorsPerCluster: 1 })
    return scanMft(v.source, await locateMft(v.source), { chunkBytes })
  }
  const dirOf = (r: Awaited<ReturnType<typeof scan>>, ref: number) => r.dirs.find((d) => d.ref === ref)

  it('totals the files of each folder, with their types, and keeps the big ones', async () => {
    const r = await scan({
      [A]: { names: [{ parent: 5, name: 'Games' }], dir: true },
      31: { names: [{ parent: A, name: 'movie.mp4' }], size: 5 * MIB },
      32: { names: [{ parent: A, name: 'readme.txt' }], size: 200 },
      33: { names: [{ parent: A, name: 'empty.bin' }], size: 0 }
    })
    const games = dirOf(r, A)
    expect(games).toMatchObject({ name: 'Games', parent: 5, files: 3, size: 5 * MIB + 200, smallFiles: 2, smallBytes: 200, links: 0, link: false })
    expect(r.bigFiles).toEqual([{ dir: A, name: 'movie.mp4', size: 5 * MIB, ty: 0 }])
    expect(games?.types?.[0]).toBe(5 * MIB) // video
    expect(games?.types?.[4]).toBe(200) // document
  })

  it('reads across chunk boundaries that cut a record in two', async () => {
    const files: Record<number, RecordSpec> = {}
    for (let i = 30; i < 130; i++) files[i] = { names: [{ parent: 5, name: `f${i}.dat` }], size: i }
    const whole = await scan(files)
    const cut = await scan(files, 1536) // one and a half records
    expect(cut.stats.files).toBe(100)
    expect(cut.dirs).toEqual(whole.dirs)
  })

  it('counts a hard-linked file in each folder it appears in', async () => {
    const r = await scan({
      30: { names: [{ parent: 5, name: 'a' }], dir: true },
      31: { names: [{ parent: 5, name: 'b' }], dir: true },
      32: { names: [{ parent: 30, name: 'one.dat' }, { parent: 31, name: 'two.dat' }], size: 700 }
    })
    expect(dirOf(r, 30)).toMatchObject({ files: 1, size: 700 })
    expect(dirOf(r, 31)).toMatchObject({ files: 1, size: 700 })
  })

  it('counts links without following them, and treats other reparse points as ordinary', async () => {
    const r = await scan({
      30: { names: [{ parent: 5, name: 'J' }], dir: true, reparse: REPARSE_MOUNT_POINT },
      31: { names: [{ parent: 5, name: 'sym.txt' }], size: 50, reparse: REPARSE_SYMLINK },
      32: { names: [{ parent: 5, name: 'cloud.txt' }], size: 70, reparse: REPARSE_CLOUD }
    })
    const root = dirOf(r, 5)
    expect(root).toMatchObject({ files: 1, size: 70, links: 1 })
    expect(dirOf(r, 30)?.link).toBe(true)
  })

  it('ignores deleted records, alternate streams and folders whose parents are gone', async () => {
    const r = await scan({
      30: { names: [{ parent: 5, name: 'live.txt' }], size: 10, stream: { name: 'ads', size: 999999 } },
      31: { names: [{ parent: 5, name: 'dead.txt' }], size: 20, inUse: false },
      32: { names: [{ parent: 90, name: 'orphan-dir' }], dir: true },
      33: { names: [{ parent: 32, name: 'in-orphan.txt' }], size: 40 },
      34: { names: [{ parent: 36, name: 'cycle-a' }], dir: true },
      36: { names: [{ parent: 34, name: 'cycle-b' }], dir: true }
    })
    expect(r.stats.files).toBe(1)
    expect(dirOf(r, 5)).toMatchObject({ files: 1, size: 10 })
    expect(r.dirs.map((d) => d.ref).sort((a, b) => a - b)).toEqual([5])
  })

  it('finds the size of a file whose data run list is kept in an extension record', async () => {
    const r = await scan({
      30: { names: [{ parent: 5, name: 'big.iso' }], sizeInExtension: { record: 60, size: 9 * MIB } }
    })
    expect(dirOf(r, 5)).toMatchObject({ files: 1, size: 9 * MIB })
    expect(r.bigFiles[0]).toMatchObject({ name: 'big.iso', size: 9 * MIB })
  })

  it('finds a file whose only name is in an extension record, whether its attribute list is resident or not', async () => {
    for (const nonResidentList of [false, true]) {
      const r = await scan({
        30: { names: [], size: 500, namesInExtension: { record: 60, names: [{ parent: 5, name: 'hidden.dat' }] }, nonResidentList }
      })
      expect(dirOf(r, 5), `nonResidentList ${nonResidentList}`).toMatchObject({ files: 1, size: 500 })
    }
  })

  it('counts a hard link whose second name is in an extension record in that other folder as well', async () => {
    const r = await scan({
      30: { names: [{ parent: 5, name: 'a' }], dir: true },
      31: { names: [{ parent: 5, name: 'b' }], dir: true },
      32: { names: [{ parent: 30, name: 'one.dat' }], size: 700, namesInExtension: { record: 61, names: [{ parent: 31, name: 'two.dat' }] } }
    })
    expect(dirOf(r, 30)).toMatchObject({ files: 1, size: 700 })
    expect(dirOf(r, 31)).toMatchObject({ files: 1, size: 700 })
    expect(r.stats.files).toBe(2)
  })

  it('keeps the whole subtree of a folder whose name is in an extension record', async () => {
    const r = await scan({
      30: { names: [], dir: true, namesInExtension: { record: 62, names: [{ parent: 5, name: 'Package' }] } },
      31: { names: [{ parent: 30, name: 'Assets' }], dir: true },
      32: { names: [{ parent: 31, name: 'icon.png' }], size: 40 }
    })
    expect(dirOf(r, 30)).toMatchObject({ name: 'Package', parent: 5 })
    expect(dirOf(r, 31)).toMatchObject({ name: 'Assets', files: 1, size: 40 })
    expect(r.stats.unplaced).toMatchObject({ lostDirs: 0, unnamedDirs: 0 })
  })

  it('takes both the names and the data size from one extension record', async () => {
    const r = await scan({
      30: { names: [], namesInExtension: { record: 63, names: [{ parent: 5, name: 'both.iso' }] }, sizeInExtension: { record: 63, size: 3 * MIB } }
    })
    expect(dirOf(r, 5)).toMatchObject({ files: 1, size: 3 * MIB })
    expect(r.bigFiles[0]).toMatchObject({ name: 'both.iso', size: 3 * MIB })
  })

  it('says what it could not place: unnamed records, and folders cut off from the root', async () => {
    const r = await scan({
      30: { names: [{ parent: 90, name: 'Lost' }], dir: true },
      31: { names: [{ parent: 30, name: 'deep' }], dir: true },
      32: { names: [{ parent: 31, name: 'f.txt' }], size: 9 },
      33: { names: [], dir: true },
      34: { names: [], size: 4 }
    })
    expect(r.stats.unplaced).toMatchObject({ lostDirs: 2, filesInLostDirs: 1, unnamedDirs: 1, unnamedFiles: 1, badFixup: 0, badHeader: 0 })
    expect(r.stats.unplaced?.lostRoots).toEqual([{ ref: 30, parent: 90, name: 'Lost' }])
  })

  it('counts records in use that fail the update-sequence check instead of dropping them silently', async () => {
    const v = buildVolume({ 30: { names: [{ parent: 5, name: 'a.txt' }], size: 1 }, 31: { names: [{ parent: 5, name: 'b.txt' }], size: 1 } }, { sectorsPerCluster: 1 })
    const boot = parseBoot(v.image.subarray(0, 4096))
    v.image.writeUInt16LE(0x1234, boot.mftLcn * boot.bytesPerCluster + 31 * boot.recordSize + 510)
    const r = await scanMft(v.source, await locateMft(v.source))
    expect(r.stats.files).toBe(1)
    expect(r.stats.unplaced?.badFixup).toBe(1)
  })

  it('refuses a run list that covers fewer records than the $MFT says it has', async () => {
    const files: Record<number, RecordSpec> = {}
    for (let i = 30; i < 100; i++) files[i] = { names: [{ parent: 5, name: `f${i}` }], size: 1 }
    const v = buildVolume(files, { sectorsPerCluster: 1, fragments: 2 })
    const located = await locateMft(v.source)
    await expect(scanMft(v.source, { ...located, runs: located.runs.slice(0, 1) })).rejects.toThrow(/covers only/)
  })

  it('keeps only the biggest 200 files of a folder and counts the rest as small files', async () => {
    const files: Record<number, RecordSpec> = { 30: { names: [{ parent: 5, name: 'Many' }], dir: true } }
    for (let i = 0; i < 260; i++) files[40 + i] = { names: [{ parent: 30, name: `v${i}.mp4` }], size: (2 + i) * MIB }
    const r = await scan(files)
    const many = dirOf(r, 30)
    expect(many?.files).toBe(260)
    expect(r.bigFiles.filter((f) => f.dir === 30)).toHaveLength(200)
    expect(Math.min(...r.bigFiles.map((f) => f.size))).toBe(62 * MIB) // the 60 smallest went to the small files
    expect(many?.smallFiles).toBe(60)
    expect(many?.size).toBe(Array.from({ length: 260 }, (_, i) => (2 + i) * MIB).reduce((a, b) => a + b, 0))
  })

  it('stops on cancel, and reports a disk that ends early', async () => {
    const files: Record<number, RecordSpec> = {}
    for (let i = 30; i < 200; i++) files[i] = { names: [{ parent: 5, name: `f${i}` }], size: 1 }
    const v = buildVolume(files, { sectorsPerCluster: 1 })
    const located = await locateMft(v.source)
    const ac = new AbortController()
    ac.abort()
    await expect(scanMft(v.source, located, { signal: ac.signal })).rejects.toThrow(MftScanCancelledError)
    const short = { readAt: async (p: number, l: number) => Buffer.from(v.image.subarray(p, Math.min(p + l, v.bytesPerCluster * 6))) }
    await expect(scanMft(short, located, {})).rejects.toThrow(/ended before/)
  })

  it('reports progress', async () => {
    const files: Record<number, RecordSpec> = {}
    for (let i = 30; i < 70000; i++) files[i] = { names: [{ parent: 5, name: 'x' }], size: 1 }
    const v = buildVolume(files, { sectorsPerCluster: 8 })
    const seen: number[] = []
    await scanMft(v.source, await locateMft(v.source), { onProgress: (p) => seen.push(p.records) })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen).toEqual([...seen].sort((a, b) => a - b))
  })
})

// ---------------------------------------------------------------------------------------------
// The disk-index tree has to be the tree the folder walk makes of the same disk.

type Virtual = { [name: string]: Virtual | number | { size: number; link: 'symlink' } | { junction: true } }

function virtualWalk(root: Virtual): WalkIo {
  const find = (p: string): Virtual | number | { size: number; link: 'symlink' } | { junction: true } | null => {
    const segs = p.replace(/^[A-Za-z]:\\?/, '').split('\\').filter(Boolean)
    let cur: Virtual | number | { size: number; link: 'symlink' } | { junction: true } = root
    for (const s of segs) {
      if (typeof cur !== 'object' || 'junction' in cur || 'link' in cur) return null
      const next: Virtual | number | { size: number; link: 'symlink' } | { junction: true } | undefined = (cur as Virtual)[s]
      if (next === undefined) return null
      cur = next
    }
    return cur
  }
  const kind = (v: unknown): 'dir' | 'file' | 'link' => (typeof v === 'number' ? 'file' : v && typeof v === 'object' && ('junction' in v || 'link' in v) ? 'link' : 'dir')
  return {
    async readdir(dir): Promise<DirEntry[]> {
      const d = find(dir)
      if (!d || typeof d !== 'object' || 'junction' in d || 'link' in d) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return Object.entries(d as Virtual).map(([name, v]) => ({ name, isDirectory: kind(v) === 'dir', isFile: kind(v) === 'file', isLink: kind(v) === 'link' }))
    },
    async lstat(p): Promise<StatInfo> {
      const v = find(p)
      const k = kind(v)
      return { size: typeof v === 'number' ? v : 0, mtimeMs: 0, isFile: k === 'file', isDirectory: k === 'dir', isLink: k === 'link' }
    }
  }
}

function volumeOf(root: Virtual) {
  const records: Record<number, RecordSpec> = {}
  let next = 30
  const add = (node: Virtual, parent: number): void => {
    for (const [name, v] of Object.entries(node)) {
      const ref = next++
      if (typeof v === 'number') records[ref] = { names: [{ parent, name }], size: v }
      else if ('junction' in v) records[ref] = { names: [{ parent, name }], dir: true, reparse: REPARSE_MOUNT_POINT }
      else if ('link' in v) records[ref] = { names: [{ parent, name }], size: (v as { size: number }).size, reparse: REPARSE_SYMLINK }
      else {
        records[ref] = { names: [{ parent, name }], dir: true }
        add(v as Virtual, ref)
      }
    }
  }
  add(root, 5)
  return buildVolume(records, { sectorsPerCluster: 1 })
}

interface Dumped {
  name: string
  size: number
  files: number
  type: string
  kind: string
  children: Dumped[]
}
function dump(tree: SpaceTree, id: number): Dumped {
  const v = tree.view(id)
  return {
    name: v.node.name,
    size: v.node.size,
    files: v.node.files,
    type: v.node.type,
    kind: v.node.kind,
    children: v.children.map((c) => (c.kind === 'dir' ? dump(tree, c.id) : { name: c.name, size: c.size, files: c.files, type: c.type, kind: c.kind, children: [] })).sort((a, b) => a.name.localeCompare(b.name))
  }
}

describe('the disk-index tree equals the folder-walk tree', () => {
  const disk: Virtual = {
    Users: { Ada: { 'notes.txt': 120, 'clip.mp4': 30 * MIB, Pictures: { 'a.png': 2 * MIB, 'b.jpg': 900, 'c.jpg': 3 * MIB }, Empty: {} }, Bob: { 'x.zip': 8 * MIB } },
    Games: { Alpha: { 'alpha.exe': 40 * MIB, 'data.pak': 600 * MIB, Saves: { 's1.dat': 5, 's2.dat': 6 } }, Beta: { 'beta.dll': 3 * MIB } },
    'pagefile.sys': 100 * MIB,
    Junction: { junction: true },
    'Shortcut.lnk': { size: 40, link: 'symlink' },
    Temp: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`t${i}.tmp`, 1000 + i]))
  }

  it('gives the same totals, folders, types and big files for the whole drive', async () => {
    const v = volumeOf(disk)
    const data = await scanMft(v.source, await locateMft(v.source))
    const viaIndex = SpaceTree.fromMft('C:\\', data, 12)
    const viaWalk = await SpaceTree.scan('C:\\', { io: virtualWalk(disk) })
    expect(viaIndex.method).toBe('disk-index')
    expect(viaWalk.method).toBe('walk')
    expect(dump(viaIndex, 0)).toEqual(dump(viaWalk, 0))
    const a = viaIndex.summary()
    const b = viaWalk.summary()
    expect({ f: a.scannedFiles, d: a.scannedDirs, l: a.skippedLinks, u: a.unreadableDirs, s: a.root.size }).toEqual({ f: b.scannedFiles, d: b.scannedDirs, l: b.skippedLinks, u: b.unreadableDirs, s: b.root.size })
    const largest = (t: SpaceTree): [string, number][] => t.largest().map((f): [string, number] => [f.name, f.size]).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])) // equal sizes have no defined order
    expect(largest(viaIndex)).toEqual(largest(viaWalk))
  })

  it('can start from a folder inside the drive, by name in any case', async () => {
    const v = volumeOf(disk)
    const data = await scanMft(v.source, await locateMft(v.source))
    const viaIndex = SpaceTree.fromMft('C:\\users\\ADA', data, 1)
    const viaWalk = await SpaceTree.scan('C:\\Users\\Ada', { io: virtualWalk(disk) })
    const strip = (d: Dumped): Dumped => ({ ...d, name: d.name.toLowerCase() })
    expect(strip(dump(viaIndex, 0))).toEqual(strip(dump(viaWalk, 0)))
    expect(viaIndex.summary().root.size).toBe(120 + 30 * MIB + 2 * MIB + 900 + 3 * MIB)
  })

  it('says so when the folder is not on the disk, so the caller can walk instead', async () => {
    const v = volumeOf(disk)
    const data = await scanMft(v.source, await locateMft(v.source))
    expect(() => SpaceTree.fromMft('C:\\Nowhere', data, 1)).toThrow(/not in the disk index/)
    expect(() => SpaceTree.fromMft('C:\\Junction', data, 1)).toThrow(/not in the disk index/)
  })

  it('also counts the NTFS system files a walk cannot see', async () => {
    const records: Record<number, RecordSpec> = { 30: { names: [{ parent: 5, name: 'f.txt' }], size: 10 } }
    const v = buildVolume(records, { sectorsPerCluster: 1, systemFiles: true })
    const data = await scanMft(v.source, await locateMft(v.source))
    expect(data.stats.files).toBe(2)
    expect(path.basename('x')).toBe('x') // (keeps the path import honest on every platform)
  })
})
