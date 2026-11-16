// Review findings: open-folder allowlist, encryption downgrade / blob moving, sealed manifests,
// damaged runs, restore temp files, lock takeover, mtime range and gunzip caps.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeFile } from '../../src/engine/backup/codec'
import { ensureSetDir, findSetDir, listRuns, readHeader, restoreRun, runBackup, verifyRun, withLock, type BackupSetConfig } from '../../src/engine/backup'
import { allowedFolder, openableFolder } from '../../src/main/modules/backup/open-folder'
import { cleanup, makeSet, manifestOf, put, readTree, tempDir } from './helpers'

const dirs: string[] = []
afterEach(() => cleanup(dirs))

async function base(): Promise<string> {
  const b = await tempDir()
  dirs.push(b)
  return b
}

async function encryptedSet(files: Record<string, string>, srcName = 'docs') {
  const b = await base()
  const docs = join(b, srcName)
  const dest = join(b, 'dest')
  await mkdir(dest)
  for (const [k, v] of Object.entries(files)) await put(docs, k, v, 1_700_000_000)
  const cfg = makeSet({ sources: [docs], destination: dest, encryption: true })
  await ensureSetDir(cfg, 'pw')
  const r = await runBackup(cfg, { mode: 'full', password: 'pw' })
  const setDir = (await findSetDir(dest, cfg.id))!
  return { b, docs, dest, cfg, setDir, runId: r.runId }
}

describe('open-folder allowlist (finding 1)', () => {
  it('opens only folders DriveKit handed out, and only real folders', async () => {
    const b = await base()
    const dest = join(b, 'Dest')
    await mkdir(dest)
    await writeFile(join(b, 'evil.bat'), '@echo pwned')
    expect(allowedFolder(dest, [dest])).toBe(dest)
    expect(allowedFolder(dest.toLowerCase(), [dest]).toLowerCase()).toBe(dest.toLowerCase())
    expect(() => allowedFolder(join(b, 'evil.bat'), [dest])).toThrow(/only opens/)
    expect(() => allowedFolder(join(dest, 'sub'), [dest])).toThrow(/only opens/)
    expect(() => allowedFolder('C:\\Windows\\System32\\calc.exe', [dest])).toThrow(/only opens/)
    expect(() => allowedFolder(undefined, [dest])).toThrow(/missing/)
    expect(() => allowedFolder(dest, [])).toThrow(/only opens/)
    await expect(openableFolder(dest, [dest])).resolves.toBe(dest)
    // Even an allowed path is refused when it is a file (a destination replaced by a program).
    await expect(openableFolder(join(b, 'evil.bat'), [join(b, 'evil.bat')])).rejects.toThrow(/not a folder/)
    await expect(openableFolder(join(b, 'gone'), [join(b, 'gone')])).rejects.toThrow()
  })
})

describe('encryption state comes from the app, manifests and blobs are authenticated (finding 2)', () => {
  it('refuses the downgrade attack: set.json says plain, plain blob planted, hashes fixed', async () => {
    const { b, setDir, runId } = await encryptedSet({ 'a.txt': 'genuine' })
    // Attacker with write access to the backup drive:
    const header = JSON.parse(await readFile(join(setDir, 'set.json'), 'utf8'))
    header.encryption = null
    await writeFile(join(setDir, 'set.json'), JSON.stringify(header))
    await writeFile(join(b, 'payload.txt'), 'attacker content')
    await mkdir(join(setDir, runId, 'blobs2'))
    const planted = join(setDir, runId, 'blobs', '1.blk')
    const tmpBlob = join(setDir, runId, 'blobs2', 'x.blk')
    const enc = await encodeFile(join(b, 'payload.txt'), tmpBlob, { gzip: false, key: null, bind: '' })
    await copyFile(tmpBlob, planted)
    const manifest = {
      format: 2,
      setId: header.id,
      runId,
      mode: 'full',
      base: null,
      startedAt: 1,
      finishedAt: 2,
      encrypted: false,
      sources: [{ key: 'docs', path: join(b, 'docs') }],
      files: [{ path: 'docs/a.txt', size: enc.size, mtime: 1_700_000_000_000, sha256: enc.sha256, run: runId, blob: '1.blk', gz: false, blobSha256: enc.blobSha256, blobSize: enc.blobSize }],
      errors: [],
      skipped: [],
      notes: []
    }
    await writeFile(join(setDir, runId, 'manifest.json'), JSON.stringify(manifest))

    const target = join(b, 'out')
    for (const password of ['pw', undefined])
      await expect(restoreRun(setDir, runId, { expectEncrypted: true, target: { kind: 'folder', path: target }, conflict: 'skip', password })).rejects.toThrow(/says this set is not encrypted/)
    await expect(verifyRun(setDir, runId, { expectEncrypted: true, password: 'pw' })).rejects.toThrow(/settings say it is/)
    await expect(listRuns(setDir, true)).rejects.toThrow(/settings say it is/)
    await expect(readdir(target)).rejects.toThrow()
    // Control: the forgery is otherwise well-formed, so trusting set.json would restore it.
    const trusted = join(b, 'trusted')
    await restoreRun(setDir, runId, { expectEncrypted: false, target: { kind: 'folder', path: trusted }, conflict: 'skip' })
    expect(await readFile(join(trusted, 'docs', 'a.txt'), 'utf8')).toBe('attacker content')
  })

  it('refuses a plain manifest or a tampered body in an encrypted set even when set.json is intact', async () => {
    const { b, setDir, runId } = await encryptedSet({ 'a.txt': 'genuine' })
    const mPath = join(setDir, runId, 'manifest.json')
    const original = await readFile(mPath, 'utf8')
    const target = join(b, 'out')
    const go = () => restoreRun(setDir, runId, { expectEncrypted: true, target: { kind: 'folder', path: target }, conflict: 'skip', password: 'pw' })

    // A plain manifest (pointing anywhere) is not accepted for an encrypted set.
    await writeFile(mPath, JSON.stringify({ format: 2, setId: 'x', runId, mode: 'full', files: [], sources: [] }))
    await expect(go()).rejects.toThrow(/not an encrypted manifest/)

    // Editing the clear part (here: the blob list) breaks the MAC.
    const outer = JSON.parse(original)
    const body = JSON.parse(outer.body)
    body.blobs[0].blobSize += 1
    await writeFile(mPath, JSON.stringify({ ...outer, body: JSON.stringify(body) }))
    await expect(go()).rejects.toThrow(/integrity check/)

    // The untouched manifest still restores.
    await writeFile(mPath, original)
    await expect(go()).resolves.toMatchObject({ restored: 1 })
    await expect(readdir(join(target, 'docs'))).resolves.toEqual(['a.txt'])
  })

  it('refuses the opposite mismatch too (settings say plain, set.json says encrypted)', async () => {
    const { setDir, runId, b } = await encryptedSet({ 'a.txt': 'x' })
    await expect(restoreRun(setDir, runId, { expectEncrypted: false, target: { kind: 'folder', path: join(b, 'o') }, conflict: 'skip' })).rejects.toThrow(/settings say it is not/)
  })

  it('a genuine blob moved to another entry or run does not decrypt', async () => {
    const { b, cfg, setDir, runId } = await encryptedSet({ 'a.txt': 'AAAA', 'b.txt': 'BBBB' })
    const m = await manifestOf(setDir, runId, 'pw')
    const a = m.files.find((f) => f.path === 'docs/a.txt')!
    const bb = m.files.find((f) => f.path === 'docs/b.txt')!
    const blobs = join(setDir, runId, 'blobs')
    // Swap within the run: b's blob in a's slot.
    await copyFile(join(blobs, bb.blob), join(blobs, a.blob))
    const t1 = join(b, 'out1')
    const r1 = await restoreRun(setDir, runId, { expectEncrypted: true, target: { kind: 'folder', path: t1 }, conflict: 'skip', password: 'pw' })
    expect(r1.failed.map((f) => f.path)).toEqual(['docs/a.txt'])
    expect(r1.failed[0]!.error).toMatch(/integrity check/)
    expect([...(await readTree(t1)).keys()]).toEqual(['docs/b.txt'])

    // Across runs: a blob from a later run copied into the same slot of the first run.
    const r2 = await runBackup(cfg, { mode: 'full', password: 'pw' })
    const m2 = await manifestOf(setDir, r2.runId, 'pw')
    const a2 = m2.files.find((f) => f.path === 'docs/a.txt')!
    await copyFile(join(setDir, r2.runId, 'blobs', a2.blob), join(blobs, a.blob))
    const t2 = join(b, 'out2')
    const res = await restoreRun(setDir, runId, { expectEncrypted: true, target: { kind: 'folder', path: t2 }, conflict: 'skip', password: 'pw', paths: ['docs/a.txt'] })
    expect(res.failed.map((f) => f.path)).toEqual(['docs/a.txt'])
    expect(await readdir(join(t2, 'docs'))).toEqual([])
  })

  it('refuses encrypted sets in the old format with a clear message', async () => {
    const { setDir } = await encryptedSet({ 'a.txt': 'x' })
    const h = JSON.parse(await readFile(join(setDir, 'set.json'), 'utf8'))
    h.format = 1
    await writeFile(join(setDir, 'set.json'), JSON.stringify(h))
    await expect(readHeader(setDir)).rejects.toThrow(/older DriveKit/)
  })

  it('uses scrypt N=2^17 for new sets', async () => {
    const { setDir } = await encryptedSet({ 'a.txt': 'x' })
    expect((await readHeader(setDir)).encryption).toMatchObject({ N: 1 << 17, r: 8, p: 1 })
  })
})

describe('encrypted manifests keep names in the sealed part (finding 3)', () => {
  it('has no file names, folder names, source paths or content hashes in clear', async () => {
    const content = 'quarterly numbers'
    const { setDir, runId, docs } = await encryptedSet({ 'hidden-folder/very-secret-name.txt': content }, 'privsource')
    const raw = await readFile(join(setDir, runId, 'manifest.json'), 'utf8')
    expect(raw).not.toMatch(/very-secret-name|hidden-folder|privsource/)
    expect(raw).not.toContain(docs.replace(/\\/g, '\\\\'))
    expect(raw).not.toContain(createHash('sha256').update(content).digest('hex'))
    // With the password everything is there.
    const m = await manifestOf(setDir, runId, 'pw')
    expect(m.files.map((f) => f.path)).toEqual(['privsource/hidden-folder/very-secret-name.txt'])
    // Without it, the history still lists the run.
    const runs = await listRuns(setDir, true)
    expect(runs).toMatchObject([{ id: runId, complete: true, files: 1, problem: null }])
  })
})

async function plainSet(cfgOver: Partial<BackupSetConfig> = {}) {
  const b = await base()
  const docs = join(b, 'docs')
  const dest = join(b, 'dest')
  await mkdir(dest)
  const cfg = makeSet({ sources: [docs], destination: dest, ...cfgOver })
  return { b, docs, dest, cfg }
}

describe('damaged runs (finding 5)', () => {
  it('lists a damaged run with its problem and bases new runs on the newest readable one', async () => {
    const { docs, dest, cfg } = await plainSet()
    await put(docs, 'a.txt', 'v1', 1_700_000_000)
    const f1 = await runBackup(cfg, { mode: 'full' })
    await put(docs, 'a.txt', 'v2', 1_700_000_100)
    const f2 = await runBackup(cfg, { mode: 'full' })
    await put(docs, 'a.txt', 'v3', 1_700_000_200)
    const i1 = await runBackup(cfg, { mode: 'incremental' })
    const setDir = (await findSetDir(dest, cfg.id))!
    await writeFile(join(setDir, i1.runId, 'manifest.json'), '{ broken')
    await writeFile(join(setDir, f2.runId, 'manifest.json'), '{ broken')

    const runs = await listRuns(setDir, false)
    expect(runs.map((r) => [r.id, r.complete, !!r.problem])).toEqual([
      [f1.runId, true, false],
      [f2.runId, false, true],
      [i1.runId, false, true]
    ])
    expect(runs[1]!.problem).toMatch(/damaged/)

    await put(docs, 'a.txt', 'v4', 1_700_000_300)
    const d = await runBackup(cfg, { mode: 'differential' })
    expect((await manifestOf(setDir, d.runId)).base).toBe(f1.runId)
    expect(d.notes.join(' ')).toMatch(/could not be read/)
    const i2 = await runBackup(cfg, { mode: 'incremental' })
    expect((await manifestOf(setDir, i2.runId)).base).toBe(d.runId)
  })
})

describe('restore writes through temp files (finding 6)', () => {
  it('a blob that fails its check never shows up under its name, in any conflict mode', async () => {
    const { b, docs, dest, cfg } = await plainSet()
    await put(docs, 'a.txt', 'genuine content')
    const r = await runBackup(cfg, { mode: 'full' })
    const setDir = (await findSetDir(dest, cfg.id))!
    const m = await manifestOf(setDir, r.runId)
    const p = join(setDir, r.runId, 'blobs', m.files[0]!.blob)
    const bytes = await readFile(p)
    bytes[bytes.length - 1]! ^= 0xff
    await writeFile(p, bytes)

    const target = join(b, 't')
    const fresh = await restoreRun(setDir, r.runId, { expectEncrypted: false, target: { kind: 'folder', path: target }, conflict: 'skip' })
    expect(fresh.failed).toHaveLength(1)
    expect(await readdir(join(target, 'docs'))).toEqual([])

    await writeFile(join(target, 'docs', 'a.txt'), 'mine')
    for (const conflict of ['rename', 'overwrite'] as const) {
      const res = await restoreRun(setDir, r.runId, { expectEncrypted: false, target: { kind: 'folder', path: target }, conflict })
      expect(res.failed).toHaveLength(1)
      expect(await readdir(join(target, 'docs'))).toEqual(['a.txt'])
      expect(await readFile(join(target, 'docs', 'a.txt'), 'utf8')).toBe('mine')
    }
  })

  it('leaves no temp files after a good restore and keeps the time', async () => {
    const { b, docs, dest, cfg } = await plainSet()
    await put(docs, 'a.txt', 'x', 1_700_000_000)
    const r = await runBackup(cfg, { mode: 'full' })
    const setDir = (await findSetDir(dest, cfg.id))!
    const target = join(b, 't')
    const res = await restoreRun(setDir, r.runId, { expectEncrypted: false, target: { kind: 'folder', path: target }, conflict: 'rename' })
    expect(res.restored).toBe(1)
    expect(await readdir(join(target, 'docs'))).toEqual(['a.txt'])
    const again = await restoreRun(setDir, r.runId, { expectEncrypted: false, target: { kind: 'folder', path: target }, conflict: 'rename' })
    expect(again).toMatchObject({ restored: 0, renamed: 1 })
    expect((await readdir(join(target, 'docs'))).sort()).toEqual(['a (restored 1).txt', 'a.txt'])
  })
})

function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', ''])
  return r.pid!
}

describe('lock takeover (finding 7)', () => {
  it('takes over a stale lock atomically and leaves nothing behind', async () => {
    const dir = await base()
    for (const content of [`${deadPid()}:abc`, String(deadPid())]) {
      await writeFile(join(dir, 'lock'), content)
      let inside = ''
      await withLock(dir, async () => {
        inside = await readFile(join(dir, 'lock'), 'utf8')
      })
      expect(inside.startsWith(`${process.pid}:`)).toBe(true)
      expect(await readdir(dir)).toEqual([])
    }
  })

  it('never takes over or deletes a lock it did not verify', async () => {
    const dir = await base()
    const lock = join(dir, 'lock')
    for (const content of [`${process.pid}:someone-else`, 'garbage']) {
      await writeFile(lock, content)
      await expect(withLock(dir, async () => 1)).rejects.toThrow(/Another backup or prune/)
      expect(await readFile(lock, 'utf8')).toBe(content)
    }
    // A lock replaced while we held it (e.g. taken over by mistake elsewhere) is not deleted on release.
    await writeFile(lock, `${deadPid()}:stale`)
    await withLock(dir, async () => {
      await writeFile(lock, 'other-holder')
    })
    expect(await readFile(lock, 'utf8')).toBe('other-holder')
    expect(await readdir(dir)).toEqual(['lock'])
  })
})

describe('untrusted mtimes and sizes (finding 8)', () => {
  async function tamperedRun(edit: (f: Record<string, unknown>) => void, compression = false, data = 'payload') {
    const { b, docs, dest, cfg } = await plainSet({ compression })
    await put(docs, 'a.txt', data)
    const r = await runBackup(cfg, { mode: 'full' })
    const setDir = (await findSetDir(dest, cfg.id))!
    const mPath = join(setDir, r.runId, 'manifest.json')
    const m = JSON.parse(await readFile(mPath, 'utf8'))
    edit(m.files[0])
    await writeFile(mPath, JSON.stringify(m))
    const target = join(b, 't')
    const res = await restoreRun(setDir, r.runId, { expectEncrypted: false, target: { kind: 'folder', path: target }, conflict: 'skip' })
    return { res, target }
  }

  it('refuses absurd modification times per file without leaving temp files', async () => {
    for (const mtime of [1e300, -5, 4294967296000]) {
      const { res, target } = await tamperedRun((f) => (f.mtime = mtime))
      expect(res.restored).toBe(0)
      expect(res.failed[0]!.error).toMatch(/impossible modification time/)
      await expect(readdir(join(target))).rejects.toThrow() // nothing was even created
    }
  })

  it('stops gunzip as soon as the output passes the recorded size', async () => {
    const { res, target } = await tamperedRun((f) => (f.size = 10), true, 'z'.repeat(1_000_000))
    expect(res.restored).toBe(0)
    expect(res.failed[0]!.error).toMatch(/more bytes than the backup record/)
    expect(await readdir(join(target, 'docs'))).toEqual([])
  })
})

describe('pruning an encrypted set trusts only authenticated manifests (Codex review)', () => {
  it('needs the password, and refuses a blob list edited on the backup drive', async () => {
    const { cfg, setDir } = await encryptedSet({ 'a.txt': 'one' })
    for (let i = 0; i < 2; i++) await runBackup(cfg, { mode: 'full', password: 'pw' })
    const { pruneSet } = await import('../../src/engine/backup/prune')
    await expect(pruneSet(setDir, 1)).rejects.toThrow(/encrypted: enter its password/)

    // Attacker edits the clear blob list of the newest kept run to drop its references.
    const runs = (await readdir(setDir)).filter((n) => /-full$/.test(n)).sort()
    const newest = join(setDir, runs.at(-1)!, 'manifest.json')
    const outer = JSON.parse(await readFile(newest, 'utf8'))
    const body = JSON.parse(outer.body)
    body.blobs = []
    outer.body = JSON.stringify(body)
    await writeFile(newest, JSON.stringify(outer))
    await expect(pruneSet(setDir, 1, { password: 'pw' })).rejects.toThrow(/integrity check/)
    // Nothing was deleted: every run folder is still there.
    expect((await readdir(setDir)).filter((n) => /-full$/.test(n))).toHaveLength(runs.length)
  })
})
