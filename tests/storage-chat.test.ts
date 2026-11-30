import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CoachService } from '../src/main/coach/service'
import { buildStorageFacts, rootKeyFor, toHistoryRecord, type FactsEnv } from '../src/main/storage/facts'
import { checkNumbers, collectEvidence, extractNumbers } from '../src/main/storage/grounding'
import { StorageHistory } from '../src/main/storage/history'
import { parseModelTurn, resolveFolder, runQuery, type QueryContext } from '../src/main/storage/queries'
import { deleteRefusal, StorageChatError, StorageChatService, stripUnsafeAdvice, type CoachLike } from '../src/main/storage/service'
import { SpaceTree } from '../src/main/tools/space'
import type { DirEntry, StatInfo, WalkIo } from '../src/main/tools/walk'
import type { CleanScanResult } from '../src/shared/tools'
import { MAX_CALLS_PER_QUESTION, MAX_HISTORY, MAX_RESULT_CHARS, historyRecordSchema, storageHistorySchema, type HistoryRecord, type StorageFacts } from '../src/shared/storage-chat'

const MB = 1024 * 1024
const GB = 1024 * MB

/** An in-memory disk: file path -> size. Folders are made from the paths; `denied` folders raise EPERM. */
function fakeDisk(files: Record<string, number>, denied: readonly string[] = []): WalkIo {
  const dirs = new Map<string, Map<string, DirEntry>>()
  const sizes = new Map<string, number>()
  const ensure = (d: string): Map<string, DirEntry> => {
    let m = dirs.get(d)
    if (!m) dirs.set(d, (m = new Map()))
    return m
  }
  ensure('C:\\')
  for (const [p, size] of Object.entries(files)) {
    sizes.set(p, size)
    const parts = p.split('\\')
    let cur = parts[0] + '\\'
    for (let i = 1; i < parts.length; i++) {
      const name = parts[i] as string
      const isFile = i === parts.length - 1
      ensure(cur).set(name, { name, isDirectory: !isFile, isFile, isLink: false })
      cur = isFile ? cur : cur === parts[0] + '\\' ? cur + name : `${cur}\\${name}`
      if (!isFile) ensure(cur)
    }
  }
  for (const d of denied) ensure(d.replace(/\\$/, '') || d)
  return {
    readdir: async (d): Promise<DirEntry[]> => {
      if (denied.includes(d)) throw Object.assign(new Error('Access is denied'), { code: 'EPERM' })
      const m = dirs.get(d)
      if (!m) throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      return [...m.values()]
    },
    lstat: async (p): Promise<StatInfo> => ({ size: sizes.get(p) ?? 0, mtimeMs: 0, isFile: true, isDirectory: false, isLink: false })
  }
}

const ENV: FactsEnv = {
  userProfile: 'C:\\Users\\Tester',
  systemRoot: 'C:\\Windows',
  programFiles: 'C:\\Program Files',
  programFilesX86: 'C:\\Program Files (x86)',
  programData: 'C:\\ProgramData',
  localAppData: 'C:\\Users\\Tester\\AppData\\Local',
  appData: 'C:\\Users\\Tester\\AppData\\Roaming'
}

const FILES: Record<string, number> = {
  'C:\\Windows\\System32\\big.dll': 2 * GB,
  'C:\\Windows\\WinSxS\\comp.dll': 3 * GB,
  'C:\\Windows\\Temp\\junk.tmp': 100 * MB,
  'C:\\Program Files\\App\\app.exe': 1 * GB,
  'C:\\Program Files (x86)\\Old\\old.exe': 500 * MB,
  'C:\\ProgramData\\Vendor\\data.dat': 200 * MB,
  'C:\\Users\\Tester\\Documents\\thesis.pdf': 50 * MB,
  'C:\\Users\\Tester\\Downloads\\setup.iso': 4 * GB,
  'C:\\Users\\Tester\\Downloads\\stuff.zip': 600 * MB,
  'C:\\Users\\Tester\\Videos\\clip.mp4': 2 * GB,
  'C:\\Users\\Tester\\AppData\\Local\\Temp\\a.tmp': 300 * MB,
  'C:\\Users\\Tester\\AppData\\Local\\D3DSCache\\c.bin': 700 * MB,
  'C:\\Users\\Tester\\AppData\\Local\\Discord\\app.asar': 400 * MB,
  'C:\\Users\\Tester\\AppData\\Roaming\\Foo\\f.dat': 80 * MB,
  'C:\\Games\\Alpha\\alpha.pak': 60 * GB,
  'C:\\Games\\Alpha\\sub\\more.pak': 5 * GB,
  'C:\\Games\\Beta\\beta.pak': 20 * GB,
  'C:\\hiberfil.sys': 6 * GB,
  'C:\\pagefile.sys': 4 * GB,
  'C:\\Other\\misc.bin': 1 * GB
}

async function scan(files: Record<string, number> = FILES, denied: readonly string[] = []): Promise<SpaceTree> {
  return SpaceTree.scan('C:\\', { io: fakeDisk(files, denied) })
}

const CLEANER: CleanScanResult = {
  scanId: 'scan-1',
  at: 1,
  excludedOwnFolder: null,
  recycleBin: { ok: true, bytes: 2 * GB, items: 40 },
  categories: [
    { id: 'user-temp-old', label: 'Old user temporary files', description: '', note: null, access: 'user', selectedByDefault: true, recommendedMode: 'delete', fileCount: 120, bytes: 300 * MB, permanentCount: 0, permanentBytes: 0, unreadable: 0, notListed: 0, roots: [], problem: null },
    { id: 'shader-d3d', label: 'DirectX shader cache', description: '', note: 'rebuilt when games start', access: 'user', selectedByDefault: false, recommendedMode: 'delete', fileCount: 9, bytes: 700 * MB, permanentCount: 0, permanentBytes: 0, unreadable: 0, notListed: 0, roots: [], problem: null },
    { id: 'windows-update', label: 'Windows Update downloads', description: '', note: null, access: 'needs-admin', selectedByDefault: false, recommendedMode: 'recycle', fileCount: 3, bytes: 1 * GB, permanentCount: 0, permanentBytes: 0, unreadable: 0, notListed: 0, roots: [], problem: null }
  ]
}

const GAMES = ['C:\\Games\\Alpha', 'C:\\Games\\Alpha\\sub', 'C:\\Games\\Beta', 'D:\\NotScanned\\Gamma']

async function factsFor(tree: SpaceTree, over: Partial<Parameters<typeof buildStorageFacts>[0]> = {}): Promise<StorageFacts> {
  return buildStorageFacts({ tree, env: ENV, drive: { path: 'C:\\', totalBytes: 931 * GB, freeBytes: 9 * GB }, gameFolders: GAMES, cleaner: CLEANER, scannedAt: 1_000_000, previous: [], ...over })
}

const cat = (f: Awaited<ReturnType<typeof factsFor>>, id: string): number => f.categories.find((c) => c.id === id)?.bytes ?? -1

describe('storage facts', () => {
  it('sorts a scan into the categories and keeps top buckets summing to the total', async () => {
    const f = await factsFor(await scan())
    expect(cat(f, 'windows')).toBe(2 * GB + 3 * GB + 100 * MB)
    expect(cat(f, 'program-files')).toBe(1 * GB + 500 * MB)
    expect(cat(f, 'program-data')).toBe(200 * MB)
    expect(cat(f, 'user-profile')).toBe(50 * MB + 4 * GB + 600 * MB + 2 * GB + 300 * MB + 700 * MB + 400 * MB + 80 * MB)
    expect(cat(f, 'downloads')).toBe(4 * GB + 600 * MB)
    expect(cat(f, 'winsxs')).toBe(3 * GB)
    expect(cat(f, 'appdata-local')).toBe(300 * MB + 700 * MB + 400 * MB)
    expect(cat(f, 'appdata-roaming')).toBe(80 * MB)
    const tops = f.categories.filter((c) => c.kind === 'top')
    expect(tops.reduce((s, c) => s + c.bytes, 0)).toBe(f.totalBytes)
    expect(cat(f, 'other')).toBe(60 * GB + 5 * GB + 20 * GB + 1 * GB)
  })

  it('attributes game folders, skips nested duplicates and folders outside the scan, biggest first', async () => {
    const f = await factsFor(await scan())
    expect(f.games.map((g) => [g.name, g.bytes])).toEqual([
      ['Alpha', 65 * GB],
      ['Beta', 20 * GB]
    ])
    expect(cat(f, 'games')).toBe(85 * GB)
    expect(f.games.every((g) => g.nodeId !== null)).toBe(true)
  })

  it('finds the hibernation, page and swap files by name', async () => {
    const f = await factsFor(await scan())
    expect(f.systemFiles.map((s) => s.name).sort()).toEqual(['hiberfil.sys', 'pagefile.sys'])
    expect(cat(f, 'system-files')).toBe(10 * GB)
    const noSys = await factsFor(await scan({ 'C:\\Windows\\a.dll': 5 * MB }))
    expect(noSys.categories.find((c) => c.id === 'system-files')?.found).toBe(false)
  })

  it('counts unreadable folders and reports them', async () => {
    const f = await factsFor(await scan(FILES, ['C:\\Windows\\System32']))
    expect(f.unreadableDirs).toBe(1)
    expect(cat(f, 'windows')).toBe(3 * GB + 100 * MB) // the System32 file is not counted
  })

  it('lists caches, installers, file types and the cleaner candidates', async () => {
    const f = await factsFor(await scan())
    expect(f.caches.map((c) => c.name)).toContain('DirectX shader cache')
    expect(cat(f, 'caches')).toBe(300 * MB + 700 * MB + 100 * MB)
    expect(f.installerFiles[0]?.name).toBe('setup.iso')
    expect(f.types.disc).toBe(4 * GB + 700 * MB + 1 * GB) // .bin counts as a disc image in the viewer's own file-type table
    expect(f.cleaner.candidates.map((c) => c.id)).toEqual(['windows-update', 'shader-d3d', 'user-temp-old'])
    expect(cat(f, 'recycle-bin')).toBe(2 * GB)
  })

  it('knows the recycle bin only after a cleaner scan', async () => {
    const f = await factsFor(await scan(), { cleaner: null })
    expect(f.cleaner.scanned).toBe(false)
    expect(f.categories.find((c) => c.id === 'recycle-bin')?.found).toBe(false)
  })

  it('works out what changed against the previous scan of the same root', async () => {
    const tree = await scan()
    const first = toHistoryRecord(await factsFor(tree, { scannedAt: 1000 }))
    const grown = await scan({ ...FILES, 'C:\\Games\\Beta\\new.pak': 10 * GB })
    const f = await factsFor(grown, { scannedAt: 2000, previous: [first], drive: { path: 'C:\\', totalBytes: 931 * GB, freeBytes: 4 * GB } })
    expect(f.changes?.previousAt).toBe(1000)
    expect(f.changes?.totalDelta).toBe(10 * GB)
    expect(f.changes?.freeDelta).toBe(-5 * GB)
    expect(f.changes?.items.find((i) => i.id === 'games')?.delta).toBe(10 * GB)
  })
})

describe('storage history file', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-storage-hist-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('stores only compact totals: no folder, file or user names', async () => {
    const rec = toHistoryRecord(await factsFor(await scan()))
    expect(() => historyRecordSchema.parse(rec)).not.toThrow()
    const text = JSON.stringify(rec)
    for (const name of ['Alpha', 'Beta', 'Tester', 'Discord', 'setup.iso', 'Users']) expect(text).not.toContain(name)
    expect(rec.rootKey).toBe('C:\\')
  })

  it('hashes a folder root instead of keeping its name', () => {
    const k = rootKeyFor('C:\\Users\\Tester\\Games')
    expect(k.key).toMatch(/^h:[0-9a-f]{10}$/)
    expect(k.label).toBe('A folder scan')
  })

  it('keeps at most 30 scans, drops the oldest, and has its own version', async () => {
    const h = new StorageHistory(path.join(dir, 'storage-history.json'))
    const base = toHistoryRecord(await factsFor(await scan()))
    for (let i = 0; i < MAX_HISTORY + 5; i++) h.append({ ...base, at: i + 1 })
    expect(h.all()).toHaveLength(MAX_HISTORY)
    expect(h.all()[0]?.at).toBe(6)
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'storage-history.json'), 'utf8')) as { version: number; scans: unknown[] }
    expect(onDisk.version).toBe(1)
    expect(() => storageHistorySchema.parse(onDisk)).not.toThrow()
  })

  it('refuses a record with an unknown category or a name smuggled in', async () => {
    const base = toHistoryRecord(await factsFor(await scan()))
    expect(historyRecordSchema.safeParse({ ...base, categories: { ...base.categories, 'secret-folder': 5 } }).success).toBe(false)
    expect(historyRecordSchema.safeParse({ ...base, folderNames: ['x'] }).success).toBe(false)
  })

  it('does not overwrite a damaged file and raises on change', () => {
    const p = path.join(dir, 'storage-history.json')
    fs.writeFileSync(p, '{ not json')
    const h = new StorageHistory(p)
    expect(h.loadError).toMatch(/not valid JSON/)
    expect(() => h.append({ at: 1, rootKey: 'C:\\', rootLabel: 'C:\\', totalBytes: 1, scannedFiles: 1, driveTotalBytes: null, driveFreeBytes: null, categories: {}, types: {} })).toThrow()
    expect(fs.readFileSync(p, 'utf8')).toBe('{ not json')
  })
})

// ---- queries -----------------------------------------------------------------------------------

async function ctxFor(files: Record<string, number> = FILES): Promise<QueryContext> {
  const tree = await scan(files)
  const facts = await factsFor(tree)
  return { facts, tree, env: ENV, mask: (t) => t.replace(/C:\\Users\\Tester/gi, '%USERPROFILE%').replace(/Tester/g, '<user>') }
}

describe('query validation', () => {
  it('refuses path escapes, UNC, device paths, other drives and streams', async () => {
    const ctx = await ctxFor()
    const bad = [
      'C:\\Games\\..\\Windows',
      '..\\Windows',
      'C:\\..\\..\\Windows',
      '\\\\server\\share\\x',
      '\\\\?\\C:\\Windows',
      '\\\\.\\C:\\Windows',
      'D:\\Games',
      'C:\\Games\\Alpha:stream',
      'C:\\Games\\CON',
      'relative\\path',
      'C:\\Games\\Alpha\\.\\sub',
      'C:\\Games\\Alpha...'
    ]
    for (const p of bad) expect(() => resolveFolder(p, ctx), p).toThrow(/not allowed|outside|not in the scan/)
  })

  it('accepts a folder inside the scan, case-insensitively, and the profile tokens', async () => {
    const ctx = await ctxFor()
    expect(resolveFolder('c:\\games\\ALPHA', ctx).path).toBe('c:\\games\\ALPHA')
    expect(resolveFolder('%USERPROFILE%\\AppData\\Local', ctx).id).toBeGreaterThan(0)
    expect(resolveFolder('%LOCALAPPDATA%\\Temp', ctx).id).toBeGreaterThan(0)
    expect(resolveFolder('C:\\', ctx).id).toBe(0)
  })

  it('gives a failed call back to the model as a result instead of raising', async () => {
    const ctx = await ctxFor()
    const r = runQuery({ tool: 'folderSize', path: 'D:\\Games' }, ctx)
    expect(r.ok).toBe(false)
    expect(JSON.parse(r.json).error).toMatch(/outside the scanned folder/)
  })

  it('returns the right numbers for each query', async () => {
    const ctx = await ctxFor()
    const fs1 = runQuery({ tool: 'folderSize', path: 'C:\\Games\\Alpha' }, ctx)
    expect(JSON.parse(fs1.json)).toMatchObject({ bytes: 65 * GB, size: '65.0 GB', files: 2 })
    const lf = runQuery({ tool: 'largestFolders', path: 'C:\\Users\\Tester\\AppData\\Local', n: 2 }, ctx)
    const body = JSON.parse(lf.json) as { folders: { name: string; bytes: number }[] }
    expect(body.folders.map((x) => x.name)).toEqual(['D3DSCache', 'Discord'])
    expect(lf.folders).toHaveLength(2)
    const gs = JSON.parse(runQuery({ tool: 'gameSizes' }, ctx).json) as { games: { name: string }[]; totalBytes: number }
    expect(gs.games.map((g) => g.name)).toEqual(['Alpha', 'Beta'])
    expect(gs.totalBytes).toBe(85 * GB)
    const ft = JSON.parse(runQuery({ tool: 'fileTypeTotals', path: 'C:\\Users\\Tester\\Downloads' }, ctx).json) as { types: { type: string }[] }
    expect(ft.types[0]?.type).toBe('Disc images and virtual disks')
    const cc = runQuery({ tool: 'cleanerCandidates' }, ctx)
    expect(cc.cleaner).toBe(true)
    expect(JSON.parse(cc.json).candidates.map((c: { id: string }) => c.id)).toContain('shader-d3d')
  })

  it('never puts the user name or the profile folder in a result', async () => {
    const ctx = await ctxFor()
    for (const call of [
      { tool: 'largestFolders', path: 'C:\\Users', n: 5 },
      { tool: 'categoryTotals' },
      { tool: 'folderSize', path: 'C:\\Users\\Tester' }
    ] as const) {
      const r = runQuery(call, ctx)
      expect(r.json).not.toContain('Tester')
      expect(r.label).not.toContain('Tester')
      for (const l of r.lines) expect(l).not.toContain('Tester')
    }
  })

  it('caps one result to the character limit', async () => {
    const many: Record<string, number> = {}
    for (let i = 0; i < 60; i++) many[`C:\\Big\\${'folder-with-a-long-name-'.repeat(3)}${i}\\f.bin`] = (i + 1) * MB
    const ctx = await ctxFor(many)
    const r = runQuery({ tool: 'largestFolders', path: 'C:\\Big', n: 12 }, ctx)
    expect(r.json.length).toBeLessThanOrEqual(MAX_RESULT_CHARS)
    expect(() => JSON.parse(r.json)).not.toThrow()
  })

  it('accepts only the strict reply shapes', () => {
    expect(parseModelTurn('{"answer":"ok"}').ok).toBe(true)
    expect(parseModelTurn('Sure!\n```json\n{"calls":[{"tool":"categoryTotals"}]}\n```').ok).toBe(true)
    expect(parseModelTurn('{"calls":[{"tool":"deleteFolder","path":"C:\\\\x"}]}').ok).toBe(false)
    expect(parseModelTurn('{"calls":[{"tool":"folderSize","path":"C:\\\\x","extra":1}]}').ok).toBe(false)
    expect(parseModelTurn('{"calls":[{"tool":"largestFolders","path":"C:\\\\","n":500}]}').ok).toBe(false)
    expect(parseModelTurn('{"answer":"a","calls":[]}').ok).toBe(false)
    expect(parseModelTurn('{"calls":[{"tool":"categoryTotals"},{"tool":"categoryTotals"},{"tool":"categoryTotals"},{"tool":"categoryTotals"},{"tool":"categoryTotals"}]}').ok).toBe(false)
    expect(parseModelTurn('no json here').ok).toBe(false)
  })
})

// ---- grounding ---------------------------------------------------------------------------------

describe('numeric claim check', () => {
  const ev = collectEvidence([JSON.stringify({ bytes: 65 * GB, size: '65.0 GB', files: 1234, percentOfScan: 41.3, totalBytes: 157 * GB })])

  it('lets through numbers the results hold, in any unit', () => {
    const g = checkNumbers('Alpha is 65.0 GB (about 65 GB, or 66,560 MB) in 1,234 files, 41.3% of the scan.', ev)
    expect(g.unverified).toEqual([])
    expect(g.text).not.toContain('could not verify')
  })

  it('flags a fabricated number', () => {
    const g = checkNumbers('Alpha takes 87 GB of your drive.', ev)
    expect(g.unverified).toEqual(['87 GB'])
    expect(g.text).toBe('Alpha takes 87 GB (could not verify this number) of your drive.')
  })

  it('flags a made-up percentage and a made-up count, but not small counts', () => {
    const g = checkNumbers('That is 73% of it, in 9,999 files, across 3 folders.', ev)
    expect(g.unverified).toEqual(['73%', '9,999'])
  })

  it('accepts a share worked out from two sizes that are in the results', () => {
    const g = checkNumbers('Alpha is 41% of the scan.', ev)
    expect(g.unverified).toEqual([])
  })

  it('extracts unit and decimals', () => {
    const t = extractNumbers('12.5 GB and 3 files')[0]
    expect(t).toMatchObject({ value: 12.5, decimals: 1, unit: 'gb' })
  })
})

describe('unsafe advice', () => {
  it('removes a sentence that recommends deleting saves or system folders', () => {
    const r = stripUnsafeAdvice('Alpha is big. You could delete your save games folder to free space. The cache is safe to clear.')
    expect(r.removed).toBe(true)
    expect(r.text).toBe('Alpha is big. The cache is safe to clear.')
    expect(stripUnsafeAdvice('Delete C:\\Windows\\System32 to get space.').removed).toBe(true)
  })
  it('keeps a warning that says not to', () => {
    expect(stripUnsafeAdvice('Do not delete your save files.').removed).toBe(false)
  })
})

// ---- the service with a stub model -------------------------------------------------------------

class StubCoach implements CoachLike {
  sent: { role: string; content: string }[][] = []
  cancelled = 0
  constructor(public replies: string[]) {}
  async chat(messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[]): Promise<{ kind: 'text'; text: string; model: string; ms: number }> {
    this.sent.push(messages.map((m) => ({ ...m })))
    const text = this.replies.shift()
    if (text === undefined) throw new Error('the stub ran out of replies')
    return { kind: 'text', text, model: 'stub-model', ms: 1 }
  }
  cancel(): boolean {
    this.cancelled++
    return true
  }
}

describe('StorageChatService', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-storage-svc-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  async function make(coach: CoachLike, tree: SpaceTree | null, over: Partial<ConstructorParameters<typeof StorageChatService>[0]> = {}): Promise<StorageChatService> {
    const svc = new StorageChatService({
      historyPath: path.join(dir, 'storage-history.json'),
      tree: () => tree,
      env: ENV,
      drives: async () => [{ path: 'C:\\', totalBytes: 931 * GB, freeBytes: 9 * GB }],
      gameFolders: async () => GAMES,
      cleaner: () => CLEANER,
      coach,
      redact: (t) => t.replace(/Tester/g, '<user>').replace(/DESKTOP-FADI/g, '<pc>'),
      log: () => undefined,
      ...over
    })
    if (tree) await svc.onScanned(tree)
    return svc
  }

  it('answers from query results and shows Based on built from the real results', async () => {
    const coach = new StubCoach(['{"calls":[{"tool":"folderSize","path":"C:\\\\Games\\\\Alpha"},{"tool":"gameSizes"}]}', '{"answer":"Alpha takes 65.0 GB and your games take 85.0 GB together."}'])
    const svc = await make(coach, await scan())
    const r = await svc.ask('how big is Alpha?')
    if (r.kind !== 'answer') throw new Error('expected an answer')
    expect(r.ai).toBe(true)
    expect(r.model).toBe('stub-model')
    expect(r.unverified).toEqual([])
    expect(r.basedOn.map((b) => b.call)).toEqual(['folderSize(C:\\Games\\Alpha)', 'gameSizes()'])
    expect(r.basedOn[0]?.lines[0]).toContain('65.0 GB')
    expect(r.label).toMatch(/may be wrong/)
    expect(r.actions.some((a) => a.kind === 'folder')).toBe(true)
  })

  it('flags a number the model made up', async () => {
    const coach = new StubCoach(['{"calls":[{"tool":"gameSizes"}]}', '{"answer":"Your games take 120 GB, mostly Alpha at 65.0 GB."}'])
    const svc = await make(coach, await scan())
    const r = await svc.ask('how many GB are my games?')
    if (r.kind !== 'answer') throw new Error('expected an answer')
    expect(r.unverified).toEqual(['120 GB'])
    expect(r.text).toBe('Your games take 120 GB (could not verify this number), mostly Alpha at 65.0 GB.')
    expect(r.notes.join(' ')).toMatch(/could not be verified/)
  })

  it('refuses an answer without any query first, then marks it unverified', async () => {
    const coach = new StubCoach(['{"answer":"You have 500 GB of games."}', '{"answer":"You have 500 GB of games."}'])
    const svc = await make(coach, await scan())
    const r = await svc.ask('games?')
    if (r.kind !== 'answer') throw new Error('expected an answer')
    expect(coach.sent).toHaveLength(2)
    expect(r.basedOn).toEqual([])
    expect(r.unverified).toEqual(['500 GB'])
    expect(r.notes.join(' ')).toMatch(/No query result backs this answer/)
  })

  it('runs at most the call limit per question and tells the model about the rest', async () => {
    const four = '{"calls":[{"tool":"categoryTotals"},{"tool":"gameSizes"},{"tool":"changesSince"},{"tool":"cleanerCandidates"}]}'
    const coach = new StubCoach([four, four, four, '{"answer":"done"}'])
    const svc = await make(coach, await scan())
    const r = await svc.ask('everything?')
    if (r.kind !== 'answer') throw new Error('expected an answer')
    expect(r.basedOn).toHaveLength(MAX_CALLS_PER_QUESTION)
    const toolMsgs = coach.sent[2]?.filter((m) => m.role === 'user').map((m) => m.content).join('\n') ?? ''
    expect(toolMsgs).toContain('further queries were ignored')
  })

  it('stops after a model that keeps breaking the format, with a plain error', async () => {
    const coach = new StubCoach(['hello there', 'still not json'])
    const svc = await make(coach, await scan())
    await expect(svc.ask('what is big?')).rejects.toThrow(/did not follow the reply format/)
    // a refused path is a result, not a crash
    const coach2 = new StubCoach(['{"calls":[{"tool":"folderSize","path":"C:\\\\Games\\\\..\\\\Windows"}]}', '{"answer":"I could not look at that."}'])
    const svc2 = await make(coach2, await scan(), { historyPath: path.join(dir, 'h2.json') })
    const r = await svc2.ask('look at ..\\Windows')
    if (r.kind !== 'answer') throw new Error('expected an answer')
    expect(r.basedOn[0]?.lines[0]).toMatch(/not allowed/)
    expect(r.actions).toEqual([])
  })

  it('sends masked text to the model: no user name, no profile folder, no PC name', async () => {
    const coach = new StubCoach(['{"calls":[{"tool":"largestFolders","path":"%USERPROFILE%","n":3}]}', '{"answer":"Done."}'])
    const svc = await make(coach, await scan())
    await svc.ask('what is in C:\\Users\\Tester on DESKTOP-FADI?')
    const all = coach.sent.flat().map((m) => m.content).join('\n')
    expect(all).not.toContain('Tester')
    expect(all).not.toContain('DESKTOP-FADI')
    expect(all).toContain('%USERPROFILE%')
    expect(all).toContain('<pc>')
  })

  it('never sends file contents or names beyond folders and games: only query results', async () => {
    const coach = new StubCoach(['{"calls":[{"tool":"categoryTotals"}]}', '{"answer":"ok"}'])
    const svc = await make(coach, await scan())
    await svc.ask('overview')
    const all = coach.sent.flat().map((m) => m.content).join('\n')
    expect(all).not.toContain('thesis.pdf')
    expect(all).not.toContain('setup.iso')
  })

  it('removes advice to delete saves or system folders and says why', async () => {
    const coach = new StubCoach(['{"calls":[{"tool":"cleanerCandidates"}]}', '{"answer":"Clear the DirectX shader cache (700 MB). You should also delete your save games and Windows system32 to free more."}'])
    const svc = await make(coach, await scan())
    const r = await svc.ask('what can I safely delete?')
    if (r.kind !== 'answer') throw new Error('expected an answer')
    expect(r.text).toContain('shader cache')
    expect(r.text).not.toMatch(/save games/i)
    expect(r.notes).toContain(deleteRefusal())
    expect(r.actions.some((a) => a.kind === 'cleaner')).toBe(true)
  })

  it('refuses to answer when nothing is scanned, and never scans by itself', async () => {
    const coach = new StubCoach([])
    const svc = await make(coach, null)
    await expect(svc.ask('what is big?')).rejects.toBeInstanceOf(StorageChatError)
    await expect(svc.rule('biggest')).rejects.toThrow(/Nothing is scanned yet/)
    expect(coach.sent).toHaveLength(0)
    const st = await svc.status()
    expect(st.scan.state).toBe('none')
    expect(st.facts).toBeNull()
  })

  it('keeps a bounded in-memory conversation and clears it', async () => {
    const replies: string[] = []
    for (let i = 0; i < 9; i++) replies.push('{"calls":[{"tool":"categoryTotals"}]}', `{"answer":"answer ${i}"}`)
    const coach = new StubCoach(replies)
    const svc = await make(coach, await scan())
    for (let i = 0; i < 9; i++) await svc.ask(`question ${i}`)
    const last = coach.sent[coach.sent.length - 1] ?? []
    // system + 6 kept turns (user+assistant each) + the new question... the final request of the 9th question
    expect(last.filter((m) => m.role === 'assistant' && m.content.includes('answer')).length).toBeLessThanOrEqual(6)
    svc.clear()
    coach.replies.push('{"calls":[{"tool":"categoryTotals"}]}', '{"answer":"fresh"}')
    await svc.ask('again')
    const first = coach.sent[coach.sent.length - 2] ?? []
    expect(first.map((m) => m.role)).toEqual(['system', 'user'])
  })

  it('records the scan and answers "what changed" on the second scan', async () => {
    const t1 = await scan()
    const coach = new StubCoach([])
    const svc = await make(coach, t1)
    let st = await svc.status()
    expect(st.historyCount).toBe(1)
    const r1 = await svc.rule('changed')
    expect(r1.text).toMatch(/no earlier scan/i)
    let current: SpaceTree = t1
    const svc2 = new StorageChatService({
      historyPath: path.join(dir, 'storage-history.json'),
      tree: () => current,
      env: ENV,
      drives: async () => [{ path: 'C:\\', totalBytes: 931 * GB, freeBytes: 9 * GB }],
      gameFolders: async () => GAMES,
      cleaner: () => CLEANER,
      coach,
      redact: (t) => t,
      now: () => 5_000_000,
      log: () => undefined
    })
    current = await scan({ ...FILES, 'C:\\Games\\Beta\\new.pak': 10 * GB })
    await svc2.onScanned(current)
    st = await svc2.status()
    expect(st.historyCount).toBe(2)
    const r2 = await svc2.rule('changed')
    expect(r2.text).toContain('+10.0 GB')
    expect(r2.ai).toBe(false)
  })

  it('answers every one-click question from the facts, no model involved', async () => {
    const coach = new StubCoach([])
    const svc = await make(coach, await scan())
    const biggest = await svc.rule('biggest')
    expect(biggest.text).toContain('Games')
    expect(biggest.ai).toBe(false)
    expect(biggest.label).toMatch(/No AI/)
    expect((await svc.rule('games')).text).toContain('85.0 GB')
    expect((await svc.rule('biggest-game')).text).toMatch(/Alpha at 65\.0 GB/)
    const app = await svc.rule('appdata')
    expect(app.text).toContain('AppData\\Local')
    const full = await svc.rule('why-full')
    expect(full.text).toContain('9.0 GB free of 931 GB')
    const safe = await svc.rule('safe-delete')
    expect(safe.text).toContain('DirectX shader cache')
    expect(safe.text).not.toContain('Windows Update downloads') // needs administrator rights: not offered from here
    expect(safe.text).toMatch(/never suggested/)
    expect(safe.actions.some((a) => a.kind === 'cleaner')).toBe(true)
    expect(coach.sent).toHaveLength(0)
    for (const a of [biggest, full, safe]) expect(a.basedOn.length).toBeGreaterThan(0)
  })

  it('says the Disk cleaner has not been scanned instead of guessing', async () => {
    const svc = await make(new StubCoach([]), await scan(), { cleaner: () => null })
    const r = await svc.rule('safe-delete')
    expect(r.text).toMatch(/has not been scanned yet/)
  })

  it('marks the scan old after a day', async () => {
    let now = 1_000
    const svc = await make(new StubCoach([]), await scan(), { now: () => now })
    now += 25 * 3600_000
    expect((await svc.status()).scan.state).toBe('old')
  })

  it('previews exactly what is sent, with a real sample', async () => {
    const svc = await make(new StubCoach([]), await scan())
    const p = await svc.preview()
    expect(p.instructions).toContain('"calls"')
    expect(p.instructions).toContain('Never suggest deleting game saves')
    expect(p.sample).toContain('categoryTotals() returns')
    expect(p.sample).not.toContain('Tester')
  })

  it('cancels a question in progress', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => (release = r))
    const coach: CoachLike = {
      chat: async () => {
        await gate
        return { kind: 'cancelled' }
      },
      cancel: () => true
    }
    const svc = await make(coach, await scan())
    const pending = svc.ask('slow question')
    await new Promise((r) => setTimeout(r, 20))
    expect(svc.cancel()).toBe(true)
    release()
    expect(await pending).toEqual({ kind: 'cancelled' })
    expect(svc.cancel()).toBe(false)
  })

  it('allows one request at a time', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => (release = r))
    const coach: CoachLike = {
      chat: async () => {
        await gate
        return { kind: 'text', text: '{"answer":"x"}', model: 'm', ms: 1 }
      },
      cancel: () => true
    }
    const svc = await make(coach, await scan())
    const first = svc.ask('first question')
    await new Promise((r) => setTimeout(r, 20))
    await expect(svc.ask('second question')).rejects.toThrow(/already answering/)
    release()
    await first
  })
})

// ---- the real coach client against a loopback stub -----------------------------------------------

describe('through the coach client (loopback stub of Ollama)', () => {
  let server: http.Server
  let url = ''
  const bodies: { messages: { role: string; content: string }[]; options: Record<string, number> }[] = []
  let replies: string[] = []
  let dir = ''
  beforeEach(async () => {
    bodies.length = 0
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-storage-coach-'))
    server = http.createServer((req, res) => {
      if (req.url === '/api/tags') {
        res.end(JSON.stringify({ models: [{ name: 'stub:1b' }] }))
        return
      }
      let body = ''
      req.on('data', (c: Buffer) => (body += c.toString('utf8')))
      req.on('end', () => {
        bodies.push(JSON.parse(body))
        res.end(JSON.stringify({ message: { role: 'assistant', content: replies.shift() ?? '' } }))
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('asks the chosen model on this PC and refuses when none is chosen', async () => {
    const coach = new CoachService({ filePath: path.join(dir, 'coach.json'), ollamaUrl: url, redact: (t) => t })
    const svc = new StorageChatService({
      historyPath: path.join(dir, 'storage-history.json'),
      tree: () => tree,
      env: ENV,
      drives: async () => [],
      gameFolders: async () => GAMES,
      cleaner: () => null,
      coach,
      redact: (t) => t,
      log: () => undefined
    })
    const tree = await scan()
    await svc.onScanned(tree)
    await expect(svc.ask('what is big?')).rejects.toThrow(/coach is off/)
    expect(bodies).toHaveLength(0)
    await coach.setModel('stub:1b')
    replies = ['{"calls":[{"tool":"gameSizes"}]}', '{"answer":"Alpha is 65.0 GB."}']
    const r = await svc.ask('which game is biggest?')
    if (r.kind !== 'answer') throw new Error('expected an answer')
    expect(r.text).toBe('Alpha is 65.0 GB.')
    expect(bodies).toHaveLength(2)
    expect(bodies[0]?.options['num_predict']).toBe(500)
    expect(bodies[1]?.messages.some((m) => m.content.includes('QUERY RESULTS'))).toBe(true)
  })
})

// ---- it cannot delete anything -------------------------------------------------------------------

describe('the chat cannot change anything', () => {
  const dirPath = path.join(__dirname, '..', 'src', 'main', 'storage')
  const files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.ts'))

  it('has the files it should', () => {
    expect(files.sort()).toEqual(['facts.ts', 'grounding.ts', 'history.ts', 'queries.ts', 'service.ts'])
  })

  it('imports nothing that can delete, move, spawn or touch the file system', () => {
    // Allowed: the scan tree's pure helpers, the shared types, node:crypto, the versioned store (history file only),
    // the main process's translator (src/main/i18n.ts: pure, it only imports shared/i18n).
    const allowed = [/^\.\.\/\.\.\/shared\//, /^\.\.\/tools\/allowlist$/, /^\.\.\/i18n$/, /^\.\/(facts|grounding|history|queries|service)$/, /^\.\.\/versioned-store$/, /^node:crypto$/, /^zod$/]
    for (const f of files) {
      const src = fs.readFileSync(path.join(dirPath, f), 'utf8')
      for (const m of src.matchAll(/(?:import|export)[^'"]*from\s+['"]([^'"]+)['"]/g)) {
        const spec = m[1] as string
        expect(
          allowed.some((a) => a.test(spec)),
          `${f} imports ${spec}`
        ).toBe(true)
      }
      expect(src, f).not.toMatch(/\b(unlinkSync|unlink|rmSync|rmdir|rename|trashItem|showItemInFolder|spawn|execFile|writeFile|appendFile)\b|\bshell\.|\bexec\(/)
    }
  })

  it('has no action kind that deletes: only a folder view and the Disk cleaner', () => {
    const shared = fs.readFileSync(path.join(__dirname, '..', 'src', 'shared', 'storage-chat.ts'), 'utf8')
    const kinds = [...shared.matchAll(/kind: '([a-z-]+)'; label/g)].map((m) => m[1])
    expect(kinds.sort()).toEqual(['cleaner', 'folder'])
  })

  it('has no IPC channel that deletes', () => {
    const ipc = fs.readFileSync(path.join(__dirname, '..', 'src', 'shared', 'ipc.ts'), 'utf8')
    const channels = [...ipc.matchAll(/'(storage:[a-zA-Z]+)'/g)].map((m) => m[1])
    expect([...new Set(channels)].sort()).toEqual(['storage:ask', 'storage:cancel', 'storage:clear', 'storage:preview', 'storage:rule', 'storage:status'])
  })
})

export type { HistoryRecord }
