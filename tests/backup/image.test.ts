import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ensureSetDir,
  exportImageRun,
  findSetDir,
  listRuns,
  pruneSet,
  readHeader,
  readManifest,
  restoreImageRun,
  runBackupHeadless,
  runImageBackup,
  saveSets,
  validateSet,
  verifyImageSet,
  type BackupSetConfig,
  type ImageSource
} from '../../src/engine/backup'
import { readSidecar, restoreImage } from '../../src/engine/clone/image'
import { openWritable } from '../../src/engine/clone/writable'
import { BufferDevice } from '../../src/engine/device'
import { cleanup, makeSet, tempDir } from './helpers'

const dirs: string[] = []
afterEach(() => cleanup(dirs))

const BS = 64 * 1024

async function setup() {
  const base = await tempDir()
  dirs.push(base)
  const dest = join(base, 'dest')
  await mkdir(dest, { recursive: true })
  return { base, dest }
}

function imageSet(dest: string, over: Partial<BackupSetConfig> = {}): BackupSetConfig {
  return makeSet({
    sources: [],
    destination: dest,
    kind: 'image',
    image: { disk: 3, partition: null, uniqueId: 'TEST-DISK-1', description: 'Test disk' },
    ...over
  })
}

/** A disk-like buffer: some random blocks, some all-zero, some repetitive (compressible), odd tail. */
function makeDisk(blocks = 20, tail = 12345): Buffer {
  const b = Buffer.alloc(blocks * BS + tail)
  for (let i = 0; i < blocks; i++) {
    if (i % 4 === 1) continue // zero block
    if (i % 4 === 2) b.fill(`block ${i} `, i * BS, (i + 1) * BS)
    else randomBytes(BS).copy(b, i * BS)
  }
  randomBytes(tail).copy(b, blocks * BS)
  return b
}

function source(buf: Buffer): ImageSource {
  return {
    dev: new BufferDevice(buf, 'test-disk'),
    info: { description: 'Test disk', kind: 'disk', disk: 3, partition: null, offset: 0, sectorSize: 512, uniqueId: 'TEST-DISK-1', snapshots: [] }
  }
}

/** Distinct, increasing run times so run ids sort in the order runs were made. */
function clock() {
  let t = Date.UTC(2026, 0, 1)
  return () => new Date((t += 1000))
}

async function exportBytes(setDir: string, runId: string, outDir: string, opts: { password?: string; expectEncrypted?: boolean } = {}): Promise<Buffer> {
  const path = join(outDir, `${runId}.img`)
  const r = await exportImageRun(setDir, runId, path, { expectEncrypted: opts.expectEncrypted ?? false, password: opts.password, overwrite: false })
  expect(r.verified).toBe(true)
  return readFile(path)
}

async function packFiles(setDir: string, runId: string): Promise<string[]> {
  return readdir(join(setDir, runId, 'blobs'))
}

describe('disk image runs', () => {
  it('full, incremental and differential runs restore bit-identical and store only changed blocks', async () => {
    const { base, dest } = await setup()
    const cfg = imageSet(dest, { compression: true })
    const now = clock()
    const disk = makeDisk()
    const versions: { runId: string; bytes: Buffer }[] = []

    const r1 = await runImageBackup(cfg, source(disk), { mode: 'full', blockSize: BS, now })
    expect(r1.mode).toBe('full')
    expect(r1.files).toBe(21)
    expect(r1.zeroBlocks).toBe(5)
    expect(r1.stored).toBe(16)
    versions.push({ runId: r1.runId, bytes: Buffer.from(disk) })

    // Change two blocks and the tail.
    randomBytes(100).copy(disk, 0 * BS + 50)
    randomBytes(BS).copy(disk, 7 * BS)
    disk[disk.length - 1] ^= 0xff
    const r2 = await runImageBackup(cfg, source(disk), { mode: 'incremental', blockSize: BS, now })
    expect(r2.mode).toBe('incremental')
    expect(r2.stored).toBe(3)
    expect(r2.reusedBlocks).toBe(13)
    versions.push({ runId: r2.runId, bytes: Buffer.from(disk) })

    // Zero out a block that had data, fill a block that was zero.
    disk.fill(0, 3 * BS, 4 * BS)
    randomBytes(BS).copy(disk, 5 * BS)
    const r3 = await runImageBackup(cfg, source(disk), { mode: 'incremental', blockSize: BS, now })
    expect(r3.stored).toBe(1)
    expect(r3.zeroBlocks).toBe(5)
    versions.push({ runId: r3.runId, bytes: Buffer.from(disk) })

    // Differential: everything changed since the full (blocks 0, 3->zero, 5, 7, tail).
    const r4 = await runImageBackup(cfg, source(disk), { mode: 'differential', blockSize: BS, now })
    expect(r4.mode).toBe('differential')
    expect(r4.stored).toBe(4)
    versions.push({ runId: r4.runId, bytes: Buffer.from(disk) })

    const setDir = (await findSetDir(dest, cfg.id))!
    const out = join(base, 'out')
    await mkdir(out)
    for (const v of versions) expect((await exportBytes(setDir, v.runId, out)).equals(v.bytes)).toBe(true)

    // The history list works for image runs like for file runs.
    const runs = await listRuns(setDir, false)
    expect(runs.map((r) => r.id)).toEqual(versions.map((v) => v.runId))
    expect(runs.every((r) => r.complete && r.totalBytes === disk.length)).toBe(true)
    // The differential's base is the full, the second incremental's base is the first incremental.
    expect(runs[3]!.base).toBe(r1.runId)
    expect(runs[2]!.base).toBe(r2.runId)

    // The export carries a sidecar that Clone's "Restore image" checks, and Clone's restore accepts it.
    const sc = await readSidecar(join(out, `${r4.runId}.img`))
    expect(sc?.size).toBe(disk.length)
    expect(sc?.sha256).toBe(r4.sha256)
    const target = await openWritable(join(out, 'clone-target.img'), { create: { size: disk.length, overwrite: false } })
    try {
      const cr = await restoreImage(join(out, `${r4.runId}.img`), target, { verify: true })
      expect(cr.imageCheck).toBe('ok')
      expect(cr.verify?.mismatches).toEqual([])
    } finally {
      await target.close()
    }
    expect((await readFile(join(out, 'clone-target.img'))).equals(disk)).toBe(true)

    // File-backup APIs refuse image runs instead of misreading them.
    await expect(readManifest(setDir, r1.runId, await readHeader(setDir), null)).rejects.toThrow(/disk image run/)
  })

  it('restores onto a writable device of the same size and refuses a different size', async () => {
    const { base, dest } = await setup()
    const cfg = imageSet(dest)
    const disk = makeDisk(6, 0)
    const r = await runImageBackup(cfg, source(disk), { mode: 'full', blockSize: BS })
    const setDir = (await findSetDir(dest, cfg.id))!
    // A used target (not zero-filled): zero blocks must be written too.
    const p = join(base, 'target.img')
    await writeFile(p, Buffer.alloc(disk.length, 0xaa))
    const t = await openWritable(p)
    try {
      const res = await restoreImageRun(setDir, r.runId, t, { expectEncrypted: false })
      expect(res.verified).toBe(true)
    } finally {
      await t.close()
    }
    expect((await readFile(p)).equals(disk)).toBe(true)
    await writeFile(p, Buffer.alloc(disk.length + 512))
    const t2 = await openWritable(p)
    try {
      await expect(restoreImageRun(setDir, r.runId, t2, { expectEncrypted: false })).rejects.toThrow(/bytes but the image is/)
    } finally {
      await t2.close()
    }
  })

  it('makes a full run when the source size changed, and rolls over to new pack files', async () => {
    const { base, dest } = await setup()
    const cfg = imageSet(dest)
    const now = clock()
    const r1 = await runImageBackup(cfg, source(makeDisk(10, 0)), { mode: 'full', blockSize: BS, packLimit: 3 * BS, now })
    const setDir = (await findSetDir(dest, cfg.id))!
    expect((await packFiles(setDir, r1.runId)).length).toBeGreaterThan(2)
    const bigger = makeDisk(12, 0)
    const r2 = await runImageBackup(cfg, source(bigger), { mode: 'incremental', blockSize: BS, packLimit: 3 * BS, now })
    expect(r2.mode).toBe('full')
    expect(r2.notes.join(' ')).toMatch(/was .* bytes/)
    const out = join(base, 'out')
    await mkdir(out)
    expect((await exportBytes(setDir, r2.runId, out)).equals(bigger)).toBe(true)
  })
})

describe('encrypted image sets', () => {
  it('round-trips with the password, seals block hashes and refuses a wrong password', async () => {
    const { base, dest } = await setup()
    const cfg = imageSet(dest, { encryption: true, compression: true })
    await ensureSetDir(cfg, 'correct horse')
    const now = clock()
    const disk = makeDisk(8)
    const r1 = await runImageBackup(cfg, source(disk), { mode: 'full', blockSize: BS, password: 'correct horse', now })
    const v1 = Buffer.from(disk)
    randomBytes(BS).copy(disk, 2 * BS)
    const r2 = await runImageBackup(cfg, source(disk), { mode: 'incremental', blockSize: BS, password: 'correct horse', now })
    expect(r2.stored).toBe(1)
    const setDir = (await findSetDir(dest, cfg.id))!

    // Block hashes are inside the sealed part: the hash of a known block must not appear in clear.
    const { createHash } = await import('node:crypto')
    const h = createHash('sha256').update(v1.subarray(0, BS)).digest('hex')
    expect(await readFile(join(setDir, r1.runId, 'manifest.json'), 'utf8')).not.toContain(h)
    // Pack bytes are encrypted: a repetitive block's text does not show.
    const pack = await readFile(join(setDir, r1.runId, 'blobs', '1.blk'))
    expect(pack.includes(Buffer.from('block 2 block 2'))).toBe(false)

    await expect(runImageBackup(cfg, source(disk), { mode: 'incremental', blockSize: BS, password: 'wrong' })).rejects.toThrow(/Wrong password/)
    const out = join(base, 'out')
    await mkdir(out)
    await expect(exportImageRun(setDir, r1.runId, join(out, 'x.img'), { expectEncrypted: true, overwrite: false })).rejects.toThrow(/password/)
    expect(await readdir(out)).toEqual([])
    expect((await exportBytes(setDir, r1.runId, out, { password: 'correct horse', expectEncrypted: true })).equals(v1)).toBe(true)
    expect((await exportBytes(setDir, r2.runId, out, { password: 'correct horse', expectEncrypted: true })).equals(disk)).toBe(true)

    // Without the password only stored bytes can be checked; with it every block is decoded.
    const shallow = await verifyImageSet(setDir, { expectEncrypted: true })
    expect(shallow.deep).toBe(false)
    expect(shallow.damaged).toEqual([])
    const deep = await verifyImageSet(setDir, { expectEncrypted: true, password: 'correct horse' })
    expect(deep.deep).toBe(true)
    expect(deep.blocks).toBe(r1.stored + r2.stored)
    expect(deep.damaged).toEqual([])
    // The set header must agree with DriveKit's own settings.
    await expect(verifyImageSet(setDir, { expectEncrypted: false })).rejects.toThrow(/settings/)
  })

  it('detects a record moved to another slot (GCM binding)', async () => {
    const { dest } = await setup()
    const cfg = imageSet(dest, { encryption: true })
    await ensureSetDir(cfg, 'pw-12345')
    const disk = makeDisk(4, 0)
    const r = await runImageBackup(cfg, source(disk), { mode: 'full', blockSize: BS, password: 'pw-12345' })
    const setDir = (await findSetDir(dest, cfg.id))!
    // Block 0 and 3 are random and equal length: swap their records inside the pack.
    const p = join(setDir, r.runId, 'blobs', '1.blk')
    const bytes = await readFile(p)
    const recLen = BS + 5 + 12 + 16
    const a = Buffer.from(bytes.subarray(0, recLen))
    const lastStart = bytes.length - recLen
    bytes.subarray(lastStart).copy(bytes, 0)
    a.copy(bytes, lastStart)
    await writeFile(p, bytes)
    const v = await verifyImageSet(setDir, { expectEncrypted: true, password: 'pw-12345' })
    expect(v.damaged.some((d) => d.block === 0 && /integrity/.test(d.problem))).toBe(true)
  })
})

describe('integrity', () => {
  it('finds a corrupted block, reports it by run and block, and an export fails and leaves no file', async () => {
    const { base, dest } = await setup()
    const cfg = imageSet(dest)
    const now = clock()
    const disk = makeDisk(8, 0)
    const r1 = await runImageBackup(cfg, source(disk), { mode: 'full', blockSize: BS, now })
    const r2 = await runImageBackup(cfg, source(disk), { mode: 'incremental', blockSize: BS, now })
    expect(r2.stored).toBe(0)
    const setDir = (await findSetDir(dest, cfg.id))!
    expect((await verifyImageSet(setDir, { expectEncrypted: false })).damaged).toEqual([])

    // Flip one byte inside the first stored record (block 0).
    const p = join(setDir, r1.runId, 'blobs', '1.blk')
    const fh = await open(p, 'r+')
    const one = Buffer.alloc(1)
    await fh.read(one, 0, 1, 100)
    one[0] ^= 0x01
    await fh.write(one, 0, 1, 100)
    await fh.close()

    const v = await verifyImageSet(setDir, { expectEncrypted: false })
    expect(v.deep).toBe(true)
    // The pack hash fails for both runs (the incremental uses the full's bytes), and block 0 for both.
    expect(v.damaged.filter((d) => d.block === null).map((d) => d.run).sort()).toEqual([r1.runId, r2.runId].sort())
    expect(v.damaged.filter((d) => d.block === 0).map((d) => d.run).sort()).toEqual([r1.runId, r2.runId].sort())
    expect(v.damaged.some((d) => d.block !== null && d.block !== 0)).toBe(false)

    const out = join(base, 'out')
    await mkdir(out)
    await expect(exportImageRun(setDir, r2.runId, join(out, 'bad.img'), { expectEncrypted: false, overwrite: false })).rejects.toThrow(/Block 0 .*checksum/)
    expect(await readdir(out)).toEqual([])
  })

  it('reports a missing pack and refuses a manifest that points outside its pack list', async () => {
    const { dest } = await setup()
    const cfg = imageSet(dest)
    const r = await runImageBackup(cfg, source(makeDisk(4, 0)), { mode: 'full', blockSize: BS })
    const setDir = (await findSetDir(dest, cfg.id))!
    const mf = join(setDir, r.runId, 'manifest.json')
    const m = JSON.parse(await readFile(mf, 'utf8'))
    m.image.blocks[0][1] = 99
    await writeFile(mf, JSON.stringify(m))
    const v = await verifyImageSet(setDir, { expectEncrypted: false })
    expect(v.unreadable[0]?.problem).toMatch(/not listed/)
    m.image.blocks[0][1] = 1
    await writeFile(mf, JSON.stringify(m))
    await rename(join(setDir, r.runId, 'blobs', '1.blk'), join(setDir, r.runId, 'blobs', '1.bak'))
    const v2 = await verifyImageSet(setDir, { expectEncrypted: false })
    expect(v2.damaged.some((d) => d.block === null && /missing/.test(d.problem))).toBe(true)
  })
})

describe('pruning image sets', () => {
  it('deletes old chains and keeps every remaining run restorable', async () => {
    const { base, dest } = await setup()
    const cfg = imageSet(dest)
    const now = clock()
    const disk = makeDisk(8, 0)
    const want = new Map<string, Buffer>()
    const run = async (mode: 'full' | 'incremental' | 'differential') => {
      randomBytes(BS).copy(disk, 4 * BS)
      const r = await runImageBackup(cfg, source(disk), { mode, blockSize: BS, now })
      want.set(r.runId, Buffer.from(disk))
      return r.runId
    }
    const f1 = await run('full')
    const i1 = await run('incremental')
    const f2 = await run('full')
    const i2 = await run('incremental')
    const d2 = await run('differential')
    const setDir = (await findSetDir(dest, cfg.id))!
    const p = await pruneSet(setDir, 1)
    expect(p.deletedRuns.sort()).toEqual([f1, i1].sort())
    expect(p.keptBlobHolders).toEqual([])
    const left = (await listRuns(setDir, false)).map((r) => r.id)
    expect(left).toEqual([f2, i2, d2])
    const out = join(base, 'out')
    await mkdir(out)
    for (const id of left) expect((await exportBytes(setDir, id, out)).equals(want.get(id)!)).toBe(true)
  })

  it('never deletes the bytes of a full that a kept run depends on', async () => {
    const { base, dest } = await setup()
    const cfg = imageSet(dest)
    const now = clock()
    const disk = makeDisk(8, 0)
    const f1 = await runImageBackup(cfg, source(disk), { mode: 'full', blockSize: BS, now })
    randomBytes(BS).copy(disk, 0)
    const f2 = await runImageBackup(cfg, source(disk), { mode: 'full', blockSize: BS, now })
    const setDir = (await findSetDir(dest, cfg.id))!
    // While f2's manifest is unreadable, a differential falls back to f1 and points into f1's packs.
    const mf = join(setDir, f2.runId, 'manifest.json')
    const keep = await readFile(mf)
    await writeFile(mf, '{ damaged')
    randomBytes(BS).copy(disk, 2 * BS)
    const d = await runImageBackup(cfg, source(disk), { mode: 'differential', blockSize: BS, now })
    expect(d.notes.join(' ')).toMatch(/could not be read/)
    expect(d.reusedBlocks).toBeGreaterThan(0)
    await writeFile(mf, keep)

    // Keeping one full drops f1 as a run, but its packs stay because the differential needs them.
    const p = await pruneSet(setDir, 1)
    expect(p.deletedRuns).toEqual([f1.runId])
    expect(p.keptBlobHolders).toEqual([f1.runId])
    expect(JSON.parse(await readFile(join(setDir, f1.runId, 'pruned.json'), 'utf8')).blobs).toEqual(['1.blk'])
    expect((await listRuns(setDir, false)).map((r) => r.id)).toEqual([f2.runId, d.runId])
    const out = join(base, 'out')
    await mkdir(out)
    expect((await exportBytes(setDir, d.runId, out)).equals(disk)).toBe(true)
    expect((await verifyImageSet(setDir, { expectEncrypted: false })).damaged).toEqual([])
  })

  it('prunes an encrypted image set only with the password', async () => {
    const { dest } = await setup()
    const cfg = imageSet(dest, { encryption: true })
    await ensureSetDir(cfg, 'pw-12345')
    const now = clock()
    const disk = makeDisk(4, 0)
    await runImageBackup(cfg, source(disk), { mode: 'full', blockSize: BS, password: 'pw-12345', now })
    await runImageBackup(cfg, source(disk), { mode: 'full', blockSize: BS, password: 'pw-12345', now })
    const setDir = (await findSetDir(dest, cfg.id))!
    await expect(pruneSet(setDir, 1)).rejects.toThrow(/password/)
    expect((await pruneSet(setDir, 1, { password: 'pw-12345' })).deletedRuns.length).toBe(1)
  })
})

describe('cancellation', () => {
  it('a cancelled run leaves no run folder and earlier runs intact', async () => {
    const { base, dest } = await setup()
    const cfg = imageSet(dest)
    const now = clock()
    const disk = makeDisk(10, 0)
    const r1 = await runImageBackup(cfg, source(disk), { mode: 'full', blockSize: BS, now })
    const setDir = (await findSetDir(dest, cfg.id))!
    const ac = new AbortController()
    await expect(
      runImageBackup(cfg, source(disk), {
        mode: 'full',
        blockSize: BS,
        now,
        signal: ac.signal,
        onProgress: (p) => {
          if (p.done >= 3 * BS) ac.abort()
        }
      })
    ).rejects.toThrow()
    const names = (await readdir(setDir)).filter((n) => /^\d{8}T/.test(n))
    expect(names).toEqual([r1.runId])
    const out = join(base, 'out')
    await mkdir(out)
    expect((await exportBytes(setDir, r1.runId, out)).equals(disk)).toBe(true)
    // The lock was released: another run works.
    await expect(runImageBackup(cfg, source(disk), { mode: 'incremental', blockSize: BS, now })).resolves.toBeTruthy()
  })

  it('a cancelled export removes the partial image', async () => {
    const { base, dest } = await setup()
    const cfg = imageSet(dest)
    const r = await runImageBackup(cfg, source(makeDisk(10, 0)), { mode: 'full', blockSize: BS })
    const setDir = (await findSetDir(dest, cfg.id))!
    const ac = new AbortController()
    const path = join(base, 'partial.img')
    await expect(
      exportImageRun(setDir, r.runId, path, {
        expectEncrypted: false,
        overwrite: false,
        signal: ac.signal,
        onProgress: (p) => {
          if (p.done >= 2 * BS) ac.abort()
        }
      })
    ).rejects.toThrow()
    await expect(stat(path)).rejects.toThrow()
  })
})

describe('image set settings and scheduled runs', () => {
  it('validates image sets', () => {
    const ok = { id: '0123456789abcdef', name: 'Disk', destination: 'D:\\bk', mode: 'incremental', compression: true, encryption: false, retention: 2, schedule: null }
    const img = { disk: 1, partition: null, uniqueId: 'ID-1', description: 'Disk 1' }
    const v = validateSet({ ...ok, kind: 'image', image: img, sources: [] })
    expect(v.kind).toBe('image')
    expect(v.image).toEqual(img)
    expect(v.sources).toEqual([])
    expect(v.excludes).toEqual([])
    expect(validateSet({ ...ok, kind: 'image', image: { ...img, partition: 2 } }).image?.partition).toBe(2)
    expect(() => validateSet({ ...ok, kind: 'image', image: img, sources: ['C:\\x'] })).toThrow(/no source folders/)
    expect(() => validateSet({ ...ok, kind: 'image', image: { ...img, uniqueId: '' } })).toThrow(/disk ID/)
    expect(() => validateSet({ ...ok, kind: 'image', image: { ...img, partition: 0 } })).toThrow(/partition/)
    expect(() => validateSet({ ...ok, kind: 'image' })).toThrow(/disk or partition/)
    expect(() => validateSet({ ...ok, kind: 'other', sources: ['C:\\x'] })).toThrow(/kind/)
    expect(() => validateSet({ ...ok, image: img, sources: ['C:\\x'] })).toThrow(/Only disk image sets/)
    // File sets are unchanged: no kind field appears.
    expect('kind' in validateSet({ ...ok, sources: ['C:\\x'] })).toBe(false)
  })

  it('runs a scheduled image set through the supplied disk opener and releases it', async () => {
    const { base, dest } = await setup()
    const dataDir = join(base, 'data')
    const cfg = imageSet(dest, { retention: 1 })
    await saveSets(dataDir, [cfg])
    const disk = makeDisk(4, 0)
    let closed = 0
    const code = await runBackupHeadless(cfg.id, dataDir, {
      openImageSource: async (c) => {
        expect(c.id).toBe(cfg.id)
        return { source: source(disk), close: async () => void closed++ }
      }
    })
    expect(code).toBe(0)
    expect(closed).toBe(1)
    expect(await readFile(join(dataDir, 'backup.log'), 'utf8')).toMatch(/OK run=.*-full/)
    // Without an opener the scheduled run fails clearly instead of doing something else.
    expect(await runBackupHeadless(cfg.id, dataDir)).toBe(1)
    expect(await readFile(join(dataDir, 'backup.log'), 'utf8')).toMatch(/cannot be run here/)
  })
})
