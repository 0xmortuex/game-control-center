import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DELETE_CONCURRENCY, RECYCLE_CONCURRENCY, runClean, scanCategories, selectionTotals, type CleanerEnv, type CleanScan, type RunDeps } from '../src/main/tools/cleaner'
import { ToolsService, type ToolsServiceDeps } from '../src/main/tools/service'
import type { ToolsProgress } from '../src/shared/tools'
import { i18nFor } from '../src/shared/i18n'

const CLEAN_ALREADY_RUNNING = i18nFor('en').t('tools.clean.alreadyRunning')
import { estimateRemaining } from '../src/renderer/src/pages/tools-format'

const NOW = Date.UTC(2026, 9, 12)
const DAY = 24 * 60 * 60 * 1000
const FILES = 300

let base: string
let env: CleanerEnv

function fill(dir: string, n: number, prefix = 'f'): void {
  fs.mkdirSync(dir, { recursive: true })
  const t = new Date(NOW - 30 * DAY)
  for (let i = 0; i < n; i++) {
    const f = path.join(dir, `${prefix}${i}.tmp`)
    fs.writeFileSync(f, 'x'.repeat(10 + (i % 7)))
    fs.utimesSync(f, t, t)
  }
}

beforeAll(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-clean-run-')))
  env = {
    tempDir: path.join(base, 'Local', 'Temp'),
    localAppData: path.join(base, 'Local'),
    appData: path.join(base, 'Roaming'),
    programData: path.join(base, 'ProgramData'),
    systemRoot: path.join(base, 'Windows')
  }
})
afterAll(() => fs.rmSync(base, { recursive: true, force: true }))

const scanOf = (): Promise<CleanScan> => scanCategories({ env, now: NOW, excluded: [] })
const tick = (): Promise<void> => new Promise((r) => setImmediate(r))
const count = (dir: string): number => fs.readdirSync(dir).length

type Probe = RunDeps & { calls: { trash: number; unlink: number }; maxInFlight: () => number }

/** Deps whose trash/unlink really remove the file after a short yield, and record how many ran at once. */
function probe(mode: RunDeps['mode'], over: Partial<RunDeps> = {}): Probe {
  let inFlight = 0
  let max = 0
  const calls = { trash: 0, unlink: 0 }
  const remove =
    (kind: 'trash' | 'unlink') =>
    async (p: string): Promise<void> => {
      calls[kind]++
      inFlight++
      max = Math.max(max, inFlight)
      await tick()
      await tick()
      fs.rmSync(p)
      inFlight--
    }
  return {
    mode,
    trash: remove('trash'),
    unlink: remove('unlink'),
    lstat: async (p) => {
      const st = fs.lstatSync(p)
      return { size: st.size, isFile: st.isFile(), isLink: st.isSymbolicLink() }
    },
    realpath: fs.realpathSync.native,
    calls,
    maxInFlight: () => max,
    ...over
  }
}

describe('runClean: progress, cancel, concurrency and mode', () => {
  it('reports the total and the bytes up front and finishes at done == total', async () => {
    fill(env.tempDir, 40)
    const s = await scanOf()
    const t = selectionTotals(s, ['user-temp-old'])
    const events: Array<[number, number, string]> = []
    let started: [number, number] | null = null
    const d = probe('delete', { onStart: (n, b) => (started = [n, b]), onProgress: (n, b, l) => events.push([n, b, l]) })
    const r = await runClean(s, ['user-temp-old'], d)
    expect(started).toEqual([t.count, t.bytes])
    expect(events).toHaveLength(40)
    const last = events[events.length - 1]
    expect(last?.[0]).toBe(40)
    expect(last?.[1]).toBe(t.bytes)
    expect(r).toMatchObject({ removedCount: 40, removedBytes: t.bytes, cancelled: false, leftCount: 0, mode: 'delete' })
    expect(count(env.tempDir)).toBe(0)
  })

  it('a cancel in the middle leaves a consistent result: removed + skipped + left == total, and the disk agrees', async () => {
    fill(env.tempDir, FILES)
    const s = await scanOf()
    const ac = new AbortController()
    let n = 0
    const d = probe('delete', {
      concurrency: 8,
      signal: ac.signal,
      onProgress: () => {
        if (++n === 60) ac.abort()
      }
    })
    const r = await runClean(s, ['user-temp-old'], d)
    expect(r.cancelled).toBe(true)
    expect(r.removedCount).toBeGreaterThanOrEqual(60)
    expect(r.removedCount).toBeLessThan(FILES)
    expect(r.leftCount).toBeGreaterThan(0)
    expect(r.removedCount + r.skippedCount + r.leftCount).toBe(FILES)
    // what is on disk is exactly what the result says is left: nothing half-removed, nothing lost
    expect(count(env.tempDir)).toBe(FILES - r.removedCount)
    // a second run over the same (stale) list finds the removed ones gone and removes the rest
    const again = await runClean(s, ['user-temp-old'], probe('delete'))
    expect(again.removedCount).toBe(r.leftCount)
    expect(again.skippedCount).toBe(r.removedCount)
    expect(count(env.tempDir)).toBe(0)
  })

  it('an already cancelled run touches nothing and says so', async () => {
    fill(env.tempDir, 25)
    const s = await scanOf()
    const ac = new AbortController()
    ac.abort()
    const d = probe('delete', { signal: ac.signal })
    const r = await runClean(s, ['user-temp-old'], d)
    expect(r).toMatchObject({ removedCount: 0, cancelled: true, leftCount: 25 })
    expect(d.calls).toEqual({ trash: 0, unlink: 0 })
    expect(count(env.tempDir)).toBe(25)
    fs.rmSync(env.tempDir, { recursive: true })
  })

  it('never has more than the bound in flight, and delete-for-good really uses the higher bound', async () => {
    fill(env.tempDir, 120)
    const s = await scanOf()
    const del = probe('delete')
    await runClean(s, ['user-temp-old'], del)
    expect(del.maxInFlight()).toBeLessThanOrEqual(DELETE_CONCURRENCY)
    expect(del.maxInFlight()).toBeGreaterThan(RECYCLE_CONCURRENCY)

    fill(env.tempDir, 60)
    const s2 = await scanOf()
    const rec = probe('recycle')
    await runClean(s2, ['user-temp-old'], rec)
    expect(rec.maxInFlight()).toBeLessThanOrEqual(RECYCLE_CONCURRENCY)
    expect(rec.maxInFlight()).toBeGreaterThan(1)

    fill(env.tempDir, 60)
    const s3 = await scanOf()
    const custom = probe('delete', { concurrency: 3 })
    await runClean(s3, ['user-temp-old'], custom)
    expect(custom.maxInFlight()).toBeLessThanOrEqual(3)
  })

  it('delete mode never touches the Recycle Bin; recycle mode never deletes for good', async () => {
    fill(env.tempDir, 12)
    fill(path.join(env.localAppData, 'CrashDumps'), 4, 'd')
    const s = await scanOf()
    const del = probe('delete')
    const r = await runClean(s, ['user-temp-old', 'crash-dumps'], del)
    expect(del.calls).toEqual({ trash: 0, unlink: 16 })
    expect(r).toMatchObject({ removedCount: 16, trashedCount: 0, permanentCount: 16, fallbackCount: 0, mode: 'delete' })

    fill(env.tempDir, 12)
    fill(path.join(env.localAppData, 'CrashDumps'), 4, 'd')
    const s2 = await scanOf()
    const rec = probe('recycle')
    const r2 = await runClean(s2, ['user-temp-old', 'crash-dumps'], rec)
    expect(rec.calls).toEqual({ trash: 16, unlink: 0 })
    expect(r2).toMatchObject({ removedCount: 16, trashedCount: 16, permanentCount: 0, mode: 'recycle' })
  })

  it('keeps the approved fallback: in recycle mode a small file the Recycle Bin refuses is deleted for good', async () => {
    fill(env.tempDir, 5)
    const s = await scanOf()
    const d = probe('recycle', {
      trash: async () => {
        throw new Error('no recycle bin on this drive')
      }
    })
    const r = await runClean(s, ['user-temp-old'], d)
    expect(r).toMatchObject({ removedCount: 5, trashedCount: 0, permanentCount: 5, fallbackCount: 5 })
  })

  it('recommends deleting for good for temp files, caches, crash dumps and shaders, and the Recycle Bin for error reports', async () => {
    const s = await scanOf()
    const mode = (id: string): string | undefined => s.categories.find((c) => c.id === id)?.recommendedMode
    for (const id of ['user-temp-old', 'user-temp-recent', 'inet-cache', 'thumbnails', 'crash-dumps', 'shader-d3d', 'shader-nvidia', 'shader-amd', 'browser-chrome', 'browser-edge', 'browser-firefox']) {
      expect(mode(id), id).toBe('delete')
    }
    expect(mode('wer-user')).toBe('recycle')
  })
})

describe('estimateRemaining', () => {
  it('says nothing until there are enough samples, then extrapolates from the rate so far', () => {
    expect(estimateRemaining(10, 1000, 1500)).toBeNull() // too few files
    expect(estimateRemaining(500, 1000, 800)).toBeNull() // too little time
    expect(estimateRemaining(1000, 5000, 10_000)).toBe(40_000) // 100 files/s, 4000 left
    expect(estimateRemaining(1000, 1000, 10_000)).toBe(0)
    expect(estimateRemaining(0, 100, 5000)).toBeNull()
  })
})

describe('ToolsService clean state, second start and cancel', () => {
  let fx: string
  beforeAll(() => {
    fx = path.join(base, 'svc-fixture')
    fill(path.join(fx, 'Local', 'Temp'), 3000)
  })

  function service(): { svc: ToolsService; events: ToolsProgress[] } {
    const events: ToolsProgress[] = []
    const svc = new ToolsService({
      safeMode: true,
      dataDir: path.join(base, 'svc-data'),
      fixtureDir: fx,
      env: {},
      tempDir: os.tmpdir(),
      ownFolders: [],
      ownPids: () => [],
      ownExePath: process.execPath,
      gameExes: () => [],
      gamePids: () => [],
      send: (p) => events.push(p),
      trashItem: async () => undefined,
      showInFolder: () => undefined,
      pickFolder: async () => null,
      spawn: (() => {
        throw new Error('spawn must not be called')
      }) as never,
      readShortcut: () => null,
      detect: { readUninstallEntries: async () => [] },
      memory: {
        readProcesses: () => [],
        readMemoryInfo: () => ({ totalBytes: 1, availableBytes: 1, committedBytes: 1, commitLimitBytes: 1, cacheBytes: 0 }),
        emptyWorkingSet: () => {
          throw new Error('no trim')
        }
      } as ToolsServiceDeps['memory'],
      log: () => undefined
    })
    return { svc, events }
  }

  it('is idle before a run', () => {
    const { svc } = service()
    expect(svc.cleanState()).toMatchObject({ running: false, cancelling: false, total: 0, mode: null, result: null })
  })

  it('shows the running state, refuses a second start cleanly, and reports the cancelled result afterwards', async () => {
    const { svc, events } = service()
    const scan = await svc.cleanScan()
    const cat = scan.categories.find((c) => c.id === 'user-temp-old')
    expect(cat?.fileCount).toBe(3000)
    const first = svc.cleanRun(scan.scanId, ['user-temp-old'], cat?.fileCount ?? 0, cat?.bytes ?? 0, 'delete')

    // while it runs
    const st = svc.cleanState()
    expect(st).toMatchObject({ running: true, cancelling: false, total: 3000, totalBytes: cat?.bytes, mode: 'delete', result: null })
    expect(st.startedAt).toBeGreaterThan(0)
    await expect(svc.cleanRun(scan.scanId, ['user-temp-old'], 3000, cat?.bytes ?? 0, 'delete')).rejects.toThrow(CLEAN_ALREADY_RUNNING)
    await expect(svc.cleanScan()).rejects.toThrow(CLEAN_ALREADY_RUNNING)
    expect(events.some((e) => e.job === 'clean-run' && e.total === 3000 && e.totalBytes === cat?.bytes && typeof e.startedAt === 'number')).toBe(true)

    svc.cleanCancel()
    expect(svc.cleanState().cancelling).toBe(true)
    const r = await first
    expect(r.cancelled).toBe(true)
    expect(r.leftCount).toBeGreaterThan(0)
    expect(r.removedCount + r.skippedCount + r.leftCount).toBe(3000)
    expect(count(path.join(fx, 'Local', 'Temp'))).toBe(3000 - r.removedCount)

    expect(svc.cleanState()).toMatchObject({ running: false, cancelling: false, result: r })
    expect(events[events.length - 1]).toMatchObject({ job: 'clean-run', label: '' }) // the "finished" event the page waits for
    // after the run the old list is stale: a new start says that, not "already running"
    await expect(svc.cleanRun(scan.scanId, ['user-temp-old'], 3000, 1, 'delete')).rejects.toThrow(/out of date/)
  })

  it('a run that finishes keeps its result for a page that was away', async () => {
    const { svc } = service()
    const scan = await svc.cleanScan()
    const cat = scan.categories.find((c) => c.id === 'user-temp-old')
    const r = await svc.cleanRun(scan.scanId, ['user-temp-old'], cat?.fileCount ?? 0, cat?.bytes ?? 0, 'recycle')
    expect(r).toMatchObject({ cancelled: false, leftCount: 0, mode: 'recycle', directInSafeMode: true })
    expect(svc.cleanState().result).toEqual(r)
    expect(count(path.join(fx, 'Local', 'Temp'))).toBe(0)
  })
})
