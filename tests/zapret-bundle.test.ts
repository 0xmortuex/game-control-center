import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ImportRefusedError,
  importBundle,
  planImport,
  sha256Buffer,
  verifyBundle,
  zapretVersionFromPath,
  type BundleDeps
} from '../src/main/zapret/bundle'
import { ZAPRET_NOTICE } from '../src/main/zapret/notice'
import type { ConfirmedFile } from '../src/shared/zapret'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-zbundle-'))
  dirs.push(d)
  return d
}

/** A fake Zapret folder: winws.exe names the DLLs it needs (as a real import table does), plus tools it does not need. */
function makeSource(root: string, overrides: Record<string, string> = {}): string {
  const src = path.join(root, 'zapret-v72.10')
  const bin = path.join(src, 'binaries', 'windows-x86_64')
  fs.mkdirSync(bin, { recursive: true })
  const files: Record<string, string> = {
    'winws.exe': 'MZ fake winws imports cygwin1.dll WinDivert.dll KERNEL32.dll',
    'WinDivert.dll': 'MZ fake windivert loads WinDivert64.sys',
    'WinDivert64.sys': 'fake driver',
    'cygwin1.dll': 'fake cygwin runtime',
    'list.txt': 'roblox.com\nrbxcdn.com\n',
    'ip2net.exe': 'tool',
    'mdig.exe': 'tool',
    'killall.exe': 'tool',
    'install_zapret.cmd': 'rem install',
    ...overrides
  }
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(bin, name), text)
  return src
}

let nonceCounter = 0
const deps = (extra: Partial<BundleDeps> = {}): BundleDeps => ({
  fileVersion: async (file) => (path.basename(file) === 'WinDivert.dll' ? '2.2.2.0' : null),
  now: () => new Date('2026-10-12T10:00:00Z'),
  nonce: () => `n${++nonceCounter}`,
  ...extra
})

const sha = (text: string): string => crypto.createHash('sha256').update(text).digest('hex')

async function confirmAll(src: string, dest: string, d: BundleDeps): Promise<ConfirmedFile[]> {
  const plan = await planImport(src, dest, null, d)
  return plan.files.map((f) => ({ name: f.name, sha256: f.sha256 }))
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name)
      if (e.isDirectory()) walk(full)
      else out[path.relative(dir, full)] = `${sha256Buffer(fs.readFileSync(full))}:${fs.statSync(full).mtimeMs}`
    }
  }
  walk(dir)
  return out
}

describe('import plan (read only)', () => {
  it('lists what winws needs with real sizes and SHA-256, and says what it leaves out', async () => {
    const root = tmp()
    const src = makeSource(root)
    const plan = await planImport(src, path.join(root, 'app-zapret'), null, deps())
    expect(plan.problems).toEqual([])
    expect(plan.files.map((f) => f.name)).toEqual(['cygwin1.dll', 'list.txt', 'winws.exe', 'WinDivert.dll', 'WinDivert64.sys'].sort((a, b) => a.localeCompare(b)))
    const winws = plan.files.find((f) => f.name === 'winws.exe')
    expect(winws).toMatchObject({ role: 'program', sha256: sha('MZ fake winws imports cygwin1.dll WinDivert.dll KERNEL32.dll'), state: 'new', sizeBytes: Buffer.byteLength('MZ fake winws imports cygwin1.dll WinDivert.dll KERNEL32.dll') })
    expect(plan.files.find((f) => f.name === 'WinDivert.dll')?.version).toBe('2.2.2.0')
    expect(plan.versions).toEqual({ zapretFromFolderName: '72.10', winws: null, windivert: '2.2.2.0' })
    expect(plan.skipped.map((s) => s.name).sort()).toEqual(['install_zapret.cmd', 'ip2net.exe', 'killall.exe', 'mdig.exe'])
    expect(plan.upToDate).toBe(false)
  })

  it('also takes a support DLL that a copied program names, but not an unrelated one', async () => {
    const root = tmp()
    const src = makeSource(root, {
      'winws.exe': 'MZ imports cygwin1.dll WinDivert.dll cygz.dll',
      'cygz.dll': 'support',
      'unrelated.dll': 'not named by anything'
    })
    const plan = await planImport(src, path.join(root, 'app'), null, deps())
    expect(plan.files.map((f) => f.name)).toContain('cygz.dll')
    expect(plan.files.map((f) => f.name)).not.toContain('unrelated.dll')
    expect(plan.skipped).toContainEqual({ name: 'unrelated.dll', reason: 'not needed by winws' })
  })

  it('reports each missing required file and does not import', async () => {
    const root = tmp()
    const src = makeSource(root)
    fs.rmSync(path.join(src, 'binaries', 'windows-x86_64', 'cygwin1.dll'))
    const dest = path.join(root, 'app')
    const plan = await planImport(src, dest, null, deps())
    expect(plan.problems.join(' ')).toMatch(/cygwin1\.dll is missing/)
    await expect(importBundle({ sourceDir: src, destRoot: dest, confirmed: [], previous: null }, deps())).rejects.toThrow(ImportRefusedError)
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('accepts the binaries folder itself, and refuses a folder without winws.exe', async () => {
    const root = tmp()
    const src = makeSource(root)
    const direct = await planImport(path.join(src, 'binaries', 'windows-x86_64'), path.join(root, 'app'), null, deps())
    expect(direct.problems).toEqual([])
    const empty = path.join(root, 'empty')
    fs.mkdirSync(empty)
    expect((await planImport(empty, path.join(root, 'app'), null, deps())).problems[0]).toMatch(/winws\.exe was not found/)
    expect((await planImport(path.join(root, 'nope'), path.join(root, 'app'), null, deps())).problems[0]).toMatch(/is not a folder/)
  })

  it('reads the Zapret version from the folder name', () => {
    expect(zapretVersionFromPath('C:\\zapret-v72.10')).toBe('72.10')
    expect(zapretVersionFromPath('D:\\tools\\zapret_71\\binaries\\windows-x86_64')).toBe('71')
    expect(zapretVersionFromPath('C:\\Games\\bypass')).toBeNull()
  })
})

describe('import', () => {
  it('copies byte for byte after confirmation, never touches the source, writes the NOTICE and leaves no staging folder', async () => {
    const root = tmp()
    const src = makeSource(root)
    const dest = path.join(root, 'app', 'zapret')
    const before = snapshot(src)
    const d = deps()
    const confirmed = await confirmAll(src, dest, d)
    const r = await importBundle({ sourceDir: src, destRoot: dest, confirmed, previous: null }, d)

    expect(r.changed).toBe(true)
    expect(snapshot(src)).toEqual(before) // the original folder is exactly as it was (content and mtimes)
    const bin = path.join(dest, 'binaries', 'windows-x86_64')
    for (const f of r.record.files) expect(sha256Buffer(fs.readFileSync(path.join(bin, f.name)))).toBe(f.sha256)
    expect(fs.readFileSync(path.join(dest, 'NOTICE.txt'), 'utf8')).toBe(ZAPRET_NOTICE)
    expect(ZAPRET_NOTICE).toMatch(/MIT/)
    expect(ZAPRET_NOTICE).toMatch(/LGPL-3\.0/)
    expect(ZAPRET_NOTICE).toMatch(/not link/)
    expect(fs.readdirSync(dest).filter((n) => n.startsWith('.'))).toEqual([])
    expect(r.record).toMatchObject({ sourceDir: src, destDir: dest, importedAt: '2026-10-12T10:00:00.000Z' })
    expect(r.record.versions.zapretFromFolderName).toBe('72.10')
    expect(r.next).toBe('The files are copied.') // the service adds the helper step (re-pin or set up)
  })

  it('refuses a file whose hash is not the one the owner confirmed, and changes nothing', async () => {
    const root = tmp()
    const src = makeSource(root)
    const dest = path.join(root, 'app')
    const d = deps()
    const confirmed = (await confirmAll(src, dest, d)).map((c) => (c.name === 'winws.exe' ? { ...c, sha256: 'f'.repeat(64) } : c))
    await expect(importBundle({ sourceDir: src, destRoot: dest, confirmed, previous: null }, d)).rejects.toThrow(/winws\.exe is different now from the file you confirmed/)
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('refuses when the source changed after the owner confirmed it', async () => {
    const root = tmp()
    const src = makeSource(root)
    const dest = path.join(root, 'app')
    const d = deps()
    const confirmed = await confirmAll(src, dest, d)
    fs.writeFileSync(path.join(src, 'binaries', 'windows-x86_64', 'winws.exe'), 'MZ swapped after confirmation cygwin1.dll WinDivert.dll')
    await expect(importBundle({ sourceDir: src, destRoot: dest, confirmed, previous: null }, d)).rejects.toThrow(/different now/)
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('refuses files that were not confirmed, and confirmations for files that are not part of the import', async () => {
    const root = tmp()
    const src = makeSource(root)
    const dest = path.join(root, 'app')
    const d = deps()
    const all = await confirmAll(src, dest, d)
    await expect(importBundle({ sourceDir: src, destRoot: dest, confirmed: all.filter((c) => c.name !== 'list.txt'), previous: null }, d)).rejects.toThrow(/list\.txt was not in the list you confirmed/)
    await expect(importBundle({ sourceDir: src, destRoot: dest, confirmed: [...all, { name: 'evil.exe', sha256: 'a'.repeat(64) }], previous: null }, d)).rejects.toThrow(/evil\.exe was confirmed but is no longer part/)
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('removes the staging folder and creates nothing when a copy fails half way', async () => {
    const root = tmp()
    const src = makeSource(root)
    const dest = path.join(root, 'app')
    let calls = 0
    const d = deps({
      copyFile: (from, to) => {
        calls++
        if (calls === 3) throw new Error('disk full (simulated)')
        fs.copyFileSync(from, to)
      }
    })
    const confirmed = await confirmAll(src, dest, d)
    await expect(importBundle({ sourceDir: src, destRoot: dest, confirmed, previous: null }, d)).rejects.toThrow(/disk full/)
    expect(calls).toBe(3)
    expect(fs.existsSync(path.join(dest, 'binaries'))).toBe(false)
    expect(fs.existsSync(dest) ? fs.readdirSync(dest) : []).toEqual([])
  })

  it('leaves the previous copy exactly as it was when a re-import fails half way', async () => {
    const root = tmp()
    const src = makeSource(root)
    const dest = path.join(root, 'app')
    const d = deps()
    const first = await importBundle({ sourceDir: src, destRoot: dest, confirmed: await confirmAll(src, dest, d), previous: null }, d)
    const before = snapshot(dest)

    fs.writeFileSync(path.join(src, 'binaries', 'windows-x86_64', 'winws.exe'), 'MZ NEW winws cygwin1.dll WinDivert.dll')
    let calls = 0
    const failing = deps({
      copyFile: (from, to) => {
        if (++calls === 4) throw new Error('copy failed (simulated)')
        fs.copyFileSync(from, to)
      }
    })
    const plan = await planImport(src, dest, first.record, failing)
    await expect(
      importBundle({ sourceDir: src, destRoot: dest, confirmed: plan.files.map((f) => ({ name: f.name, sha256: f.sha256 })), previous: first.record }, failing)
    ).rejects.toThrow(/copy failed/)
    expect(snapshot(dest)).toEqual(before)
    expect(fs.readdirSync(dest).filter((n) => n.startsWith('.'))).toEqual([])
  })

  it('is idempotent: importing the same files again changes nothing', async () => {
    const root = tmp()
    const src = makeSource(root)
    const dest = path.join(root, 'app')
    const d = deps()
    const first = await importBundle({ sourceDir: src, destRoot: dest, confirmed: await confirmAll(src, dest, d), previous: null }, d)
    const before = snapshot(dest)
    const plan = await planImport(src, dest, first.record, d)
    expect(plan.upToDate).toBe(true)
    const second = await importBundle({ sourceDir: src, destRoot: dest, confirmed: plan.files.map((f) => ({ name: f.name, sha256: f.sha256 })), previous: first.record }, d)
    expect(second.changed).toBe(false)
    expect(second.record).toEqual(first.record)
    expect(snapshot(dest)).toEqual(before)
  })

  it('updating replaces the program but keeps a hostlist the owner edited', async () => {
    const root = tmp()
    const src = makeSource(root)
    const dest = path.join(root, 'app')
    const d = deps()
    const first = await importBundle({ sourceDir: src, destRoot: dest, confirmed: await confirmAll(src, dest, d), previous: null }, d)
    const destList = path.join(dest, 'binaries', 'windows-x86_64', 'list.txt')
    fs.writeFileSync(destList, 'roblox.com\nrbxcdn.com\nmy-own-site.example\n') // the owner's edit
    const bin = path.join(src, 'binaries', 'windows-x86_64')
    fs.writeFileSync(path.join(bin, 'winws.exe'), 'MZ NEWER winws cygwin1.dll WinDivert.dll')
    fs.writeFileSync(path.join(bin, 'list.txt'), 'roblox.com\nrbxcdn.com\nfrom-new-release.example\n')

    const plan = await planImport(src, dest, first.record, d)
    expect(plan.files.find((f) => f.name === 'list.txt')?.state).toBe('kept-edited')
    expect(plan.files.find((f) => f.name === 'winws.exe')?.state).toBe('different')
    const r = await importBundle({ sourceDir: src, destRoot: dest, confirmed: plan.files.map((f) => ({ name: f.name, sha256: f.sha256 })), previous: first.record }, d)
    expect(r.changed).toBe(true)
    expect(r.keptLists).toEqual(['list.txt'])
    expect(fs.readFileSync(path.join(dest, 'binaries', 'windows-x86_64', 'winws.exe'), 'utf8')).toContain('NEWER')
    expect(fs.readFileSync(destList, 'utf8')).toContain('my-own-site.example')
    expect(r.record.files.find((f) => f.name === 'winws.exe')?.sha256).toBe(sha('MZ NEWER winws cygwin1.dll WinDivert.dll'))
  })

  it('replaces an unedited hostlist with the new release\'s one', async () => {
    const root = tmp()
    const src = makeSource(root)
    const dest = path.join(root, 'app')
    const d = deps()
    const first = await importBundle({ sourceDir: src, destRoot: dest, confirmed: await confirmAll(src, dest, d), previous: null }, d)
    fs.writeFileSync(path.join(src, 'binaries', 'windows-x86_64', 'list.txt'), 'roblox.com\nrbxcdn.com\nnew.example\n')
    const plan = await planImport(src, dest, first.record, d)
    expect(plan.files.find((f) => f.name === 'list.txt')?.state).toBe('different')
    await importBundle({ sourceDir: src, destRoot: dest, confirmed: plan.files.map((f) => ({ name: f.name, sha256: f.sha256 })), previous: first.record }, d)
    expect(fs.readFileSync(path.join(dest, 'binaries', 'windows-x86_64', 'list.txt'), 'utf8')).toContain('new.example')
  })
})

describe('verify the app copy', () => {
  it('flags a changed or missing program file, but not an edited hostlist', async () => {
    const root = tmp()
    const src = makeSource(root)
    const dest = path.join(root, 'app')
    const d = deps()
    const r = await importBundle({ sourceDir: src, destRoot: dest, confirmed: await confirmAll(src, dest, d), previous: null }, d)
    expect(verifyBundle(r.record, dest).ok).toBe(true)

    const bin = path.join(dest, 'binaries', 'windows-x86_64')
    fs.writeFileSync(path.join(bin, 'list.txt'), 'edited.example\n')
    expect(verifyBundle(r.record, dest).ok).toBe(true)

    fs.writeFileSync(path.join(bin, 'winws.exe'), 'tampered')
    fs.rmSync(path.join(bin, 'cygwin1.dll'))
    const report = verifyBundle(r.record, dest)
    expect(report.ok).toBe(false)
    expect(report.items.find((i) => i.name === 'winws.exe')?.state).toBe('changed')
    expect(report.items.find((i) => i.name === 'cygwin1.dll')?.state).toBe('missing')
  })
})
