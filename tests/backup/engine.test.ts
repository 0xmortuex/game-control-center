import { readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compileExcludes, ensureSetDir, findSetDir, listRuns, pruneSet, restoreRun, runBackup, sourceKeys, validateSet, verifyRun } from '../../src/engine/backup'
import { cleanup, makeSet, manifestOf, mtimeOf, put, readTree, rnd, sameTree, snapshot, tempDir } from './helpers'

const dirs: string[] = []
afterEach(() => cleanup(dirs))

async function setup() {
  const base = await tempDir()
  dirs.push(base)
  const docs = join(base, 'src', 'docs')
  const pics = join(base, 'src', 'pics')
  const dest = join(base, 'dest')
  await mkdir(dest, { recursive: true })
  return { base, docs, pics, dest }
}

const isExcluded = (rel: string) => rel.endsWith('.tmp') || rel.split('/').includes('node_modules')

describe('full, incremental and differential runs', () => {
  it('stores only changes and restores every run byte-for-byte', async () => {
    const { base, docs, pics, dest } = await setup()
    await put(docs, 'a.txt', 'alpha', 1_700_000_000)
    await put(docs, 'sub/b.bin', rnd(100_000), 1_700_000_000)
    await put(docs, 'sub/deep/c.txt', 'charlie', 1_700_000_000)
    await put(docs, 'skip.tmp', 'temp', 1_700_000_000)
    await put(docs, 'node_modules/x.js', 'module', 1_700_000_000)
    await put(docs, 'empty.txt', '', 1_700_000_000)
    await put(pics, 'photo.jpg', rnd(50_000), 1_700_000_000)
    const cfg = makeSet({ sources: [docs, pics], destination: dest, excludes: ['*.tmp', 'node_modules'] })
    const snaps: { runId: string; docs: Map<string, Buffer>; pics: Map<string, Buffer> }[] = []
    const take = async (runId: string) => snaps.push({ runId, docs: await snapshot(docs, isExcluded), pics: await snapshot(pics) })

    const r1 = await runBackup(cfg, { mode: 'full' })
    expect(r1.mode).toBe('full')
    expect(r1.files).toBe(5)
    expect(r1.stored).toBe(5)
    await take(r1.runId)

    // Change: modify a.txt (new size), delete c.txt, add new.txt, touch photo.jpg without changing it.
    await put(docs, 'a.txt', 'alpha two', 1_700_000_100)
    await rm(join(docs, 'sub', 'deep', 'c.txt'))
    await put(docs, 'new.txt', 'brand new', 1_700_000_100)
    await put(pics, 'photo.jpg', await readFile(join(pics, 'photo.jpg')), 1_700_000_200)
    const r2 = await runBackup(cfg, { mode: 'incremental' })
    expect(r2.mode).toBe('incremental')
    expect(r2.files).toBe(5)
    expect(r2.stored).toBe(2) // a.txt and new.txt; photo.jpg only had a new mtime
    await take(r2.runId)

    // Change: same-size content change in b.bin, add third.txt.
    await put(docs, 'sub/b.bin', rnd(100_000), 1_700_000_300)
    await put(docs, 'third.txt', '3', 1_700_000_300)
    const r3 = await runBackup(cfg, { mode: 'incremental' })
    expect(r3.stored).toBe(2)
    await take(r3.runId)

    // Differential stores everything changed since the last full: a, new, b, third.
    const r4 = await runBackup(cfg, { mode: 'differential' })
    expect(r4.mode).toBe('differential')
    expect(r4.stored).toBe(4)
    const m4 = await manifestOf((await findSetDir(dest, cfg.id))!, r4.runId)
    expect(m4.base).toBe(r1.runId)
    await take(r4.runId)

    const setDir = (await findSetDir(dest, cfg.id))!
    const runs = await listRuns(setDir, false)
    expect(runs.map((r) => r.id)).toEqual(snaps.map((s) => s.runId))
    expect(runs.every((r) => r.complete)).toBe(true)

    const [kd, kp] = sourceKeys([docs, pics]).map((s) => s.key)
    for (const s of snaps) {
      const target = join(base, `restore-${s.runId}`)
      const res = await restoreRun(setDir, s.runId, { expectEncrypted: false, target: { kind: 'folder', path: target }, conflict: 'skip' })
      expect(res.failed).toEqual([])
      expect(sameTree(s.docs, await readTree(join(target, kd!)))).toEqual({ ok: true, diff: [] })
      expect(sameTree(s.pics, await readTree(join(target, kp!)))).toEqual({ ok: true, diff: [] })
    }
    // Times are restored too.
    const t = join(base, `restore-${r1.runId}`, kd!, 'a.txt')
    expect(Math.round((await mtimeOf(t)) / 1000)).toBe(1_700_000_000)
  })

  it('restores only the requested paths', async () => {
    const { base, docs, dest } = await setup()
    await put(docs, 'a.txt', 'a')
    await put(docs, 'sub/b.txt', 'b')
    await put(docs, 'sub/deep/c.txt', 'c')
    const cfg = makeSet({ sources: [docs], destination: dest })
    const r = await runBackup(cfg, { mode: 'full' })
    const target = join(base, 'partial')
    const res = await restoreRun((await findSetDir(dest, cfg.id))!, r.runId, { expectEncrypted: false, target: { kind: 'folder', path: target }, conflict: 'skip', paths: ['docs\\sub'] })
    expect(res.restored).toBe(2)
    expect([...(await readTree(target)).keys()].sort()).toEqual(['docs/sub/b.txt', 'docs/sub/deep/c.txt'])
  })

  it('makes the first incremental a full backup and says so', async () => {
    const { docs, dest } = await setup()
    await put(docs, 'a.txt', 'a')
    const r = await runBackup(makeSet({ sources: [docs], destination: dest }), { mode: 'incremental' })
    expect(r.mode).toBe('full')
    expect(r.runId.endsWith('-full')).toBe(true)
    expect(r.notes[0]).toMatch(/No full backup existed yet/)
  })
})

describe('encryption and compression', () => {
  it('round-trips encrypted + compressed data and never stores plaintext', async () => {
    const { base, docs, dest } = await setup()
    const text = 'secret line that compresses well\n'.repeat(2000)
    await put(docs, 'notes.txt', text)
    await put(docs, 'bin.dat', rnd(30_000))
    const cfg = makeSet({ sources: [docs], destination: dest, encryption: true, compression: true })
    await ensureSetDir(cfg, 'correct horse')
    const r = await runBackup(cfg, { mode: 'full', password: 'correct horse' })
    const setDir = (await findSetDir(dest, cfg.id))!
    const header = JSON.parse(await readFile(join(setDir, 'set.json'), 'utf8'))
    expect(JSON.stringify(header)).not.toContain('correct horse')
    expect(header.encryption.salt).toBeTruthy()

    const m = await manifestOf(setDir, r.runId, 'correct horse')
    const notes = m.files.find((f) => f.path === 'docs/notes.txt')!
    expect(notes.blobSize).toBeLessThan(text.length / 5) // compressed
    const blob = await readFile(join(setDir, r.runId, 'blobs', notes.blob))
    expect(blob.includes(Buffer.from('secret line'))).toBe(false)

    const target = join(base, 'out')
    const res = await restoreRun(setDir, r.runId, { expectEncrypted: true, target: { kind: 'folder', path: target }, conflict: 'skip', password: 'correct horse' })
    expect(res.failed).toEqual([])
    expect(sameTree(await readTree(docs), await readTree(join(target, 'docs'))).ok).toBe(true)
    expect((await verifyRun(setDir, r.runId, { expectEncrypted: true, password: 'correct horse' })).damaged).toEqual([])
  })

  it('fails clearly on a wrong or missing password, before writing anything', async () => {
    const { base, docs, dest } = await setup()
    await put(docs, 'a.txt', 'a')
    const cfg = makeSet({ sources: [docs], destination: dest, encryption: true })
    await expect(runBackup(cfg, { mode: 'full' })).rejects.toThrow(/Enter a password to create/)
    await ensureSetDir(cfg, 'right')
    await expect(runBackup(cfg, { mode: 'full', password: 'wrong' })).rejects.toThrow(/Wrong password/)
    await expect(runBackup(cfg, { mode: 'full' })).rejects.toThrow(/encrypted: enter its password/)
    const r = await runBackup(cfg, { mode: 'full', password: 'right' })
    const setDir = (await findSetDir(dest, cfg.id))!
    const target = join(base, 'out')
    await expect(restoreRun(setDir, r.runId, { expectEncrypted: true, target: { kind: 'folder', path: target }, conflict: 'skip', password: 'nope' })).rejects.toThrow(/Wrong password/)
    await expect(readdir(target)).rejects.toThrow() // never created
    // Encryption can't be switched off for an existing set.
    await expect(runBackup({ ...cfg, encryption: false }, { mode: 'full' })).rejects.toThrow(/cannot be turned off/)
  })
})

describe('verify', () => {
  it('detects a tampered blob and refuses to restore it', async () => {
    const { base, docs, dest } = await setup()
    await put(docs, 'good.txt', 'good')
    await put(docs, 'bad.bin', rnd(5000))
    for (const encryption of [false, true]) {
      const cfg = makeSet({ sources: [docs], destination: join(dest, String(encryption)), encryption, compression: true })
      await mkdir(cfg.destination)
      if (encryption) await ensureSetDir(cfg, 'pw')
      const pw = encryption ? 'pw' : undefined
      const r = await runBackup(cfg, { mode: 'full', password: pw })
      const setDir = (await findSetDir(cfg.destination, cfg.id))!
      const m = await manifestOf(setDir, r.runId, pw)
      const bad = m.files.find((f) => f.path === 'docs/bad.bin')!
      const p = join(setDir, r.runId, 'blobs', bad.blob)
      const bytes = await readFile(p)
      bytes[bytes.length - 20]! ^= 0xff
      await writeFile(p, bytes)

      const v = await verifyRun(setDir, r.runId, { expectEncrypted: encryption, password: pw })
      expect(v.deep).toBe(true)
      expect(v.damaged.map((d) => d.path)).toEqual(['docs/bad.bin'])
      if (encryption) {
        // Without the password the stored-bytes checksum still catches it.
        // Names are encrypted, so it reports the stored file instead of the original name.
        const shallow = await verifyRun(setDir, r.runId, { expectEncrypted: true })
        expect(shallow.deep).toBe(false)
        expect(shallow.damaged.map((d) => d.path)).toEqual([`${r.runId}/blobs/${bad.blob}`])
      }
      const target = join(base, `out-${encryption}`)
      const res = await restoreRun(setDir, r.runId, { expectEncrypted: encryption, target: { kind: 'folder', path: target }, conflict: 'skip', password: pw })
      expect(res.restored).toBe(1)
      expect(res.failed.map((f) => f.path)).toEqual(['docs/bad.bin'])
      expect([...(await readTree(target)).keys()]).toEqual(['docs/good.txt'])

      await rm(p)
      expect((await verifyRun(setDir, r.runId, { expectEncrypted: encryption, password: pw })).damaged[0]!.problem).toMatch(/missing/)
    }
  })
})

describe('interrupted runs', () => {
  it('a cancelled run leaves earlier runs intact and no run folder behind', async () => {
    const { docs, dest } = await setup()
    for (let i = 0; i < 5; i++) await put(docs, `f${i}.txt`, `file ${i}`, 1_700_000_000)
    const cfg = makeSet({ sources: [docs], destination: dest })
    const r1 = await runBackup(cfg, { mode: 'full' })
    await put(docs, 'f0.txt', 'changed', 1_700_000_500)
    const ac = new AbortController()
    await expect(
      runBackup(cfg, {
        mode: 'full',
        signal: ac.signal,
        onProgress: (p) => {
          if (p.phase === 'backing up' && p.done === 2) ac.abort()
        }
      })
    ).rejects.toThrow()
    const setDir = (await findSetDir(dest, cfg.id))!
    const runs = await listRuns(setDir, false)
    expect(runs.map((r) => r.id)).toEqual([r1.runId])
    expect((await readdir(setDir)).includes('lock')).toBe(false)
  })

  it('ignores a crashed (manifest-less) run and prune removes it', async () => {
    const { docs, dest } = await setup()
    await put(docs, 'a.txt', 'a', 1_700_000_000)
    const cfg = makeSet({ sources: [docs], destination: dest })
    const r1 = await runBackup(cfg, { mode: 'full' })
    const setDir = (await findSetDir(dest, cfg.id))!
    const crashed = '29990101T000000000Z-full'
    await mkdir(join(setDir, crashed, 'blobs'), { recursive: true })
    await writeFile(join(setDir, crashed, 'blobs', '1.blk'), 'partial')
    const runs = await listRuns(setDir, false)
    expect(runs.find((r) => r.id === crashed)!.complete).toBe(false)
    await put(docs, 'a.txt', 'aa', 1_700_000_100)
    const r2 = await runBackup(cfg, { mode: 'incremental' })
    expect((await manifestOf(setDir, r2.runId)).base).toBe(r1.runId)
    await expect(restoreRun(setDir, crashed, { expectEncrypted: false, target: { kind: 'folder', path: join(dest, 'x') }, conflict: 'skip' })).rejects.toThrow(/incomplete/)
    const p = await pruneSet(setDir, 5)
    expect(p.removedIncomplete).toEqual([crashed])
  })
})

describe('retention', () => {
  it('drops old chains and keeps blobs that kept runs still reference', async () => {
    const { base, docs, dest } = await setup()
    await put(docs, 'a.txt', 'v1', 1_700_000_000)
    const cfg = makeSet({ sources: [docs], destination: dest })
    const f1 = await runBackup(cfg, { mode: 'full' })
    await put(docs, 'a.txt', 'v2', 1_700_000_100)
    const i1 = await runBackup(cfg, { mode: 'incremental' })
    const f2 = await runBackup(cfg, { mode: 'full' })
    await put(docs, 'a.txt', 'v3', 1_700_000_200)
    const i2 = await runBackup(cfg, { mode: 'incremental' })
    const f3 = await runBackup(cfg, { mode: 'full' })
    const setDir = (await findSetDir(dest, cfg.id))!

    // Make a kept run reference a blob in a run that retention would delete.
    const mPath = join(setDir, f2.runId, 'manifest.json')
    const m2 = JSON.parse(await readFile(mPath, 'utf8'))
    const mi1 = await manifestOf(setDir, i1.runId)
    m2.files[0] = mi1.files[0]
    await writeFile(mPath, JSON.stringify(m2))

    const p = await pruneSet(setDir, 2)
    expect(p.deletedRuns.sort()).toEqual([f1.runId, i1.runId].sort())
    expect(p.keptBlobHolders).toEqual([i1.runId])
    expect((await listRuns(setDir, false)).map((r) => r.id)).toEqual([f2.runId, i2.runId, f3.runId])
    expect(await readdir(join(setDir, i1.runId, 'blobs'))).toEqual([mi1.files[0]!.blob])
    await expect(readdir(join(setDir, f1.runId))).rejects.toThrow()

    const target = join(base, 'r')
    const res = await restoreRun(setDir, f2.runId, { expectEncrypted: false, target: { kind: 'folder', path: target }, conflict: 'skip' })
    expect(res.failed).toEqual([])
    expect((await readFile(join(target, 'docs', 'a.txt'))).toString()).toBe('v2')
    expect((await verifyRun(setDir, i2.runId, { expectEncrypted: false })).damaged).toEqual([])

    // Pruning again keeps the holder while it is referenced.
    const again = await pruneSet(setDir, 2)
    expect(again.deletedRuns).toEqual([])
    expect(await readdir(join(setDir, i1.runId, 'blobs'))).toEqual([mi1.files[0]!.blob])
  })
})

describe('restore conflicts', () => {
  it('skips, renames or overwrites existing files as asked', async () => {
    const { base, docs, dest } = await setup()
    await put(docs, 'a.txt', 'original')
    const cfg = makeSet({ sources: [docs], destination: dest })
    const r = await runBackup(cfg, { mode: 'full' })
    const setDir = (await findSetDir(dest, cfg.id))!
    const target = join(base, 't')
    const go = (conflict: 'skip' | 'rename' | 'overwrite') => restoreRun(setDir, r.runId, { expectEncrypted: false, target: { kind: 'folder', path: target }, conflict })
    expect((await go('skip')).restored).toBe(1)
    await writeFile(join(target, 'docs', 'a.txt'), 'edited')
    expect((await go('skip')).skipped).toBe(1)
    expect((await readFile(join(target, 'docs', 'a.txt'))).toString()).toBe('edited')
    expect((await go('rename')).renamed).toBe(1)
    expect((await readFile(join(target, 'docs', 'a (restored 1).txt'))).toString()).toBe('original')
    expect((await go('overwrite')).restored).toBe(1)
    expect((await readFile(join(target, 'docs', 'a.txt'))).toString()).toBe('original')
    expect((await readdir(join(target, 'docs'))).sort()).toEqual(['a (restored 1).txt', 'a.txt'])
  })

  it('restores to original locations only inside allowed source folders', async () => {
    const { base, docs, dest } = await setup()
    await put(docs, 'a.txt', 'original')
    const cfg = makeSet({ sources: [docs], destination: dest })
    const r = await runBackup(cfg, { mode: 'full' })
    const setDir = (await findSetDir(dest, cfg.id))!
    await rm(join(docs, 'a.txt'))
    const res = await restoreRun(setDir, r.runId, { expectEncrypted: false, target: { kind: 'original', allowedRoots: [docs] }, conflict: 'skip' })
    expect(res.restored).toBe(1)
    expect((await readFile(join(docs, 'a.txt'))).toString()).toBe('original')

    // A manifest that claims a different source folder is refused.
    const mPath = join(setDir, r.runId, 'manifest.json')
    const m = JSON.parse(await readFile(mPath, 'utf8'))
    m.sources[0].path = join(base, 'elsewhere')
    await writeFile(mPath, JSON.stringify(m))
    const bad = await restoreRun(setDir, r.runId, { expectEncrypted: false, target: { kind: 'original', allowedRoots: [docs] }, conflict: 'overwrite' })
    expect(bad.restored).toBe(0)
    expect(bad.failed[0]!.error).toMatch(/not one of this set's source folders/)
    await expect(readdir(join(base, 'elsewhere'))).rejects.toThrow()
  })
})

describe('config and excludes', () => {
  it('validates sets', () => {
    const ok = makeSet({ sources: ['C:\\data'], destination: 'D:\\bk' })
    expect(validateSet(ok).sources).toEqual(['C:\\data'])
    expect(() => validateSet({ ...ok, sources: ['C:\\data', 'C:\\data\\sub'] })).toThrow(/overlap/)
    expect(() => validateSet({ ...ok, destination: 'C:\\data\\bk' })).toThrow(/inside the source/)
    expect(() => validateSet({ ...ok, sources: ['relative'] })).toThrow(/absolute/)
    expect(() => validateSet({ ...ok, schedule: { kind: 'daily', time: '25:00' } })).toThrow(/HH:MM/)
    expect(() => validateSet({ ...ok, schedule: { kind: 'weekly', days: [], time: '10:00' } })).toThrow(/at least one day/)
    expect(() => validateSet({ ...ok, id: '../x' })).toThrow(/id/)
  })

  it('matches simple globs', () => {
    const m = compileExcludes(['*.tmp', 'node_modules', 'cache/**', '**/build/*.o'])
    expect(m('a/b.tmp', 'b.tmp')).toBe(true)
    expect(m('a/B.TMP', 'B.TMP')).toBe(true)
    expect(m('x/node_modules', 'node_modules')).toBe(true)
    expect(m('cache/a/b', 'b')).toBe(true)
    expect(m('build/x.o', 'x.o')).toBe(true)
    expect(m('a/build/x.o', 'x.o')).toBe(true)
    expect(m('abuild/x.o', 'x.o')).toBe(false)
    expect(m('a/b.txt', 'b.txt')).toBe(false)
  })
})
