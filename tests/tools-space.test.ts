import fs from 'node:fs'
import v8 from 'node:v8'
import vm from 'node:vm'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assertInsideScan, fileType, KEEP_MIN_BYTES, MAX_VIEW_ROWS, SpaceTree } from '../src/main/tools/space'
import { ScanCancelledError, type DirEntry, type StatInfo, type WalkIo } from '../src/main/tools/walk'
import { PathRefusedError } from '../src/main/tools/allowlist'

const MB = 1024 * 1024
const need = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error('expected a value')
  return v
}
let base: string
let root: string
let outside: string

function put(rel: string, bytes: number): void {
  const f = path.join(root, rel)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, Buffer.alloc(bytes, 1))
}

beforeAll(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-space-')))
  root = path.join(base, 'Drive')
  outside = path.join(base, 'Elsewhere')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'huge.bin'), Buffer.alloc(5 * MB))
  put('Games\\Big\\data.pak', 6 * MB)
  put('Games\\Big\\readme.txt', 100)
  put('Games\\Big\\sub\\tex.dds', 2 * MB)
  put('Videos\\clip.mp4', 3 * MB)
  put('Docs\\a.txt', 10)
  put('Docs\\b.txt', 20)
  put('Docs\\c.docx', 30)
  fs.mkdirSync(path.join(root, 'Empty'))
  fs.symlinkSync(outside, path.join(root, 'Games', 'portal'), 'junction')
})

afterAll(() => {
  fs.rmdirSync(path.join(root, 'Games', 'portal'))
  fs.rmSync(base, { recursive: true, force: true })
})

describe('file types', () => {
  it('maps extensions case-insensitively', () => {
    expect(fileType('Movie.MKV')).toBe('video')
    expect(fileType('a.dll')).toBe('program')
    expect(fileType('a.vhdx')).toBe('disc')
    expect(fileType('noext')).toBe('other')
    expect(fileType('.hidden')).toBe('other')
  })
})

describe('SpaceTree.scan on a real folder', () => {
  it('totals sizes and file counts, and never follows a junction', async () => {
    const t = await SpaceTree.scan(root)
    const s = t.summary()
    expect(s.root.size).toBe(6 * MB + 100 + 2 * MB + 3 * MB + 60)
    expect(s.root.files).toBe(7)
    expect(s.scannedFiles).toBe(7)
    expect(s.skippedLinks).toBe(1)
    expect(t.largest().map((f) => f.name)).toEqual(['data.pak', 'clip.mp4', 'tex.dds'])
  })

  it('lists children biggest first with percent of parent, aggregating small files', async () => {
    const t = await SpaceTree.scan(root)
    const top = t.view(t.rootId)
    expect(top.children.map((c) => c.name)).toEqual(['Games', 'Videos', 'Docs', 'Empty'])
    expect(top.children[0]?.percent).toBeCloseTo(((8 * MB + 100) / (11 * MB + 160)) * 100, 5)
    const docs = t.view(need(top.children[2]).id)
    expect(docs.children).toHaveLength(1)
    expect(docs.children[0]).toMatchObject({ kind: 'small-files', files: 3, size: 60 })
    expect(docs.trail.map((x) => x.name)).toEqual([root, 'Docs'])
  })

  it('colours folders by what they mostly hold and sums bytes per type', async () => {
    const t = await SpaceTree.scan(root)
    const top = t.view(t.rootId)
    expect(top.children.find((c) => c.name === 'Videos')?.type).toBe('video')
    expect(top.children.find((c) => c.name === 'Games')?.type).toBe('archive')
    expect(top.typeBytes.video).toBe(3 * MB)
    expect(top.typeBytes.archive).toBe(6 * MB)
    expect(top.typeBytes.image).toBe(2 * MB)
  })

  it('moving a file to the Recycle Bin takes its size out of every folder above', async () => {
    const t = await SpaceTree.scan(root)
    const games = need(t.view(t.rootId).children.find((c) => c.name === 'Games'))
    const big = need(t.view(games.id).children.find((c) => c.name === 'Big'))
    const pak = need(t.view(big.id).children.find((c) => c.name === 'data.pak'))
    expect(t.actionPath(pak.id)).toBe(path.join(root, 'Games', 'Big', 'data.pak'))
    t.removeNode(pak.id)
    expect(t.summary().root.size).toBe(5 * MB + 160)
    expect(t.view(big.id).children.map((c) => c.name)).not.toContain('data.pak')
    expect(t.view(t.rootId).typeBytes.archive).toBe(0)
    expect(t.largest().map((f) => f.name)).toEqual(['clip.mp4', 'tex.dds'])
    expect(() => t.actionPath(pak.id)).toThrow(/not in the scan/)
  })

  it('refuses actions on the scanned folder itself and on unknown ids', async () => {
    const t = await SpaceTree.scan(root)
    expect(() => t.actionPath(0)).toThrow()
    expect(() => t.actionPath(9999)).toThrow()
    expect(() => t.view(9999)).toThrow()
  })

  it('stops when cancelled', async () => {
    const ac = new AbortController()
    ac.abort()
    await expect(SpaceTree.scan(root, { signal: ac.signal })).rejects.toBeInstanceOf(ScanCancelledError)
  })

  it('fails clearly for a folder that cannot be opened', async () => {
    await expect(SpaceTree.scan(path.join(base, 'nope'))).rejects.toThrow(/could not be opened/)
  })
})

// An in-memory file system: lets us test a million files without writing one.
function fakeIo(dirs: number, filesPerDir: number, denied: ReadonlySet<string> = new Set()): WalkIo {
  const entriesOf = (p: string): DirEntry[] => {
    if (p === 'C:\\') return Array.from({ length: dirs }, (_, i) => ({ name: `d${i}`, isDirectory: true, isFile: false, isLink: false }))
    return Array.from({ length: filesPerDir }, (_, i) => ({ name: `f${i}.${i % 50 === 0 ? 'mp4' : 'txt'}`, isDirectory: false, isFile: true, isLink: false }))
  }
  return {
    readdir: async (p) => {
      if (denied.has(p)) throw Object.assign(new Error('Access is denied'), { code: 'EPERM' })
      return entriesOf(p)
    },
    lstat: async (p): Promise<StatInfo> => {
      const n = Number(/f(\d+)\./.exec(p)?.[1] ?? 0)
      return { size: n % 50 === 0 ? 2 * MB : 1000, mtimeMs: 0, isFile: true, isDirectory: false, isLink: false }
    }
  }
}

describe('SpaceTree.scan at scale', () => {
  it('handles 1.2 million files with bounded memory, aggregating small files', async () => {
    const dirs = 400
    const per = 3000
    v8.setFlagsFromString('--expose_gc')
    const gc = vm.runInNewContext('gc') as () => void
    gc()
    const before = process.memoryUsage().heapUsed
    const t = await SpaceTree.scan('C:\\', { io: fakeIo(dirs, per), concurrency: 16 })
    const s = t.summary()
    expect(s.scannedFiles).toBe(dirs * per)
    // 60 of every 3000 files are 2 MB, the rest 1000 bytes.
    expect(s.root.size).toBe(dirs * (60 * 2 * MB + 2940 * 1000))
    gc()
    const grew = process.memoryUsage().heapUsed - before
    console.log(`retained after scanning ${dirs * per} files: ${(grew / MB).toFixed(1)} MB`)
    // One record per folder plus the big files only: far below one record per file (~200 MB+).
    expect(grew).toBeLessThan(60 * MB)
    const d0 = t.view(need(t.view(t.rootId).children.find((c) => c.kind === 'dir')).id)
    expect(d0.children.filter((c) => c.kind === 'file')).toHaveLength(60)
    expect(d0.children.find((c) => c.kind === 'small-files')?.files).toBe(2940)
    expect(KEEP_MIN_BYTES).toBe(MB)
  }, 120000)

  it('counts unreadable folders and keeps going', async () => {
    const t = await SpaceTree.scan('C:\\', { io: fakeIo(5, 10, new Set(['C:\\d2'])) })
    const s = t.summary()
    expect(s.unreadableDirs).toBe(1)
    expect(s.unreadableSample).toEqual(['C:\\d2'])
    expect(s.scannedFiles).toBe(40)
    expect(t.view(t.rootId).children.find((c) => c.name === 'd2')?.kind).toBe('unreadable')
  })

  it('lists at most 300 entries of a folder and folds the rest into one entry that keeps the size', async () => {
    const t = await SpaceTree.scan('C:\\', { io: fakeIo(1000, 2) })
    const v = t.view(t.rootId)
    expect(v.children).toHaveLength(MAX_VIEW_ROWS + 1)
    const rest = v.children.find((c) => c.kind === 'small-files')
    expect(rest).toMatchObject({ files: (1000 - MAX_VIEW_ROWS) * 2 })
    expect(v.children.reduce((s, c) => s + c.size, 0)).toBe(t.summary().root.size)
  })

  it('raises an error that is not an access problem', async () => {
    const io: WalkIo = {
      readdir: async () => {
        throw Object.assign(new Error('the disk is gone'), { code: 'EIO' })
      },
      lstat: async () => {
        throw new Error('unused')
      }
    }
    await expect(SpaceTree.scan('C:\\', { io })).rejects.toThrow(/the disk is gone/)
  })
})

describe('assertInsideScan (used before a Recycle Bin move)', () => {
  const rootPath = 'C:\\Scan'
  const same = (p: string): string => p
  it('accepts a path inside the scanned folder', () => {
    expect(() => assertInsideScan(rootPath, 'C:\\Scan\\a\\b.txt', same)).not.toThrow()
  })
  it('refuses the folder itself, siblings, traversal and links', () => {
    expect(() => assertInsideScan(rootPath, 'C:\\Scan', same)).toThrow(PathRefusedError)
    expect(() => assertInsideScan(rootPath, 'C:\\Scan2\\a', same)).toThrow(PathRefusedError)
    expect(() => assertInsideScan(rootPath, 'C:\\Scan\\..\\Windows\\x', same)).toThrow(PathRefusedError)
    expect(() => assertInsideScan(rootPath, 'C:\\Scan\\link\\a', () => 'D:\\Other\\a')).toThrow(/really lives at/)
  })
  it('a whole-drive scan accepts files on that drive', () => {
    expect(() => assertInsideScan('C:\\', 'C:\\Games\\a.bin', same)).not.toThrow()
    expect(() => assertInsideScan('C:\\', 'D:\\Games\\a.bin', same)).toThrow(PathRefusedError)
  })
})
