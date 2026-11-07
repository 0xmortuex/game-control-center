// Manifest paths are untrusted on restore. These tests edit a real manifest the way an attacker
// with write access to the backup destination could, then check nothing lands outside the target.

import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findSetDir, restoreRun, runBackup, sanitizeParts } from '../../src/engine/backup'
import { cleanup, makeSet, manifestOf, put, readTree, tempDir } from './helpers'

const dirs: string[] = []
afterEach(() => cleanup(dirs))

async function backedUp() {
  const base = await tempDir()
  dirs.push(base)
  const docs = join(base, 'docs')
  const dest = join(base, 'dest')
  await mkdir(dest)
  await put(docs, 'a.txt', 'payload')
  const cfg = makeSet({ sources: [docs], destination: dest })
  const r = await runBackup(cfg, { mode: 'full' })
  const setDir = (await findSetDir(dest, cfg.id))!
  return { base, setDir, runId: r.runId }
}

async function rewrite(setDir: string, runId: string, edit: (m: Record<string, any>) => void) {
  const p = join(setDir, runId, 'manifest.json')
  const m = JSON.parse(await readFile(p, 'utf8'))
  edit(m)
  await writeFile(p, JSON.stringify(m))
}

describe('restore path safety', () => {
  it('keeps traversal and absolute paths inside the restore folder', async () => {
    const { base, setDir, runId } = await backedUp()
    const evil = ['docs/../../../evil1.txt', 'docs\\..\\..\\evil2.txt', 'C:\\Windows\\evil3.txt', '/abs/evil4.txt', '\\\\server\\share\\evil5.txt', '..', 'docs/con.txt', 'docs/x:stream']
    await rewrite(setDir, runId, (m) => {
      const e = m.files[0]
      m.files = evil.map((path) => ({ ...e, path }))
    })
    const zone = join(base, 'zone')
    const target = join(zone, 'target')
    await mkdir(target, { recursive: true })
    const res = await restoreRun(setDir, runId, { expectEncrypted: false, target: { kind: 'folder', path: target }, conflict: 'rename' })
    expect(res.failed).toEqual([])
    expect(res.restored + res.renamed).toBe(evil.length)
    // Nothing next to the target, nothing in the test root besides what we made.
    expect(await readdir(zone)).toEqual(['target'])
    expect((await readdir(base)).sort()).toEqual(['dest', 'docs', 'zone'])
    const files = [...(await readTree(target)).keys()].sort()
    expect(files).toContain('docs/_/_/_/evil1.txt')
    expect(files).toContain('C_/Windows/evil3.txt')
    expect(files).toContain('abs/evil4.txt')
    expect(files).toContain('server/share/evil5.txt')
    expect(files).toContain('docs/_con.txt')
    for (const f of files) expect((await readFile(join(target, ...f.split('/')))).toString()).toBe('payload')
  })

  it('rejects manifests whose blob references try to leave the set folder', async () => {
    const { base, setDir, runId } = await backedUp()
    await rewrite(setDir, runId, (m) => {
      m.files[0].run = '..\\..\\docs'
    })
    await expect(manifestOf(setDir, runId)).rejects.toThrow(/invalid file entries/)
    await rewrite(setDir, runId, (m) => {
      m.files[0].run = runId
      m.files[0].blob = '..\\..\\set.json'
    })
    await expect(restoreRun(setDir, runId, { expectEncrypted: false, target: { kind: 'folder', path: join(base, 't') }, conflict: 'skip' })).rejects.toThrow(/invalid file entries/)
  })

  it('does not follow a junction inside the restore folder', async () => {
    const { base, setDir, runId } = await backedUp()
    const target = join(base, 'target')
    const outside = join(base, 'outside')
    await mkdir(target)
    await mkdir(outside)
    // Junctions need no admin rights on Windows; elsewhere this is a directory symlink.
    await symlink(outside, join(target, 'docs'), 'junction')
    const res = await restoreRun(setDir, runId, { expectEncrypted: false, target: { kind: 'folder', path: target }, conflict: 'overwrite' })
    expect(res.restored).toBe(0)
    expect(res.failed[0]!.error).toMatch(/redirects outside/)
    expect(await readdir(outside)).toEqual([])
  })

  it('sanitizes path parts', () => {
    expect(sanitizeParts('..\\..\\x')).toEqual(['_', '_', 'x'])
    expect(sanitizeParts('C:\\a\\b')).toEqual(['C_', 'a', 'b'])
    expect(sanitizeParts('a/./b/ trailing. ')).toEqual(['a', 'b', ' trailing'])
    expect(sanitizeParts('aux/nul.txt')).toEqual(['_aux', '_nul.txt'])
  })
})
