import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runClean, scanCategories, selectionTotals, listFiles, TRASH_LIMIT_BYTES, type CleanerEnv, type CleanScan, type RunDeps } from '../src/main/tools/cleaner'
import { realIo, ScanCancelledError, isSkippable } from '../src/main/tools/walk'

const NOW = Date.UTC(2026, 9, 12)
const DAY = 24 * 60 * 60 * 1000

let base: string
let env: CleanerEnv
let outside: string
let ownData: string

function put(file: string, content: string, ageDays = 0): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  const t = new Date(NOW - ageDays * DAY)
  fs.utimesSync(file, t, t)
}

beforeAll(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-clean-')))
  env = {
    tempDir: path.join(base, 'Local', 'Temp'),
    localAppData: path.join(base, 'Local'),
    appData: path.join(base, 'Roaming'),
    programData: path.join(base, 'ProgramData'),
    systemRoot: path.join(base, 'Windows')
  }
  outside = path.join(base, 'Documents')
  ownData = path.join(env.tempDir, 'gcc-own-data')
  // user temp
  put(path.join(env.tempDir, 'old1.tmp'), 'a'.repeat(1000), 30)
  put(path.join(env.tempDir, 'sub', 'old2.tmp'), 'b'.repeat(2000), 10)
  put(path.join(env.tempDir, 'new1.tmp'), 'c'.repeat(500), 1)
  put(path.join(ownData, 'data.json'), '{}', 40) // this app's own folder: never offered
  // not junk
  put(path.join(outside, 'thesis.docx'), 'precious', 100)
  fs.symlinkSync(outside, path.join(env.tempDir, 'link-to-docs'), 'junction')
  // windows caches
  put(path.join(env.localAppData, 'Microsoft', 'Windows', 'INetCache', 'IE', 'x.dat'), 'i'.repeat(300))
  put(path.join(env.localAppData, 'Microsoft', 'Windows', 'Explorer', 'thumbcache_256.db'), 't'.repeat(400))
  put(path.join(env.localAppData, 'Microsoft', 'Windows', 'Explorer', 'ExplorerStartupLog.etl'), 'not a thumbnail')
  put(path.join(env.localAppData, 'CrashDumps', 'app.dmp'), 'd'.repeat(600))
  put(path.join(env.localAppData, 'D3DSCache', 'shader.bin'), 's'.repeat(700))
  // browsers: only cache folders
  put(path.join(env.localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'Cache', 'Cache_Data', 'f_000001'), 'c'.repeat(800))
  put(path.join(env.localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'Code Cache', 'js', 'a'), 'c'.repeat(100))
  put(path.join(env.localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'Cookies'), 'COOKIES')
  put(path.join(env.localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'History'), 'HISTORY')
  put(path.join(env.localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'Login Data'), 'LOGINS')
  put(path.join(env.localAppData, 'Google', 'Chrome', 'User Data', 'Profile 2', 'GPUCache', 'g'), 'g'.repeat(50))
  put(path.join(env.localAppData, 'Google', 'Chrome', 'User Data', 'System Profile', 'Cache', 'z'), 'z'.repeat(50))
  put(path.join(env.localAppData, 'Mozilla', 'Firefox', 'Profiles', 'abc.default-release', 'cache2', 'entries', 'e1'), 'f'.repeat(900))
  put(path.join(env.localAppData, 'Mozilla', 'Firefox', 'Profiles', 'abc.default-release', 'cookies.sqlite'), 'COOKIES')
  // admin-only places
  put(path.join(env.systemRoot, 'Temp', 'w.tmp'), 'w'.repeat(111))
  put(path.join(env.systemRoot, 'SoftwareDistribution', 'Download', 'u.cab'), 'u'.repeat(222))
  put(path.join(env.programData, 'Microsoft', 'Windows', 'WER', 'ReportArchive', 'r.wer'), 'r'.repeat(333))
})

afterAll(() => {
  fs.rmdirSync(path.join(env.tempDir, 'link-to-docs'))
  fs.rmSync(base, { recursive: true, force: true })
})

const scan = (extra: Partial<Parameters<typeof scanCategories>[0]> = {}): Promise<CleanScan> =>
  scanCategories({ env, now: NOW, excluded: [ownData], ...extra })
const cat = (s: CleanScan, id: string) => {
  const c = s.categories.find((x) => x.id === id)
  if (!c) throw new Error(`no category ${id}`)
  return c
}
const names = (s: CleanScan, id: string): string[] => (s.files.get(id as never) ?? []).map((f) => path.basename(f.path)).sort()

describe('scan', () => {
  it('splits Temp by age and selects only the old files by default', async () => {
    const s = await scan()
    expect(names(s, 'user-temp-old')).toEqual(['old1.tmp', 'old2.tmp'])
    expect(names(s, 'user-temp-recent')).toEqual(['new1.tmp'])
    expect(cat(s, 'user-temp-old').bytes).toBe(3000)
    expect(s.categories.filter((c) => c.selectedByDefault).map((c) => c.id)).toEqual(['user-temp-old'])
  })

  it('does not follow a junction out of Temp, and never lists the app\'s own data folder', async () => {
    const s = await scan()
    const all = [...s.files.values()].flat().map((f) => f.path)
    expect(all.some((p) => p.includes('thesis.docx'))).toBe(false)
    expect(all.some((p) => p.includes('gcc-own-data'))).toBe(false)
  })

  it('lists only thumbnail cache files from the Explorer folder', async () => {
    const s = await scan()
    expect(names(s, 'thumbnails')).toEqual(['thumbcache_256.db'])
  })

  it('lists only the cache folders of browser profiles, never cookies, history or logins', async () => {
    const s = await scan()
    expect(names(s, 'browser-chrome')).toEqual(['a', 'f_000001', 'g'])
    expect(names(s, 'browser-firefox')).toEqual(['e1'])
    const all = [...s.files.values()].flat().map((f) => f.path.toLowerCase())
    for (const secret of ['cookies', 'history', 'login data', 'cookies.sqlite', 'system profile']) {
      expect(all.some((p) => p.includes(secret))).toBe(false)
    }
  })

  it('reports the admin-only places for size but marks them as not cleanable', async () => {
    const s = await scan()
    for (const id of ['windows-temp', 'windows-update', 'wer-system']) {
      expect(cat(s, id).access).toBe('needs-admin')
      expect(cat(s, id).selectedByDefault).toBe(false)
      expect(cat(s, id).fileCount).toBe(1)
    }
    expect(() => selectionTotals(s, ['windows-temp'])).toThrow(/administrator/)
  })

  it('a missing location is an empty category, not an error', async () => {
    const s = await scan()
    expect(cat(s, 'shader-amd').fileCount).toBe(0)
    expect(cat(s, 'shader-amd').problem).toBeNull()
  })

  it('gives the exact count and size a confirmation must state', async () => {
    const s = await scan()
    expect(selectionTotals(s, ['user-temp-old'])).toEqual({ count: 2, bytes: 3000, permanentCount: 0, permanentBytes: 0 })
    expect(selectionTotals(s, ['user-temp-old', 'crash-dumps'])).toMatchObject({ count: 3, bytes: 3600 })
  })

  it('lists the largest files first', async () => {
    const s = await scan()
    const l = listFiles(s, 'user-temp-old', 1)
    expect(l.total).toBe(2)
    expect(l.files.map((f) => path.basename(f.path))).toEqual(['old2.tmp'])
  })

  it('stops when cancelled', async () => {
    const ac = new AbortController()
    ac.abort()
    await expect(scan({ signal: ac.signal })).rejects.toBeInstanceOf(ScanCancelledError)
  })

  it('counts a folder Windows would not open and carries on', async () => {
    const denied = path.join(env.tempDir, 'sub')
    const io = {
      readdir: async (d: string) => {
        if (d === denied) throw Object.assign(new Error('denied'), { code: 'EPERM' })
        return realIo.readdir(d)
      },
      lstat: realIo.lstat
    }
    const s = await scan({ io })
    expect(cat(s, 'user-temp-old').unreadable).toBe(1)
    expect(names(s, 'user-temp-old')).toEqual(['old1.tmp'])
  })

  it('raises an unexpected read error instead of hiding it', async () => {
    const io = {
      readdir: async (): Promise<never> => {
        throw Object.assign(new Error('disk on fire'), { code: 'EIO' })
      },
      lstat: realIo.lstat
    }
    await expect(scan({ io })).rejects.toThrow(/disk on fire/)
    expect(isSkippable(Object.assign(new Error('x'), { code: 'EIO' }))).toBe(false)
  })
})

function deps(over: Partial<RunDeps> = {}): RunDeps & { trashed: string[]; unlinked: string[] } {
  const trashed: string[] = []
  const unlinked: string[] = []
  return {
    trashed,
    unlinked,
    mode: 'recycle',
    trash: async (p) => {
      trashed.push(p)
      fs.rmSync(p) // stands in for the Recycle Bin: the file leaves its folder
    },
    unlink: async (p) => {
      unlinked.push(p)
      fs.rmSync(p)
    },
    lstat: async (p) => {
      const st = fs.lstatSync(p)
      return { size: st.size, isFile: st.isFile(), isLink: st.isSymbolicLink() }
    },
    realpath: fs.realpathSync.native,
    ...over
  }
}

describe('run', () => {
  it('removes only the files of the chosen categories', async () => {
    const s = await scan()
    const d = deps()
    const r = await runClean(s, ['user-temp-old'], d)
    expect(r).toMatchObject({ removedCount: 2, removedBytes: 3000, trashedCount: 2, permanentCount: 0, skippedCount: 0 })
    expect(fs.existsSync(path.join(env.tempDir, 'old1.tmp'))).toBe(false)
    expect(fs.existsSync(path.join(env.tempDir, 'new1.tmp'))).toBe(true)
    expect(fs.existsSync(path.join(outside, 'thesis.docx'))).toBe(true)
    expect(fs.existsSync(path.join(env.localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'Cookies'))).toBe(true)
  })

  it('refuses an admin-only category', async () => {
    const s = await scan()
    await expect(runClean(s, ['windows-temp'], deps())).rejects.toThrow(/administrator/)
    expect(fs.existsSync(path.join(env.systemRoot, 'Temp', 'w.tmp'))).toBe(true)
  })

  it('skips a file that is in use and reports it, without stopping', async () => {
    const s = await scan()
    const d = deps({
      trash: async (p) => {
        if (p.endsWith('shader.bin')) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
        fs.rmSync(p)
      },
      unlink: async (p) => {
        if (p.endsWith('shader.bin')) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
        fs.rmSync(p)
      }
    })
    const r = await runClean(s, ['shader-d3d', 'crash-dumps'], d)
    expect(r.removedCount).toBe(1)
    expect(r.skippedCount).toBe(1)
    expect(r.skipped[0]?.path.endsWith('shader.bin')).toBe(true)
    expect(r.skipped[0]?.reason).toMatch(/in use/)
    expect(fs.existsSync(path.join(env.localAppData, 'D3DSCache', 'shader.bin'))).toBe(true)
  })

  it('deletes files of 2 GB or more permanently, and says so in the result', async () => {
    const big = path.join(env.localAppData, 'CrashDumps', 'big.dmp')
    put(big, 'big')
    const s = await scan()
    const d = deps({
      lstat: async (p) => {
        const st = fs.lstatSync(p)
        return { size: p === big ? TRASH_LIMIT_BYTES + 1 : st.size, isFile: true, isLink: false }
      }
    })
    const r = await runClean(s, ['crash-dumps'], d)
    expect(r.permanentCount).toBe(1)
    expect(r.trashedCount).toBe(0) // (the other dump of the folder is gone from an earlier test)
    expect(d.unlinked).toEqual([big])
  })

  it('refuses a file that was swapped for a link after the scan', async () => {
    const s = await scan()
    const victim = path.join(env.localAppData, 'INetCacheSwap')
    fs.mkdirSync(victim)
    const target = path.join(env.localAppData, 'Microsoft', 'Windows', 'INetCache', 'IE', 'x.dat')
    const real = fs.realpathSync.native
    const d = deps({
      // Windows says this file really lives somewhere else now.
      realpath: (p) => (p === target ? path.join(victim, 'x.dat') : real(p))
    })
    const r = await runClean(s, ['inet-cache'], d)
    expect(r.removedCount).toBe(0)
    expect(r.skipped[0]?.reason).toMatch(/really lives at/)
    expect(fs.existsSync(target)).toBe(true)
    fs.rmdirSync(victim)
  })

  it('deletes a small file for good when the Recycle Bin refuses it, and counts it as a fallback', async () => {
    const s = await scan()
    const d = deps({
      trash: async () => {
        throw new Error('no recycle bin on this drive')
      }
    })
    const r = await runClean(s, ['browser-firefox'], d)
    expect(r).toMatchObject({ removedCount: 1, trashedCount: 0, permanentCount: 1, fallbackCount: 1, skippedCount: 0 })
    expect(d.unlinked).toHaveLength(1)
  })

  it('a file the Recycle Bin and a permanent delete both fail on is skipped', async () => {
    // the test above removed the shared fixture file
    put(path.join(env.localAppData, 'Mozilla', 'Firefox', 'Profiles', 'abc.default-release', 'cache2', 'entries', 'e1'), 'f'.repeat(900))
    const s = await scan()
    const d = deps({
      trash: async () => {
        throw new Error('no recycle bin on this drive')
      },
      unlink: async () => {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
    })
    const r = await runClean(s, ['browser-firefox'], d)
    expect(r).toMatchObject({ removedCount: 0, fallbackCount: 0, skippedCount: 1 })
    expect(names(s, 'browser-firefox')).toEqual(['e1'])
  })

  it('a file that vanished is reported as already gone', async () => {
    const s = await scan()
    fs.rmSync(path.join(env.localAppData, 'Google', 'Chrome', 'User Data', 'Profile 2', 'GPUCache', 'g'))
    const r = await runClean(s, ['browser-chrome'], deps())
    expect(r.removedCount).toBe(2)
    expect(r.skipped.map((x) => x.reason)).toEqual(['it was already gone'])
  })
})
