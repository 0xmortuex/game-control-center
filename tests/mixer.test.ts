import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { i18nFor } from '../src/shared/i18n'
import { createDefaultMixerFile, groupSessions, mixerFileSchema, type MixerSession } from '../src/shared/mixer'
import type { MixerBackend, MixerSetRequest } from '../src/main/mixer/backend'
import { MixerService } from '../src/main/mixer/service'
import { MixerStore, parseMixerFile } from '../src/main/mixer/store'
import type { ChangeInput, ChangeRecorder } from '../src/main/restore/types'

const en = i18nFor('en')

class FakeBackend implements MixerBackend {
  sessions: MixerSession[] = []
  sets: { id: string; req: MixerSetRequest }[] = []
  failSets = false
  unsupported: string | null = null
  async check(): Promise<void> {
    if (this.unsupported) throw new Error(this.unsupported)
  }
  async list(): Promise<MixerSession[]> {
    if (this.unsupported) throw new Error(this.unsupported)
    return this.sessions.map((s) => ({ ...s }))
  }
  async set(id: string, req: MixerSetRequest): Promise<boolean> {
    if (this.failSets) throw new Error('Windows refused')
    const s = this.sessions.find((x) => x.id === id)
    if (!s) return false
    this.sets.push({ id, req })
    if (req.volume !== undefined) s.volume = req.volume
    if (req.muted !== undefined) s.muted = req.muted
    return true
  }
  add(exe: string, volume: number, muted = false, pid = 100): MixerSession {
    const s: MixerSession = { id: `{x}|${exe}|${pid}`, pid, exe, name: exe.replace('.exe', ''), volume, muted, state: 1, system: false }
    this.sessions.push(s)
    return s
  }
  remove(exe: string): void {
    this.sessions = this.sessions.filter((s) => s.exe !== exe)
  }
  get(exe: string): MixerSession {
    return this.sessions.find((s) => s.exe === exe) as MixerSession
  }
}

class Journal implements ChangeRecorder {
  lines: { id: string; c: ChangeInput; status: string; note?: string }[] = []
  begin(c: ChangeInput): string {
    const id = `j${this.lines.length + 1}`
    this.lines.push({ id, c, status: 'pending' })
    return id
  }
  applied(id: string, note?: string): void {
    const l = this.lines.find((x) => x.id === id)
    if (l) Object.assign(l, { status: 'applied', ...(note ? { note } : {}) })
  }
  failed(id: string, error: string): void {
    const l = this.lines.find((x) => x.id === id)
    if (l) Object.assign(l, { status: 'failed', note: error })
  }
  discard(): void {}
  reverted(source: string, target: string, o: { ok: boolean }): void {
    const l = [...this.lines].reverse().find((x) => x.c.target === target && x.status !== 'restored')
    if (l) l.status = o.ok ? 'restored' : 'restore-failed'
  }
  amended(_s: string, target: string, p: { what: string; after: string }): void {
    const l = [...this.lines].reverse().find((x) => x.c.target === target)
    if (l) Object.assign(l.c, p)
  }
}

let dir: string
let file: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-mixer-test-'))
  file = path.join(dir, 'mixer.json')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const timers = { setInterval: () => 1, clearInterval: () => undefined }
function make(backend: FakeBackend, journal?: Journal): MixerService {
  return new MixerService({ backend, store: MixerStore.open(file), ...(journal ? { recorder: journal } : {}), ownExe: 'game-control-center.exe', safeMode: false, timers, reportError: () => undefined })
}
const DISCORD_RULE = [
  { app: 'discord.exe', volume: 60 },
  { app: 'chrome.exe', mute: true }
]

describe('rules apply when the game starts and are put back exactly', () => {
  it('sets only the named apps and writes what they had before it changes anything', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 0.7312345)
    b.add('chrome.exe', 0.5, false, 101)
    b.add('spotify.exe', 0.9, false, 102)
    const svc = make(b)
    svc.saveRule('g1', DISCORD_RULE)
    await svc.gameStarted('g1', 'Arc Raiders')
    expect(b.get('discord.exe').volume).toBeCloseTo(0.6, 6)
    expect(b.get('chrome.exe').muted).toBe(true)
    expect(b.get('chrome.exe').volume).toBe(0.5) // volume untouched when the rule only mutes
    expect(b.get('spotify.exe').volume).toBe(0.9)
    expect(b.sets.map((s) => s.id).sort()).toEqual(['{x}|chrome.exe|101', '{x}|discord.exe|100'])
    const held = JSON.parse(fs.readFileSync(file, 'utf8')).held as { exe: string; volume: number; muted: boolean }[]
    expect(held.find((h) => h.exe === 'discord.exe')?.volume).toBe(0.7312345)
  })

  it('puts the exact earlier values back when the game exits', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 0.7312345)
    b.add('chrome.exe', 0.5, false, 101)
    const svc = make(b)
    svc.saveRule('g1', DISCORD_RULE)
    await svc.gameStarted('g1', 'Arc Raiders')
    expect(await svc.gameExited('g1')).toEqual([])
    expect(b.get('discord.exe').volume).toBe(0.7312345)
    expect(b.get('chrome.exe').muted).toBe(false)
    expect(MixerStore.open(file).get().held).toEqual([])
  })

  it('does nothing for a game without a rule, and nothing by default', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 0.7)
    const svc = make(b)
    await svc.gameStarted('g-none', 'Other')
    expect(b.sets).toEqual([])
    expect(fs.existsSync(file)).toBe(false)
    expect(await svc.gameExited('g-none')).toEqual([])
  })

  it('picks up an app that appears mid-game, and drops one that exits', async () => {
    const b = new FakeBackend()
    b.add('chrome.exe', 0.5, false, 101)
    const svc = make(b)
    svc.saveRule('g1', DISCORD_RULE)
    await svc.gameStarted('g1', 'Arc Raiders')
    // Discord was not running at game start; it opens later.
    b.add('discord.exe', 0.85)
    await svc.pollOnce()
    expect(b.get('discord.exe').volume).toBeCloseTo(0.6, 6)
    // Chrome closes during the game.
    b.remove('chrome.exe')
    await svc.pollOnce()
    expect(await svc.gameExited('g1')).toEqual([])
    expect(b.get('discord.exe').volume).toBe(0.85)
    expect(MixerStore.open(file).get().held).toEqual([])
  })

  it('a second poll does not fight a value the owner then moved by hand', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 0.9)
    const svc = make(b)
    svc.saveRule('g1', DISCORD_RULE)
    await svc.gameStarted('g1', 'G')
    await svc.setApp('discord.exe', { volume: 20 })
    await svc.pollOnce()
    expect(b.get('discord.exe').volume).toBeCloseTo(0.2, 6)
    // The owner's own value stays when the game ends; "Restore my volumes" is what puts the original back.
    await svc.gameExited('g1')
    expect(b.get('discord.exe').volume).toBeCloseTo(0.2, 6)
    const r = await svc.restoreAll()
    expect(r.restored).toBe(1)
    expect(b.get('discord.exe').volume).toBe(0.9)
    expect(MixerStore.open(file).get().held).toEqual([])
  })

  it('the last game started decides, and the first game\'s values come back when the last exits', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 1)
    const svc = make(b)
    svc.saveRule('a', [{ app: 'discord.exe', volume: 60 }])
    svc.saveRule('b', [{ app: 'discord.exe', volume: 20 }])
    await svc.gameStarted('a', 'A')
    await svc.gameStarted('b', 'B')
    expect(b.get('discord.exe').volume).toBeCloseTo(0.2, 6)
    await svc.gameExited('b')
    expect(b.get('discord.exe').volume).toBeCloseTo(0.6, 6)
    await svc.gameExited('a')
    expect(b.get('discord.exe').volume).toBe(1)
  })

  it('shutdown puts back what games changed', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 0.4)
    const svc = make(b)
    svc.saveRule('g1', DISCORD_RULE)
    await svc.gameStarted('g1', 'G')
    expect(await svc.shutdown()).toEqual([])
    expect(b.get('discord.exe').volume).toBe(0.4)
  })

  it('a failure to set raises and leaves no stale record', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 0.4)
    b.failSets = true
    const j = new Journal()
    const svc = make(b, j)
    svc.saveRule('g1', DISCORD_RULE)
    await expect(svc.gameStarted('g1', 'G')).rejects.toThrow(/Windows refused/)
    expect(MixerStore.open(file).get().held).toEqual([])
    expect(j.lines[0]?.status).toBe('failed')
  })
})

describe('crash recovery', () => {
  it('a new run puts back what a run that never exited had changed, once', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 0.7312345)
    b.add('chrome.exe', 0.25, false, 101)
    const j = new Journal()
    const first = make(b, j)
    first.saveRule('g1', DISCORD_RULE)
    await first.gameStarted('g1', 'Arc Raiders')
    expect(b.get('discord.exe').volume).toBeCloseTo(0.6, 6)
    // The app crashes here: no exit, no shutdown. A new process starts with the same files.
    const second = make(b, j)
    const note = await second.recoverOnStartup()
    expect(note).toMatch(/put back/)
    expect(b.get('discord.exe').volume).toBe(0.7312345)
    expect(b.get('chrome.exe').muted).toBe(false)
    expect(MixerStore.open(file).get().held).toEqual([])
    expect(MixerStore.open(file).get().games).toEqual({})
    expect(j.lines[0]?.status).toBe('restored')
    expect(await make(b, j).recoverOnStartup()).toBeNull()
  })

  it('an app that closed while the app was down is not an error', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 0.7)
    const first = make(b)
    first.saveRule('g1', DISCORD_RULE)
    await first.gameStarted('g1', 'G')
    b.remove('discord.exe')
    const note = await make(b).recoverOnStartup()
    expect(note).toMatch(/already closed/)
    expect(MixerStore.open(file).get().held).toEqual([])
  })

  it('keeps a hand-made change as it is (it stays until "Restore my volumes")', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 0.9)
    const first = make(b)
    first.saveRule('g1', DISCORD_RULE)
    await first.gameStarted('g1', 'G')
    await first.setApp('discord.exe', { volume: 10 })
    const second = make(b)
    await second.recoverOnStartup()
    expect(b.get('discord.exe').volume).toBeCloseTo(0.1, 6)
    expect(MixerStore.open(file).get().held).toHaveLength(1)
    expect(MixerStore.open(file).get().held[0]?.owners).toEqual(['manual'])
    await second.restoreAll()
    expect(b.get('discord.exe').volume).toBe(0.9)
  })

  it('a record that cannot be put back stays for the next try', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 0.9)
    const first = make(b)
    first.saveRule('g1', DISCORD_RULE)
    await first.gameStarted('g1', 'G')
    b.failSets = true
    await expect(make(b).recoverOnStartup()).rejects.toThrow(/Could not put back/)
    expect(MixerStore.open(file).get().held).toHaveLength(1)
    b.failSets = false
    await make(b).recoverOnStartup()
    expect(b.get('discord.exe').volume).toBe(0.9)
  })
})

describe('Restore my volumes, protection and honesty', () => {
  it('restores every changed app exactly and a running game\'s rule stays off until it exits', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 0.33)
    b.add('chrome.exe', 0.5, true, 101)
    const svc = make(b)
    svc.saveRule('g1', DISCORD_RULE)
    await svc.gameStarted('g1', 'G')
    const r = await svc.restoreAll()
    expect(r.restored).toBe(2)
    expect(b.get('discord.exe').volume).toBe(0.33)
    expect(b.get('chrome.exe').muted).toBe(true) // it was muted before: put back muted
    b.sets.length = 0
    await svc.pollOnce()
    expect(b.sets).toEqual([]) // not applied again while the game runs
    expect(await svc.gameExited('g1')).toEqual([])
  })

  it('never changes Windows system sounds, protected programs or its own app', async () => {
    const b = new FakeBackend()
    b.sessions.push({ id: 'sys', pid: 0, exe: '', name: '', volume: 1, muted: false, state: 0, system: true })
    b.add('audiodg.exe', 1, false, 5)
    b.add('game-control-center.exe', 1, false, 6)
    const svc = make(b)
    await expect(svc.setApp('audiodg.exe', { volume: 10 })).rejects.toThrow(/system process/)
    await expect(svc.setApp('game-control-center.exe', { volume: 10 })).rejects.toThrow(/Game Control Center itself/)
    await expect(svc.setApp('', { volume: 10 })).rejects.toThrow()
    expect(() => svc.saveRule('g', [{ app: 'svchost.exe', volume: 5 }])).toThrow(/system process/)
    expect(b.sets).toEqual([])
    const snap = await svc.snapshot()
    expect(snap.apps.every((a) => a.protectedReason !== null)).toBe(true)
  })

  it('says plainly when app volumes cannot work on this PC', async () => {
    const b = new FakeBackend()
    b.unsupported = 'No audio device is active.'
    const snap = await make(b).snapshot()
    expect(snap.supported).toBe(false)
    expect(snap.problem).toMatch(/not available on this PC: No audio device is active/)
  })

  it('refuses to change anything while mixer.json cannot be read, and leaves the file alone', async () => {
    fs.writeFileSync(file, '{ "version": 9, "rules": {} }')
    const b = new FakeBackend()
    b.add('discord.exe', 0.5)
    const store = MixerStore.open(file)
    expect(store.loadError).toMatch(/newer version/)
    const svc = new MixerService({ backend: b, store, ownExe: null, safeMode: false, timers })
    expect(() => svc.saveRule('g', [{ app: 'discord.exe', volume: 5 }])).toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe('{ "version": 9, "rules": {} }')
  })
})

describe('the history journal', () => {
  it('one line per game, written before the change, settled when put back', async () => {
    const b = new FakeBackend()
    b.add('discord.exe', 0.7)
    const j = new Journal()
    const svc = make(b, j)
    svc.saveRule('g1', DISCORD_RULE)
    await svc.gameStarted('g1', 'Arc Raiders')
    expect(j.lines).toHaveLength(1)
    expect(j.lines[0]?.c.source).toBe('mixer')
    expect(j.lines[0]?.c.target).toBe('App volumes for Arc Raiders')
    expect(j.lines[0]?.status).toBe('applied')
    expect(j.lines[0]?.c.before).toBe('discord 70%')
    b.add('chrome.exe', 0.5, false, 101)
    await svc.pollOnce()
    expect(j.lines).toHaveLength(1)
    expect(j.lines[0]?.c.after).toMatch(/chrome muted/)
    await svc.gameExited('g1')
    expect(j.lines[0]?.status).toBe('restored')
  })

  it('a slider moved by hand is a line that stays until restored', async () => {
    const b = new FakeBackend()
    b.add('spotify.exe', 0.9)
    const j = new Journal()
    const svc = make(b, j)
    await svc.setApp('spotify.exe', { volume: 30 })
    await svc.setApp('spotify.exe', { volume: 20 })
    expect(j.lines).toHaveLength(1)
    expect(j.lines[0]?.c.persistent).toBe(true)
    expect(j.lines[0]?.c.after).toMatch(/20%/)
    await svc.restoreAll()
    expect(j.lines[0]?.status).toBe('restored')
    expect(b.get('spotify.exe').volume).toBe(0.9)
  })
})

describe('the file', () => {
  it('is validated, bounded and versioned', () => {
    expect(mixerFileSchema.parse(createDefaultMixerFile()).version).toBe(1)
    expect(() => parseMixerFile({ version: 1, rules: { g: { entries: [{ app: 'a.exe' }] } }, held: [], games: {} })).toThrow(/volume, a mute/)
    expect(() => parseMixerFile({ version: 1, rules: { g: { entries: [{ app: '..\\x.exe', volume: 5 }] } }, held: [], games: {} })).toThrow()
    expect(() => parseMixerFile({ version: 1, rules: { g: { entries: [{ app: 'a.exe', volume: 101 }] } }, held: [], games: {} })).toThrow()
    expect(() => parseMixerFile({ version: 1, rules: {}, held: [], games: {}, extra: 1 })).toThrow()
    const many = Array.from({ length: 21 }, (_, i) => ({ app: `a${i}.exe`, volume: 5 }))
    expect(() => parseMixerFile({ version: 1, rules: { g: { entries: many } }, held: [], games: {} })).toThrow()
    expect(parseMixerFile({ version: 1, rules: { g: { entries: [{ app: 'Discord.EXE', volume: 5 }] } }, held: [] }).rules['g']?.entries[0]?.app).toBe('discord.exe')
  })

  it('groups the streams of one program into one row', () => {
    const rows = groupSessions(
      [
        { id: '1', pid: 1, exe: 'chrome.exe', name: 'Chrome', volume: 0.3, muted: false, state: 0, system: false },
        { id: '2', pid: 2, exe: 'chrome.exe', name: 'Chrome', volume: 0.8, muted: false, state: 1, system: false }
      ],
      new Set(['2']),
      null
    , en.t)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ exe: 'chrome.exe', volume: 80, playing: true, sessions: 2, changed: true })
  })
})
