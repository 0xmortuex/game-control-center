import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ToolsService, type ToolsServiceDeps } from '../src/main/tools/service'
import { parseUninstallJson } from '../src/main/tools/uninstall'
import { validateIpcArgs, IpcValidationError } from '../src/main/ipc-validation'
import { ToolsStore } from '../src/main/tools/store'
import type { ToolsProgress } from '../src/shared/tools'

let base: string
let fx: string
let dataDir: string

beforeAll(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-svc-')))
  fx = path.join(base, 'fixture')
  dataDir = path.join(base, 'data')
  fs.mkdirSync(dataDir)
  const old = new Date(Date.now() - 30 * 86400000)
  for (const [rel, body] of [
    ['Local\\Temp\\a.tmp', 'aaaa'],
    ['Local\\Temp\\b.tmp', 'bb'],
    ['Local\\CrashDumps\\c.dmp', 'cccccc'],
    ['Space\\Games\\g.pak', 'x'.repeat(2 * 1024 * 1024)],
    ['Space\\Docs\\note.txt', 'hello']
  ] as const) {
    const f = path.join(fx, ...rel.split('\\'))
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, body)
    fs.utimesSync(f, old, old)
  }
})
afterAll(() => fs.rmSync(base, { recursive: true, force: true }))

function service(over: Partial<ToolsServiceDeps> = {}): { svc: ToolsService; progress: ToolsProgress[]; trashed: string[] } {
  const progress: ToolsProgress[] = []
  const trashed: string[] = []
  const svc = new ToolsService({
    safeMode: true,
    dataDir,
    fixtureDir: fx,
    env: {},
    tempDir: os.tmpdir(),
    ownFolders: [dataDir],
    ownPids: () => [process.pid],
    ownExePath: process.execPath,
    gameExes: () => [],
    gamePids: () => [],
    send: (p) => progress.push(p),
    trashItem: async (p) => {
      trashed.push(p)
    },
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
        throw new Error('must not trim in safe mode')
      }
    },
    log: () => undefined,
    ...over
  })
  return { svc, progress, trashed }
}

describe('ToolsService in a safe-mode fixture run', () => {
  it('scans the fixture and no real location', async () => {
    const { svc } = service()
    const r = await svc.cleanScan()
    expect(r.categories.find((c) => c.id === 'user-temp-old')).toMatchObject({ fileCount: 2, bytes: 6 })
    expect(r.categories.find((c) => c.id === 'crash-dumps')).toMatchObject({ fileCount: 1, bytes: 6 })
  })

  it('refuses a clean-up whose count or size differs from what the dialog showed', async () => {
    const { svc } = service()
    const scan = await svc.cleanScan()
    await expect(svc.cleanRun(scan.scanId, ['user-temp-old'], 3, 6, 'delete')).rejects.toThrow(/changed since you confirmed/)
    await expect(svc.cleanRun(scan.scanId, ['user-temp-old'], 2, 7, 'delete')).rejects.toThrow(/changed since you confirmed/)
    expect(fs.existsSync(path.join(fx, 'Local', 'Temp', 'a.tmp'))).toBe(true)
  })

  it('refuses a stale scan id', async () => {
    const { svc } = service()
    await svc.cleanScan()
    await expect(svc.cleanRun('scan-999', ['user-temp-old'], 2, 6, 'delete')).rejects.toThrow(/out of date/)
  })

  it('deletes in the fixture after a matching confirmation and writes the log', async () => {
    const { svc } = service()
    const scan = await svc.cleanScan()
    const r = await svc.cleanRun(scan.scanId, ['user-temp-old'], 2, 6, 'delete')
    expect(r).toMatchObject({ removedCount: 2, removedBytes: 6, directInSafeMode: true, mode: 'delete', cancelled: false, leftCount: 0 })
    expect(fs.existsSync(path.join(fx, 'Local', 'Temp', 'a.tmp'))).toBe(false)
    expect(fs.existsSync(path.join(fx, 'Local', 'CrashDumps', 'c.dmp'))).toBe(true)
    const log = svc.cleanLog()
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({ categories: ['user-temp-old'], removedCount: 2, removedBytes: 6 })
    expect(new ToolsStore(dataDir).read().version).toBe(1)
    // the scan is consumed: the same id cannot be run twice
    await expect(svc.cleanRun(scan.scanId, ['user-temp-old'], 0, 0, 'delete')).rejects.toThrow(/out of date/)
  })

  it('refuses to empty the Recycle Bin, launch, or trim in safe mode', async () => {
    const { svc } = service()
    await expect(svc.emptyRecycleBin()).rejects.toThrow(/Safe mode/)
    await expect(svc.launch('wiztree')).rejects.toThrow(/Safe mode/)
    expect(() => svc.trim([{ pid: 1234, name: 'x.exe' }])).toThrow(/Safe mode/)
  })

  it('space viewer: scans only the fixture, then removes a file after a call', async () => {
    const { svc } = service()
    await expect(svc.spaceScan('C:\\Windows')).rejects.toThrow(/only the fixture folder/)
    const drives = await svc.spaceDrives()
    expect(drives.map((d) => d.path)).toEqual([path.join(fx, 'Space')])
    const sum = await svc.spaceScan(path.join(fx, 'Space'))
    expect(sum.root.size).toBe(2 * 1024 * 1024 + 5)
    const top = svc.spaceView(sum.rootId)
    const games = top.children.find((c) => c.name === 'Games')
    expect(games).toBeDefined()
    const pak = svc.spaceView(games?.id ?? -1).children.find((c) => c.name === 'g.pak')
    expect(pak).toBeDefined()
    const after = await svc.spaceTrash(pak?.id ?? -1)
    expect(after.node.name).toBe('Games')
    expect(after.children).toHaveLength(0)
    expect(svc.spaceView(sum.rootId).node.size).toBe(5)
    expect(fs.existsSync(path.join(fx, 'Space', 'Games', 'g.pak'))).toBe(false)
  })

  it('refuses space actions before any scan', () => {
    const { svc } = service()
    expect(() => svc.spaceView(0)).toThrow(/Nothing is scanned/)
  })
})

describe('real (non-safe) mode never uses the fixture and sends files to the Recycle Bin hook', () => {
  it('the space viewer move goes through trashItem', async () => {
    const dir = path.join(base, 'real-space')
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'sub', 'big.bin'), Buffer.alloc(2 * 1024 * 1024))
    const { svc, trashed } = service({ safeMode: false, fixtureDir: null })
    const sum = await svc.spaceScan(dir)
    const sub = svc.spaceView(sum.rootId).children[0]
    const big = svc.spaceView(sub?.id ?? -1).children[0]
    expect(big?.name).toBe('big.bin')
    await svc.spaceTrash(big?.id ?? -1)
    expect(trashed).toEqual([path.join(dir, 'sub', 'big.bin')])
  })
})

describe('tools IPC validation', () => {
  it('accepts well-formed calls', () => {
    expect(validateIpcArgs('tools:launch', ['wiztree'])).toEqual(['wiztree'])
    expect(validateIpcArgs('tools:cleanRun', ['scan-3', ['user-temp-old'], 2, 6, 'delete'])).toEqual(['scan-3', ['user-temp-old'], 2, 6, 'delete'])
    expect(validateIpcArgs('tools:trim', [[{ pid: 4242, name: 'chrome.exe' }]])).toBeTruthy()
  })
  it('rejects unknown tools, categories, system PIDs, extra fields and duplicates', () => {
    expect(() => validateIpcArgs('tools:launch', ['cmd.exe'])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('tools:cleanRun', ['scan-3', ['C:\\Windows'], 1, 1, 'delete'])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('tools:cleanRun', ['scan-3', ['user-temp-old', 'user-temp-old'], 1, 1, 'delete'])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('tools:cleanRun', ['../x', ['user-temp-old'], 1, 1, 'delete'])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('tools:cleanRun', ['scan-3', ['user-temp-old'], 1, 1, 'shred'])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('tools:cleanRun', ['scan-3', ['user-temp-old'], 1, 1])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('tools:trim', [[{ pid: 4, name: 'System' }]])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('tools:trim', [[{ pid: 4242, name: 'a.exe', extra: 1 }]])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('tools:spaceTrash', [0])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('tools:memory', [1])).toThrow(IpcValidationError)
  })
})

describe('uninstall registry output', () => {
  it('parses one object, many objects and nothing', () => {
    expect(parseUninstallJson('')).toEqual([])
    expect(parseUninstallJson('{"DisplayName":"WizTree 4.26","InstallLocation":"C:\\\\Program Files\\\\WizTree","DisplayIcon":null}')).toEqual([
      { displayName: 'WizTree 4.26', installLocation: 'C:\\Program Files\\WizTree', displayIcon: null }
    ])
    expect(parseUninstallJson('[{"DisplayName":"Wise Disk Cleaner 11","InstallLocation":"","DisplayIcon":"x.exe,0"}]')[0]).toMatchObject({ installLocation: null })
  })
  it('raises on output that is not what the script prints', () => {
    expect(() => parseUninstallJson('not json')).toThrow()
    expect(() => parseUninstallJson('{"Name":"x"}')).toThrow()
  })
})
