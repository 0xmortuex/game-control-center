/**
 * The remaining feature hooks, on fakes: the basic boost, DNS, the microphone game preset, the
 * restore:* channel arguments, the diagnostics section and the data-file entry.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GamePresets } from '../src/main/audio/game-presets'
import { executeBoost, restoreBoost, type BoostOps, type BoostSession } from '../src/main/boost/executor'
import { AppController } from '../src/main/controller'
import { buildDiagnostics } from '../src/main/doctor/diagnostics'
import { DATA_FILES, dataFileSpec, inspectDataFile } from '../src/main/doctor/data-files'
import { ipcArgSchemas } from '../src/main/ipc-validation'
import { ChangeJournal } from '../src/main/restore/journal'
import { boostOwner, dnsOwner, micOwner } from '../src/main/restore/owners'
import { RestoreService } from '../src/main/restore/service'
import { MIC_DEFAULT_SETTINGS, type MicPresetName, type MicSettings } from '../src/shared/mic'
import { INVOKE_CHANNELS, RESTORE_INVOKE_CHANNELS } from '../src/shared/ipc'
import { JOURNAL_FILE, journalFileSchema, type JournalFile } from '../src/shared/restore'
import type { BoostPlan } from '../src/shared/types'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-restore-feat-'))
  dirs.push(d)
  return d
}
function pair(dir: string): { journal: ChangeJournal; restore: RestoreService } {
  let n = 0
  const journal = new ChangeJournal({
    filePath: path.join(dir, JOURNAL_FILE),
    now: () => new Date('2026-10-14T20:00:00.000Z'),
    newId: () => `f-${n++}`,
    context: () => null,
    onProblem: (l) => {
      throw new Error(l)
    }
  })
  return { journal, restore: new RestoreService({ journal, now: () => new Date('2026-10-14T20:05:00.000Z'), safeMode: true, log: () => undefined }) }
}

describe('the basic boost', () => {
  const plan: BoostPlan = {
    gameId: 'cs2',
    gameName: 'Counter-Strike 2',
    gameExe: 'cs2.exe',
    gamePids: [10],
    close: [{ name: 'Spotify.exe', pids: [30] }],
    suspend: [{ name: 'OneDrive.exe', pids: [20] }],
    notRunning: [],
    priority: { pids: [10], to: 'high' },
    powerPlan: { fromGuid: 'a', fromName: 'Balanced', toGuid: 'b', toName: 'High performance' },
    relaunchClosed: false,
    warnings: []
  }
  const ops = (log: string[]): BoostOps => ({
    getProcessPaths: async () => new Map([[30, 'C:\\Spotify.exe']]),
    getPriority: () => 'normal',
    setPriority: async (pid, l) => void log.push(`priority ${pid} ${l}`),
    setPowerPlan: async (g) => void log.push(`plan ${g}`),
    closeProcess: async (pid) => void log.push(`close ${pid}`),
    suspendProcess: (pid) => void log.push(`suspend ${pid}`),
    resumeProcess: (pid) => void log.push(`resume ${pid}`),
    isAlive: () => true,
    launch: async (p) => void log.push(`launch ${p}`)
  })

  it('journals every step before it happens; its own restore settles all but the one-way close', async () => {
    const { journal } = pair(tmp())
    const log: string[] = []
    let session: BoostSession | null = null
    const wrapped = ops(log)
    const session1 = await executeBoost(plan, wrapped, (s) => void (session = s), undefined, journal)
    expect(session1.errors).toEqual([])
    expect(session).not.toBeNull()
    expect(journal.entries().map((e) => e.what)).toEqual([
      'Switched the power plan to High performance',
      'Raised the priority of cs2.exe',
      'Paused OneDrive.exe',
      'Closed Spotify.exe'
    ])
    const closed = journal.entries().at(-1)
    expect(closed).toMatchObject({ status: 'persistent', reversible: 'no' })
    expect(journal.entries().slice(0, 3).every((e) => e.status === 'applied')).toBe(true)
    const r = await restoreBoost(session1, wrapped, journal)
    expect(r.errors).toEqual([])
    expect(journal.entries().map((e) => e.status)).toEqual(['restored', 'restored', 'restored', 'persistent'])
  })

  it('the owner undoes through the boost restore and names what it cannot reopen', async () => {
    const { journal, restore } = pair(tmp())
    const log: string[] = []
    let live: BoostSession | null = null
    const o = ops(log)
    live = await executeBoost(plan, o, () => undefined, undefined, journal)
    restore.register(
      boostOwner({
        boostGameId: () => (live ? 'cs2' : null),
        restoreBoostNow: async () => {
          const r = await restoreBoost(live as BoostSession, o, journal)
          live = null
          return r
        }
      })
    )
    const first = journal.entries()[0]?.id as string
    expect((await restore.undoOne(first)).result).toBe('restored')
    expect(journal.entries().slice(0, 3).map((e) => e.status)).toEqual(['restored', 'restored', 'restored'])
    const out = await restore.undoOne(journal.entries()[3]?.id as string)
    expect(out.result).toBe('cannot')
  })
})

describe('DNS', () => {
  function controller(dir: string, journal: ChangeJournal) {
    const adapters = [{ interfaceIndex: 12, alias: 'Ethernet', description: 'x', servers: ['192.168.1.1'], isStatic: false }]
    const helperCalls: string[] = []
    const ctl = new AppController({
      dataDir: dir,
      readDns: async () => adapters,
      ui: { statusChanged: () => undefined },
      bypass: { on: () => undefined },
      ping: { on: () => undefined },
      helper: { on: () => undefined, request: async (c: { type: string }) => void helperCalls.push(c.type) },
      scheduler: { setInterval: () => 1, clearInterval: () => undefined },
      listProcesses: async () => [],
      restore: { recorder: journal, gameStarted: () => undefined, gameExited: () => undefined }
    } as never)
    return { ctl, adapters, helperCalls }
  }

  it('is written before the helper is asked, persistent, and undone through restoreDns', async () => {
    const dir = tmp()
    const { journal, restore } = pair(dir)
    const { ctl, adapters, helperCalls } = controller(dir, journal)
    restore.register(dnsOwner({ dnsNow: (i) => ctl.dnsNow(i), hasDnsSnapshot: () => ctl.hasDnsSnapshot(), restoreDns: () => ctl.restoreDns() }))
    await ctl.setDns(12, 'cloudflare')
    expect(helperCalls).toEqual(['dns.set'])
    const [e] = journal.entries()
    expect(e).toMatchObject({ source: 'dns', status: 'persistent', before: 'automatic (DHCP)', after: '1.1.1.1, 1.0.0.1', reversible: 'yes', persistent: true })
    // the PC now has the new servers (the fake adapter list is what the owner reads)
    adapters[0] = { ...(adapters[0] as (typeof adapters)[0]), servers: ['1.1.1.1', '1.0.0.1'], isStatic: true }
    const out = await restore.undoOne((e as { id: string }).id)
    expect(out.result).toBe('restored')
    expect(helperCalls).toEqual(['dns.set', 'dns.reset'])
    expect(journal.entries()[0]?.status).toBe('restored')
  })

  it('a second change is "partly" reversible: undo goes back to before the app first touched DNS', async () => {
    const dir = tmp()
    const { journal } = pair(dir)
    const { ctl } = controller(dir, journal)
    await ctl.setDns(12, 'cloudflare')
    await ctl.setDns(12, 'google')
    expect(journal.entries().map((e) => e.reversible)).toEqual(['yes', 'partly'])
    expect(journal.entries()[1]?.note).toMatch(/before the app first changed it/)
  })

  it('a refused helper command is marked failed and nothing claims DNS changed', async () => {
    const dir = tmp()
    const { journal } = pair(dir)
    const { ctl } = controller(dir, journal)
    ;(ctl as unknown as { runDnsAction: () => Promise<void> }).runDnsAction = () => Promise.reject(new Error('helper not connected'))
    await expect(ctl.setDns(12, 'google')).rejects.toThrow(/helper not connected/)
    expect(journal.entries()[0]).toMatchObject({ status: 'failed', failedAt: 'apply' })
  })
})

describe('the microphone game preset', () => {
  class FakeMic {
    current: MicSettings = { ...MIC_DEFAULT_SETTINGS }
    kept: MicSettings | null = null
    settings = (): MicSettings => this.current
    gamePresets = (): Record<string, MicPresetName> => ({ g1: 'Loud' })
    gameRestore = (): MicSettings | null => this.kept
    setPreset = async (n: MicPresetName): Promise<void> => void (this.current = { ...this.current, preset: n })
    restoreSettings = async (s: MicSettings): Promise<void> => void (this.current = s)
    keepRestore = (s: MicSettings | null): void => void (this.kept = s)
  }

  it('one line for the time presets are in effect; the earlier settings coming back settle it', async () => {
    const { journal } = pair(tmp())
    const mic = new FakeMic()
    const g = new GamePresets(mic, journal)
    await g.gameStarted('g1')
    expect(journal.entries()).toHaveLength(1)
    expect(journal.entries()[0]).toMatchObject({ source: 'mic', before: 'preset Clear', after: 'preset Loud', status: 'applied' })
    await g.gameExited('g1')
    expect(journal.entries()[0]?.status).toBe('restored')
  })

  it('undone from the history through the same presets object', async () => {
    const { journal, restore } = pair(tmp())
    const mic = new FakeMic()
    const g = new GamePresets(mic, journal)
    restore.register(micOwner({ restorePoint: () => ({ now: `preset ${mic.current.preset}`, inEffect: g.inEffect }), undoGamePreset: () => g.endAll() }))
    await g.gameStarted('g1')
    const out = await restore.undoOne(journal.entries()[0]?.id as string)
    expect(out.result).toBe('restored')
    expect(mic.current.preset).toBe('Clear')
  })
})

describe('plumbing', () => {
  it('every restore channel is registered and has an argument schema', () => {
    for (const c of RESTORE_INVOKE_CHANNELS) {
      expect(INVOKE_CHANNELS).toContain(c)
      expect(ipcArgSchemas[c]).toBeDefined()
    }
    expect(ipcArgSchemas['restore:undo'].safeParse([['a'], true]).success).toBe(true)
    expect(ipcArgSchemas['restore:undo'].safeParse([[], true]).success).toBe(false)
    expect(ipcArgSchemas['restore:undo'].safeParse([['a']]).success).toBe(false)
    expect(ipcArgSchemas['restore:inspect'].safeParse([42]).success).toBe(false)
  })

  it('journal.json is one of the data files: inspected, summarised, and part of backups', () => {
    expect(DATA_FILES.map((f) => f.name)).toContain(JOURNAL_FILE)
    const spec = dataFileSpec(JOURNAL_FILE)
    expect(spec?.required).toBe(false)
    const file: JournalFile = journalFileSchema.parse({
      version: 1,
      entries: [{ id: 'a', at: '2026-10-14T20:00:00.000Z', source: 'dns', what: 'w', target: 't', before: 'a', after: 'b', reversible: 'yes', status: 'persistent' }],
      compacted: 0
    })
    expect(inspectDataFile(spec as NonNullable<typeof spec>, JSON.stringify(file))).toEqual({ state: 'ok', version: 1, summary: ['1 recorded change', '1 still applied'] })
    expect(inspectDataFile(spec as NonNullable<typeof spec>, JSON.stringify({ version: 2, entries: [] })).state).toBe('newer')
  })

  it('the diagnostics report carries the restore points and masks them with the rest', () => {
    const text = buildDiagnostics({
      report: { at: '2026-10-14T20:00:00.000Z', appVersion: '1', safeMode: true, counts: { pass: 0, warn: 0, fail: 0 }, checks: [], restoreStaged: false },
      env: { appName: 'GCC', electron: '1', node: '1', os: 'Win', arch: 'x64' },
      log: { lines: [], lineLimit: 200, source: 'helper.log' },
      restoreLog: ['2026-10-14T20:00:00.000Z [applied] Boost: Paused C:\\Users\\Alice\\app.exe', '    t: a -> b (undo: yes)'],
      now: new Date('2026-10-14T20:00:00.000Z'),
      redact: (t) => t.replace(/Alice/g, '<user>')
    })
    expect(text).toMatch(/Changes the app made to this PC \(restore points\)/)
    expect(text).toMatch(/Paused C:\\Users\\<user>\\app\.exe/)
    expect(text).not.toMatch(/Alice/)
  })
})

describe('backup', () => {
  it('a backup carries journal.json and a restore of it opens again (older shapes start empty)', async () => {
    const { buildBackup, parseBackup } = await import('../src/main/doctor/backup')
    const content = JSON.stringify({ version: 1, entries: [], compacted: 0 })
    const { text } = buildBackup({ files: [{ name: JOURNAL_FILE, content }], appVersion: '1.0.0', now: new Date('2026-10-14T20:00:00.000Z') })
    const env = parseBackup(text)
    expect(env.files.map((f) => f.name)).toEqual([JOURNAL_FILE])
  })
})
