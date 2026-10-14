/**
 * Undo through the owners, with fakes: the real boost2 service over an in-memory system, the real
 * start-up manager over a memory registry, the real display service over a memory display, the
 * real gamma controller over a memory ramp. The journal never writes a value itself.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AdvancedBoostService } from '../src/main/boost2/service'
import { DisplayService, MemoryDisplayBackend } from '../src/main/extras/display'
import { StartupService } from '../src/main/extras/startup'
import { sampleStartupRegistry } from '../src/main/extras/startup-real'
import { GammaController, type GammaRestoreFile } from '../src/main/gamma/controller'
import { ChangeJournal } from '../src/main/restore/journal'
import { boost2Owner, displayOwner, gammaOwner, startupOwner } from '../src/main/restore/owners'
import { RestoreService } from '../src/main/restore/service'
import { RAMP_LENGTH } from '../src/shared/gamma-curve'
import { FakeSystem, SCHEME } from './boost2-fakes'

const GAME = { id: 'shooter', name: 'Shooter', exe: 'Shooter.exe' }
const EXE = 'D:\\Games\\Shooter\\Shooter.exe'
let dir: string
let sys: FakeSystem

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-restore-undo-'))
  sys = new FakeSystem()
  sys.addProc({ pid: 200, name: 'Shooter.exe', path: EXE, priority: 'high' })
  sys.addProc({ pid: 300, name: 'chrome.exe', priority: 'normal' })
  sys.registry.set('gameDvrEnabled|', 1)
  sys.registry.set('autoGameMode|', 0)
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

interface Rig {
  journal: ChangeJournal
  restore: RestoreService
  boost: AdvancedBoostService
  clock: { t: number }
}

function rig(): Rig {
  const clock = { t: Date.parse('2026-10-14T20:00:00.000Z') }
  const now = (): Date => new Date((clock.t += 1000))
  let n = 0
  const journal = new ChangeJournal({
    filePath: path.join(dir, 'journal.json'),
    now,
    newId: () => `j-${n++}`,
    context: () => restore.context(),
    onProblem: (l) => {
      throw new Error(l)
    }
  })
  const restore: RestoreService = new RestoreService({ journal, now, safeMode: true, log: () => undefined })
  const boost = new AdvancedBoostService({
    dataDir: dir,
    ops: sys.ops(),
    reader: sys.reader(),
    games: () => [GAME],
    ownPids: new Set([999]),
    runningPids: () => [200],
    helperConnected: () => true,
    changed: () => undefined,
    recorder: journal
  })
  restore.register(boost2Owner(boost))
  return { journal, restore, boost, clock }
}

async function applyBoost(r: Rig): Promise<void> {
  r.boost.setConfig('shooter', { tweaks: ['capture.gameDvrOff', 'capture.gameModeOn', 'power.minProcessor'] })
  await r.boost.apply('shooter')
}

describe('undo one change through the owner', () => {
  it('puts the value back through the boost restore function and takes it off the boost record', async () => {
    const r = rig()
    r.restore.gameStarted({ id: 'shooter', name: 'Shooter' })
    await applyBoost(r)
    expect(sys.registry.get('gameDvrEnabled|')).toBe(0)
    const entries = r.journal.entries()
    expect(entries.length).toBeGreaterThanOrEqual(3)
    expect(entries.every((e) => e.status === 'applied' && e.sessionId !== undefined)).toBe(true)
    const dvr = entries.find((e) => e.target.includes('GameDVR_Enabled') || e.target.includes('gameDvrEnabled') || e.what.toLowerCase().includes('game dvr'))
    expect(dvr).toBeDefined()
    const out = await r.restore.undoOne((dvr as { id: string }).id)
    expect(out.result).toBe('restored')
    expect(sys.registry.get('gameDvrEnabled|')).toBe(1)
    expect(r.journal.find((dvr as { id: string }).id)?.status).toBe('restored')
    // the boost's own record no longer lists it, so its later restore cannot clobber a newer value
    expect(r.boost.hasItem(0, { kind: 'registry', target: 'gameDvrEnabled', valueName: null, data: 0 })).toBe(false)
    // the rest is still on
    expect(sys.registry.get('autoGameMode|')).toBe(1)
  })

  it('the boost\'s own full restore (game exit) settles every entry without the journal asking', async () => {
    const r = rig()
    await applyBoost(r)
    await r.boost.restoreNow()
    expect(r.journal.entries().every((e) => e.status === 'restored')).toBe(true)
    expect(sys.registry.get('gameDvrEnabled|')).toBe(1)
  })
})

describe('refusing when the value drifted', () => {
  it('says what it is now and does not touch it; "restore anyway" does', async () => {
    const r = rig()
    await applyBoost(r)
    const id = (r.journal.entries().find((e) => e.target.includes('power setting'))?.id) as string
    expect(id).toBeDefined()
    sys.power.set(`${SCHEME}|minProcessorState`, 50) // someone else changed it
    const out = await r.restore.undoOne(id)
    expect(out.result).toBe('refused')
    expect(out.reason).toMatch(/not "100%" that the app set|something else changed it/)
    expect(out.state).toMatchObject({ before: '5%', after: '100%', stillApplied: false, alreadyBack: false })
    expect(sys.power.get(`${SCHEME}|minProcessorState`)).toBe(50)
    expect(r.journal.find(id)?.status).toBe('applied')
    const forced = await r.restore.undoOne(id, { force: true })
    expect(forced.result).toBe('restored')
    expect(sys.power.get(`${SCHEME}|minProcessorState`)).toBe(5)
  })

  it('a value that is already as it was is marked restored without writing anything', async () => {
    const r = rig()
    await applyBoost(r)
    const id = (r.journal.entries().find((e) => e.target.includes('power setting'))?.id) as string
    sys.power.set(`${SCHEME}|minProcessorState`, 5)
    const writes = sys.log.length
    const out = await r.restore.undoOne(id)
    expect(out.result).toBe('already-back')
    expect(sys.log.slice(writes).filter((l) => l.startsWith('setPower'))).toEqual([])
    expect(r.journal.find(id)?.status).toBe('restored')
  })
})

describe('a batch with a failure', () => {
  it('restores the rest, reports the one that failed, and lets it be tried again', async () => {
    const r = rig()
    await applyBoost(r)
    const ids = r.journal.entries().map((e) => e.id)
    let failPower = true
    sys.failOn = (op) => failPower && op.startsWith('setPower')
    const batch = await r.restore.undoMany(ids)
    expect(batch.failed).toBe(1)
    expect(batch.restored).toBe(ids.length - 1)
    const failed = r.journal.entries().find((e) => e.status === 'failed')
    expect(failed).toMatchObject({ failedAt: 'restore', target: expect.stringContaining('power setting') })
    expect(failed?.note).toMatch(/injected failure/)
    expect(sys.registry.get('gameDvrEnabled|')).toBe(1)
    expect(sys.power.get(`${SCHEME}|minProcessorState`)).toBe(100)
    // later the helper is back: the failed one is undoable again
    failPower = false
    const again = await r.restore.undoOne((failed as { id: string }).id)
    expect(again.result).toBe('restored')
    expect(sys.power.get(`${SCHEME}|minProcessorState`)).toBe(5)
  })
})

describe('Put my PC back', () => {
  it('previews what will be restored, what changed since and what cannot be undone, then restores only the safe ones', async () => {
    const r = rig()
    await applyBoost(r)
    r.journal.settle(r.journal.begin({ source: 'boost', what: 'Closed Spotify.exe', target: 'Spotify.exe closed', before: 'running', after: 'closed', reversible: 'no', persistent: true, note: 'The app cannot reopen it for you.' }), { status: 'persistent' })
    sys.registry.set('autoGameMode|', 7) // changed since
    const preview = await r.restore.previewPutBack()
    expect(preview.cannot).toBe(1)
    expect(preview.changedSince).toBe(1)
    expect(preview.willRestore).toBe(r.journal.entries().length - 2)
    expect(preview.items.find((i) => i.verdict === 'cannot-undo')?.what).toBe('Closed Spotify.exe')
    const done = await r.restore.putBack()
    expect(done.failed).toBe(0)
    expect(sys.registry.get('gameDvrEnabled|')).toBe(1)
    expect(sys.registry.get('autoGameMode|')).toBe(7) // left alone
    expect(sys.power.get(`${SCHEME}|minProcessorState`)).toBe(5)
    const left = r.journal.entries().filter((e) => e.status !== 'restored')
    expect(left).toHaveLength(2)
    expect(left.map((e) => e.what)).toContain('Closed Spotify.exe')
    expect(left.some((e) => e.target.includes('AutoGameModeEnabled'))).toBe(true)
  })

  it('an entry with reversible "no" is refused with the reason, never attempted', async () => {
    const r = rig()
    const id = r.journal.begin({ source: 'boost', what: 'Closed Spotify.exe', target: 'Spotify.exe closed', before: 'running', after: 'closed', reversible: 'no', note: 'Start it yourself.' })
    r.journal.applied(id)
    const out = await r.restore.undoOne(id)
    expect(out).toMatchObject({ result: 'cannot', reason: 'Start it yourself.' })
  })
})

describe('a crash between the change and the journal write', () => {
  it('the line exists before the change; at the next start the owner\'s record settles it', async () => {
    const r = rig()
    // The app died after the change was made but before it wrote "applied": only the line written
    // BEFORE the change reaches the file, exactly as a crash leaves it.
    const dying = new AdvancedBoostService({
      dataDir: dir,
      ops: sys.ops(),
      reader: sys.reader(),
      games: () => [GAME],
      ownPids: new Set([999]),
      runningPids: () => [200],
      helperConnected: () => true,
      changed: () => undefined,
      recorder: { begin: (c) => r.journal.begin(c), applied: () => undefined, failed: () => undefined, discard: () => undefined, reverted: () => undefined, amended: () => undefined }
    })
    dying.setConfig('shooter', { tweaks: ['capture.gameDvrOff'] })
    await dying.apply('shooter')
    expect(r.journal.entries().some((e) => e.status === 'pending')).toBe(true)
    expect(sys.registry.get('gameDvrEnabled|')).toBe(0) // the change really happened

    // Next start: a new journal over the same file; the boost reads its own record from disk.
    const restart = rig2(dir)
    const notes = await restart.restore.resolvePending()
    expect(restart.journal.entries().filter((e) => e.status === 'pending')).toEqual([])
    expect(restart.journal.entries().some((e) => e.status === 'applied')).toBe(true)
    expect(notes.join('\n')).toMatch(/still applied/)
  })

  it('pending and the value is still as before and no record: the change never happened', async () => {
    const r = rig()
    const id = r.journal.begin({
      source: 'boost2',
      what: 'Turned Game DVR off',
      target: 'registry HKCU\\System\\GameConfigStore\\GameDVR_Enabled',
      before: '1',
      after: '0',
      reversible: 'yes',
      ref: { seq: 0, spec: { kind: 'registry', target: 'gameDvrEnabled', valueName: null, data: 0 } }
    })
    const notes = await r.restore.resolvePending()
    expect(r.journal.find(id)).toMatchObject({ status: 'failed', failedAt: 'apply' })
    expect(r.journal.find(id)?.note).toMatch(/stopped before this change was made/)
    expect(notes).toEqual([])
  })
})

function rig2(sameDir: string): Rig {
  const clock = { t: Date.parse('2026-10-15T08:00:00.000Z') }
  const now = (): Date => new Date((clock.t += 1000))
  let n = 100
  const journal = new ChangeJournal({ filePath: path.join(sameDir, 'journal.json'), now, newId: () => `k-${n++}`, context: () => null, onProblem: (l) => { throw new Error(l) } })
  const restore = new RestoreService({ journal, now, safeMode: true, log: () => undefined })
  const boost = new AdvancedBoostService({
    dataDir: sameDir,
    ops: sys.ops(),
    reader: sys.reader(),
    games: () => [GAME],
    ownPids: new Set([999]),
    runningPids: () => [200],
    helperConnected: () => true,
    changed: () => undefined,
    recorder: journal
  })
  restore.register(boost2Owner(boost))
  return { journal, restore, boost, clock }
}

describe('the other owners', () => {
  const newJournal = (file: string): { journal: ChangeJournal; restore: RestoreService } => {
    let n = 0
    const journal = new ChangeJournal({ filePath: file, now: () => new Date('2026-10-14T20:00:00.000Z'), newId: () => `o-${n++}`, context: () => null, onProblem: (l) => { throw new Error(l) } })
    return { journal, restore: new RestoreService({ journal, now: () => new Date('2026-10-14T20:05:00.000Z'), safeMode: true, log: () => undefined }) }
  }

  it('start-up: a toggle is persistent, undone through the manager, and an undo from its own page settles the line too', async () => {
    const { journal, restore } = newJournal(path.join(dir, 'journal.json'))
    const registry = sampleStartupRegistry()
    let c = 0
    const startup = new StartupService({
      filePath: path.join(dir, 'startup.json'),
      safeMode: true,
      registry,
      now: () => new Date('2026-10-14T20:00:00.000Z'),
      newId: () => `c-${c++}`,
      self: { names: ['Game Control Center'], exePath: 'C:\\x\\gcc.exe' },
      log: () => undefined,
      recorder: journal
    })
    restore.register(startupOwner(startup))
    await startup.setEnabled('hkcu-run:Discord', false)
    const [e] = journal.entries()
    expect(e).toMatchObject({ source: 'startup', status: 'persistent', before: 'on', after: 'off', reversible: 'yes' })
    expect((await restore.inspect((e as { id: string }).id)).stillApplied).toBe(true)
    const out = await restore.undoOne((e as { id: string }).id)
    expect(out.result).toBe('restored')
    expect(await startup.stateOf('hkcu-run:Discord')).toBe('on')

    // again, but undone from the Start-up page's own undo list
    await startup.setEnabled('hkcu-run:Discord', false)
    const change = (await startup.list()).changes.find((x) => !x.undone)
    await startup.undo((change as { id: string }).id)
    expect(journal.entries().map((x) => x.status)).toEqual(['restored', 'restored'])
  })

  it('start-up: refuses when the entry was turned back on by someone else', async () => {
    const { journal, restore } = newJournal(path.join(dir, 'journal.json'))
    const registry = sampleStartupRegistry()
    const startup = new StartupService({
      filePath: path.join(dir, 'startup.json'),
      safeMode: true,
      registry,
      now: () => new Date('2026-10-14T20:00:00.000Z'),
      newId: () => 'c-1',
      self: { names: [], exePath: 'x' },
      log: () => undefined,
      recorder: journal
    })
    restore.register(startupOwner(startup))
    await startup.setEnabled('hkcu-run:Discord', false)
    // Task Manager turns it back on: the "disabled" bytes are replaced
    await registry.writeApproved('hkcu-run', 'Discord', Uint8Array.from([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))
    const id = (journal.entries()[0] as { id: string }).id
    // now "on" equals before, so it is simply already back
    expect((await restore.undoOne(id)).result).toBe('already-back')
  })

  it('display: changed at game start, settled by the display\'s own restore at exit, and undoable on its own', async () => {
    const { journal, restore } = newJournal(path.join(dir, 'journal.json'))
    const backend = new MemoryDisplayBackend()
    const display = new DisplayService({ filePath: path.join(dir, 'display.json'), safeMode: true, backend, log: () => undefined, recorder: journal })
    restore.register(displayOwner(display))
    display.setGameHz('cs2', 144)
    display.gameStarted({ id: 'cs2', name: 'Counter-Strike 2' })
    expect(journal.entries()[0]).toMatchObject({ source: 'display', before: '60 Hz', after: '144 Hz', status: 'applied' })
    display.gameExited({ id: 'cs2', name: 'Counter-Strike 2' })
    expect(journal.entries()[0]?.status).toBe('restored')

    display.gameStarted({ id: 'cs2', name: 'Counter-Strike 2' })
    const id = (journal.entries()[1] as { id: string }).id
    const out = await restore.undoOne(id)
    expect(out.result).toBe('restored')
    expect(backend.current().refreshHz).toBe(60)
  })

  it('gamma: the first preset is journalled, a second one amends it, and Off settles it', async () => {
    const { journal, restore } = newJournal(path.join(dir, 'journal.json'))
    let stored: GammaRestoreFile | null = null
    let ramp: Uint16Array<ArrayBuffer> = new Uint16Array(RAMP_LENGTH).map((_, i) => i * 10)
    const gamma = new GammaController(
      { read: () => ramp, write: (x) => void (ramp = Uint16Array.from(x)) },
      { load: () => stored, save: (d) => void (stored = d), clear: () => void (stored = null) },
      () => new Date('2026-10-14T20:00:00.000Z'),
      journal
    )
    restore.register(gammaOwner({ active: () => gamma.getStatus().active, off: () => gamma.restore(), hasRestoreFile: () => stored !== null }))
    const settings = { brightness: 50, contrast: 50, gamma: 1.2, red: 100, green: 100, blue: 100 } as never
    gamma.apply('light', settings)
    gamma.apply('strong', settings)
    expect(journal.entries()).toHaveLength(1)
    expect(journal.entries()[0]).toMatchObject({ source: 'gamma', after: 'strong', status: 'applied' })
    const out = await restore.undoOne((journal.entries()[0] as { id: string }).id)
    expect(out.result).toBe('restored')
    expect(gamma.getStatus().active).toBe('off')
  })
})

describe('sessions', () => {
  it('changes made while a game runs carry that game\'s session, and the session ends with the game', () => {
    const { restore, journal } = rig()
    expect(restore.context()).toBeNull()
    restore.gameStarted({ id: 'a', name: 'Arc Raiders' })
    const id = journal.begin({ source: 'dns', what: 'x', target: 'x', before: 'a', after: 'b', reversible: 'yes' })
    expect(journal.find(id)?.gameName).toBe('Arc Raiders')
    restore.gameExited({ id: 'a' })
    expect(restore.context()).toBeNull()
  })
})
