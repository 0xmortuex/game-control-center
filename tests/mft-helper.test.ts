import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { HelperHandlers } from '../src/helper/handlers'
import { MAX_LINE_BYTES, appMessageSchema, encodeMessage, helperCommandSchema, helperMessageSchema, type HelperCommand, type HelperEvent } from '../src/main/helper/protocol'
import { chunkByBytes, MAX_PIECE_ITEMS } from '../src/main/tools/mft/chunks'
import { readDiskIndex, type DiskIndexHelper } from '../src/main/tools/mft/client'
import { ToolsService, type ToolsServiceDeps } from '../src/main/tools/service'
import { SpaceTree } from '../src/main/tools/space'
import { ScanCancelledError } from '../src/main/tools/walk'
import { buildVolume, type RecordSpec, type Volume } from './mft-fixture'

const MIB = 1024 * 1024

function disk(): Volume {
  const records: Record<number, RecordSpec> = {
    30: { names: [{ parent: 5, name: 'Users' }], dir: true },
    31: { names: [{ parent: 30, name: 'Ada' }], dir: true },
    32: { names: [{ parent: 31, name: 'clip.mp4' }], size: 30 * MIB },
    33: { names: [{ parent: 31, name: 'notes.txt' }], size: 120 },
    34: { names: [{ parent: 5, name: 'Ünïcode — folder' }], dir: true },
    35: { names: [{ parent: 34, name: 'データ.dat' }], size: 5 * MIB }
  }
  for (let i = 0; i < 600; i++) records[40 + i] = { names: [{ parent: 34, name: `file-${i}-${'x'.repeat(60)}.bin` }], size: 10 + i }
  return buildVolume(records, { sectorsPerCluster: 1 })
}

function handlersFor(volume: Volume, events: HelperEvent[]): HelperHandlers {
  return new HelperHandlers({
    zapretDir: 'C:\\z',
    winwsSha256: '',
    elevated: true,
    emit: (e) => events.push(e),
    openVolume: async () => ({
      read: (async (buf: Buffer, offset: number, length: number, position: number) => {
        const got = await volume.source.readAt(position, length)
        got.copy(buf, offset)
        return { bytesRead: got.length, buffer: buf }
      }) as never,
      close: async () => undefined
    })
  })
}

describe('chunking', () => {
  it('cuts by encoded size and by count, so no message passes the line limit', () => {
    const items = Array.from({ length: 2000 }, (_, i) => ({ name: 'n'.repeat(100) + i, size: i, pad: 'é'.repeat(30) }))
    const pieces = [...chunkByBytes(items)]
    expect(pieces.flat()).toEqual(items)
    for (const p of pieces) {
      expect(p.length).toBeLessThanOrEqual(MAX_PIECE_ITEMS)
      expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThan(MAX_LINE_BYTES)
    }
    expect(pieces.length).toBeGreaterThan(5)
  })
  it('refuses a single entry bigger than a message, and gives nothing for nothing', () => {
    expect(() => [...chunkByBytes([{ name: 'x'.repeat(50_000) }])]).toThrow(/more than one message/)
    expect([...chunkByBytes([])]).toEqual([])
  })
})

describe('the helper protocol for the disk index', () => {
  it('takes a drive letter and a job number, nothing else', () => {
    expect(helperCommandSchema.safeParse({ type: 'space.mft', job: 1, drive: 'C' }).success).toBe(true)
    expect(helperCommandSchema.safeParse({ type: 'space.mft', job: 1, drive: 'c' }).success).toBe(true)
    for (const bad of [
      { type: 'space.mft', job: 1, drive: 'C:' },
      { type: 'space.mft', job: 1, drive: '..\\' },
      { type: 'space.mft', job: 1, drive: '1' },
      { type: 'space.mft', job: 0, drive: 'C' },
      { type: 'space.mft', job: 1, drive: 'C', path: 'C:\\Windows' },
      { type: 'space.mft', drive: 'C' }
    ]) expect(helperCommandSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    expect(helperCommandSchema.safeParse({ type: 'space.cancel', job: 3 }).success).toBe(true)
  })

  it('checks the events it receives', () => {
    const dir = { ref: 5, parent: 5, name: '', size: 1, files: 1, smallFiles: 1, smallBytes: 1, links: 0, types: [0, 0, 0, 0, 0, 0, 0, 0, 1], link: false }
    const ok = (event: unknown): boolean => helperMessageSchema.safeParse({ kind: 'event', event }).success
    expect(ok({ type: 'space.dirs', job: 1, dirs: [dir] })).toBe(true)
    expect(ok({ type: 'space.files', job: 1, files: [{ dir: 5, name: 'a', size: 2, ty: 3 }] })).toBe(true)
    expect(ok({ type: 'space.progress', job: 1, records: 10, total: 20, files: 5 })).toBe(true)
    expect(ok({ type: 'space.dirs', job: 1, dirs: [{ ...dir, extra: 1 }] })).toBe(false)
    expect(ok({ type: 'space.dirs', job: 1, dirs: [{ ...dir, types: [1, 2] }] })).toBe(false)
    expect(ok({ type: 'space.dirs', job: 1, dirs: [{ ...dir, size: -1 }] })).toBe(false)
    expect(ok({ type: 'space.files', job: 1, files: [{ dir: 5, name: 'a', size: 2, ty: 99 }] })).toBe(false)
    expect(ok({ type: 'space.dirs', job: 1, dirs: Array.from({ length: 401 }, () => dir) })).toBe(false)
    expect(appMessageSchema.safeParse({ kind: 'request', id: 1, command: { type: 'space.mft', job: 1, drive: 'C' } }).success).toBe(true)
  })
})

describe('the helper reads a volume and streams its totals', () => {
  it('sends events that each fit one line, and answers with the counts', async () => {
    const events: HelperEvent[] = []
    const h = handlersFor(disk(), events)
    const result = await h.handle({ type: 'space.mft', job: 7, drive: 'c' })
    expect(result).toMatchObject({ files: 603 + 0, dirs: 4 })
    const dirs = events.filter((e) => e.type === 'space.dirs')
    expect(dirs.length).toBeGreaterThan(0)
    for (const e of events) {
      const line = encodeMessage({ kind: 'event', event: e })
      expect(Buffer.byteLength(line)).toBeLessThan(MAX_LINE_BYTES)
      expect(helperMessageSchema.safeParse(JSON.parse(line)).success).toBe(true)
      expect('job' in e && e.job).toBe(7)
    }
  })

  it('refuses a second scan while one runs, and reports a drive that is not there or not NTFS', async () => {
    const events: HelperEvent[] = []
    const v = disk()
    const h = handlersFor(v, events)
    const first = h.handle({ type: 'space.mft', job: 1, drive: 'C' })
    await expect(h.handle({ type: 'space.mft', job: 2, drive: 'C' })).rejects.toThrow(/already running/)
    await first
    const gone = new HelperHandlers({ zapretDir: '', winwsSha256: '', elevated: true, emit: () => undefined, openVolume: async () => { throw Object.assign(new Error('no such drive'), { code: 'ENOENT' }) } })
    await expect(gone.handle({ type: 'space.mft', job: 1, drive: 'Q' })).rejects.toThrow('Drive Q: was not found.')
    const fat = Buffer.alloc(8192)
    fat.write('MSDOS5.0', 3, 'ascii')
    const notNtfs = new HelperHandlers({ zapretDir: '', winwsSha256: '', elevated: true, emit: () => undefined, openVolume: async () => ({ read: (async (b: Buffer, o: number, l: number, p: number) => { const n = fat.copy(b, o, p, p + l); return { bytesRead: n, buffer: b } }) as never, close: async () => undefined }) })
    await expect(notNtfs.handle({ type: 'space.mft', job: 1, drive: 'D' })).rejects.toThrow(/not an NTFS volume/)
  })

  it('stops on cancel, and says nothing was cancelled for another job', async () => {
    const events: HelperEvent[] = []
    const v = disk()
    const h = handlersFor(v, events)
    const running = h.handle({ type: 'space.mft', job: 5, drive: 'C' })
    expect(await h.handle({ type: 'space.cancel', job: 99 })).toEqual({ cancelled: false })
    expect(await h.handle({ type: 'space.cancel', job: 5 })).toEqual({ cancelled: true })
    await expect(running).rejects.toThrow(/cancelled/)
    // and it can scan again afterwards
    await expect(h.handle({ type: 'space.mft', job: 6, drive: 'C' })).resolves.toMatchObject({ dirs: 4 })
  })
})

/** A helper connection whose scanning is done by real handlers over an in-memory volume. */
function connection(h: HelperHandlers, calls: HelperCommand[] = []): DiskIndexHelper & EventEmitter {
  const bus = new EventEmitter()
  const handlers = h as unknown as { ctx: { emit: (e: HelperEvent) => void } }
  handlers.ctx.emit = (e) => bus.emit('event', e)
  return Object.assign(bus, {
    ensure: async () => ({
      request: async (command: HelperCommand) => {
        calls.push(command)
        return h.handle(command)
      }
    })
  }) as unknown as DiskIndexHelper & EventEmitter
}

describe('the app reads the disk index through the helper', () => {
  it('collects the events into the same data a direct scan gives, and builds the tree', async () => {
    const v = disk()
    const h = handlersFor(v, [])
    const progress: number[] = []
    const read = await readDiskIndex(connection(h), 'C', { onProgress: (p) => progress.push(p.records) })
    const tree = SpaceTree.fromMft('C:\\', read.data, 5)
    expect(tree.summary()).toMatchObject({ scannedFiles: 603, scannedDirs: 4, method: 'disk-index' })
    expect(tree.summary().root.size).toBe(30 * MIB + 120 + 5 * MIB + Array.from({ length: 600 }, (_, i) => 10 + i).reduce((a, b) => a + b, 0))
    expect(tree.view(tree.rootId).children.map((c) => c.name).sort()).toEqual(['Users', 'Ünïcode — folder'])
  })

  it('tells the helper to stop when the scan is aborted while it runs', async () => {
    const calls: HelperCommand[] = []
    const h = handlersFor(disk(), [])
    const ac = new AbortController()
    const inner = connection(h, calls)
    // The scan request stays open until the helper has been told to cancel it.
    const conn = Object.assign(new EventEmitter(), {
      ensure: async () => ({
        request: async (command: HelperCommand) => {
          if (command.type === 'space.mft') {
            const running = (await inner.ensure()).request(command)
            ac.abort()
            return running
          }
          return (await inner.ensure()).request(command)
        }
      })
    }) as unknown as DiskIndexHelper
    const forward = (e: HelperEvent): void => void (conn as unknown as EventEmitter).emit('event', e)
    inner.on('event', forward)
    await expect(readDiskIndex(conn, 'C', { signal: ac.signal })).rejects.toBeInstanceOf(ScanCancelledError)
    expect(calls.some((c) => c.type === 'space.cancel')).toBe(true)
  })

  it('does not start a scan that was cancelled while the helper was starting, or before', async () => {
    const ac = new AbortController()
    const request = vi.fn()
    const slowStart = { on: () => undefined, off: () => undefined, ensure: async () => { ac.abort(); return { request } } } as unknown as DiskIndexHelper
    await expect(readDiskIndex(slowStart, 'C', { signal: ac.signal })).rejects.toBeInstanceOf(ScanCancelledError)
    expect(request).not.toHaveBeenCalled()
    await expect(readDiskIndex(slowStart, 'C', { signal: ac.signal })).rejects.toBeInstanceOf(ScanCancelledError)
  })

  it('passes on what the helper says when it cannot (not set up, not NTFS), and stops listening', async () => {
    const bus = new EventEmitter()
    const helper = Object.assign(bus, { ensure: async () => { throw new Error('The admin helper is not set up yet.') } }) as unknown as DiskIndexHelper
    await expect(readDiskIndex(helper, 'C')).rejects.toThrow('not set up')
    const failing = Object.assign(new EventEmitter(), { ensure: async () => ({ request: async () => { throw new Error('helper: Drive C: is not an NTFS volume') } }) }) as unknown as DiskIndexHelper & EventEmitter
    await expect(readDiskIndex(failing, 'C')).rejects.toThrow('not an NTFS volume')
    expect(failing.listenerCount('event')).toBe(0)
  })

  it('notices an index that arrived incomplete', async () => {
    const bus = new EventEmitter()
    const helper = Object.assign(bus, { ensure: async () => ({ request: async () => ({ records: 10, files: 1, dirs: 3, elapsedMs: 1 }) }) }) as unknown as DiskIndexHelper
    await expect(readDiskIndex(helper, 'C')).rejects.toThrow(/incomplete \(0 of 3 folders\)/)
  })
})

describe('the space viewer uses the index when it can and walks when it cannot', () => {
  const baseDeps = (over: Partial<ToolsServiceDeps>): ToolsServiceDeps =>
    ({
      safeMode: false,
      dataDir: 'C:\\data',
      fixtureDir: null,
      env: {},
      tempDir: 'C:\\t',
      ownFolders: [],
      ownPids: () => [],
      ownExePath: 'C:\\app.exe',
      gameExes: () => [],
      gamePids: () => [],
      send: () => undefined,
      trashItem: async () => undefined,
      showInFolder: () => undefined,
      pickFolder: async () => null,
      spawn: (() => undefined) as never,
      readShortcut: () => null,
      detect: { readUninstallEntries: async () => [] },
      memory: { readProcesses: async () => [], readMemoryInfo: async () => ({ freeBytes: 0, totalBytes: 0 }), emptyWorkingSet: async () => undefined } as never,
      log: () => undefined,
      ...over
    }) as ToolsServiceDeps

  it('builds the tree from the index, reporting progress and the method', async () => {
    const v = disk()
    const h = handlersFor(v, [])
    const sent: string[] = []
    const svc = new ToolsService(baseDeps({ diskIndex: (drive, opts) => readDiskIndex(connection(h), drive, opts), send: (p) => sent.push(p.label) }))
    const spy = vi.spyOn(SpaceTree, 'scan')
    const summary = await svc.spaceScan('C:\\')
    expect(summary).toMatchObject({ method: 'disk-index', diskIndexNote: null, scannedFiles: 603 })
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('walks the folders instead, and says why, when the index is not available', async () => {
    const logs: string[] = []
    const svc = new ToolsService(baseDeps({ diskIndex: async () => { throw new Error('The admin helper is not set up yet.') }, log: (l) => logs.push(l) }))
    const walked = vi.spyOn(SpaceTree, 'scan').mockImplementation(async (root) => new SpaceTree(root as string))
    await expect(svc.spaceScan('C:\\')).rejects.toThrow() // the empty fake tree has no root record: the point is that a walk was attempted
    expect(walked).toHaveBeenCalledTimes(1)
    expect(logs.some((l) => /not used.*not set up.*walking/.test(l))).toBe(true)
    walked.mockRestore()
  })

  it('never uses the index in safe mode, and propagates a cancel instead of falling back', async () => {
    const asked = vi.fn()
    const safe = new ToolsService(baseDeps({ safeMode: true, diskIndex: asked }))
    const walked = vi.spyOn(SpaceTree, 'scan').mockImplementation(async (root) => new SpaceTree(root as string))
    await safe.spaceScan('C:\\').catch(() => undefined)
    expect(asked).not.toHaveBeenCalled()
    walked.mockClear()
    const svc = new ToolsService(baseDeps({ diskIndex: async () => { throw new ScanCancelledError() } }))
    await expect(svc.spaceScan('C:\\')).rejects.toBeInstanceOf(ScanCancelledError)
    expect(walked).not.toHaveBeenCalled()
    walked.mockRestore()
  })
})
