/**
 * The mixer's rules and its restore journal. Everything system-facing is behind `MixerBackend`, so
 * the tests drive all of this with a fake one.
 *
 * What it promises:
 *  - Nothing happens by itself. A game's volumes are changed only when the owner made a rule for it,
 *    and only the programs named in that rule.
 *  - Before any session is changed, what it had (volume and mute, exactly) is written into mixer.json
 *    (`held`). It is put back when the game exits, when the app quits, by "Restore my volumes", or at
 *    the next start after a crash.
 *  - An app that was not running when the game started is picked up when it appears (and put back
 *    with the rest); an app that exits is simply dropped from the record.
 *  - The system master volume, a device's default and the protected system sessions are never touched.
 *  - A volume the owner moved by hand stays where they left it when the game ends; "Restore my
 *    volumes" is the one button that undoes those too.
 */
import { describeEntries, groupSessions, isProtectedExe, MIXER_MAX_HELD, percentOf, mixerRuleSchema, type MixerHeld, type MixerRule, type MixerRuleEntry, type MixerSession, type MixerSnapshot } from '../../shared/mixer'
import type { ChangeRecorder } from '../restore/types'
import type { MixerBackend } from './backend'
import type { MixerStore } from './store'
import { t } from '../i18n'

export interface MixerTimers {
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export interface MixerServiceDeps {
  backend: MixerBackend
  store: MixerStore
  recorder?: ChangeRecorder
  /** The program file name of this app itself (its own sounds are never changed here). */
  ownExe: string | null
  safeMode: boolean
  now?: () => Date
  pollMs?: number
  timers?: MixerTimers
  log?: (line: string) => void
  reportError?: (message: string) => void
}

export interface MixerRestoreResult {
  restored: number
  /** Apps that had already exited: nothing to put back. */
  gone: number
  problems: string[]
}

const GAME = 'game:'
const MANUAL = 'manual'
const clip = (s: string, n = 380): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`)
const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const nameOf = (s: { name: string; exe: string }): string => (s.name !== '' ? s.name : s.exe)
const valueText = (volume: number, muted: boolean): string => `${percentOf(volume)}%${muted ? ', muted' : ''}`

interface ActiveGame {
  id: string
  name: string
}

export class MixerService {
  private active: ActiveGame[] = []
  /** Games whose rule the owner put back by hand while they run: not applied again until the game exits. */
  private readonly suspended = new Set<string>()
  /** The journal line of each game's change, and of each hand-moved program. */
  private readonly gameJournal = new Map<string, string>()
  private readonly manualJournal = new Map<string, string>()
  /** What was applied for a game so far, for its journal line. */
  private readonly appliedText = new Map<string, { before: string[]; after: string[] }>()
  private chain: Promise<unknown> = Promise.resolve()
  private poll: unknown = null
  private polling = false
  private lastPollProblem = ''

  constructor(private readonly d: MixerServiceDeps) {}

  // ---- reading ----------------------------------------------------------------------------------------

  async snapshot(): Promise<MixerSnapshot> {
    const f = this.d.store.get()
    const base = {
      rules: f.rules,
      activeGames: this.active.map((g) => g.name),
      changedCount: f.held.length,
      safeMode: this.d.safeMode
    }
    if (this.d.store.loadError) {
      return { ...base, supported: true, problem: t('audio.mixer.err.storeProblem', { error: this.d.store.loadError }), apps: [] }
    }
    try {
      const sessions = await this.d.backend.list()
      const apps = groupSessions(sessions, new Set(f.held.map((h) => h.id)), this.d.ownExe, t)
      return { ...base, supported: true, problem: null, apps }
    } catch (err) {
      return { ...base, supported: false, problem: t('audio.mixer.err.unavailable', { error: msg(err) }), apps: [] }
    }
  }

  // ---- rules --------------------------------------------------------------------------------------------

  saveRule(gameId: string, entries: readonly MixerRuleEntry[] | null): void {
    this.d.store.update((f) => {
      const rules = Object.fromEntries(Object.entries(f.rules).filter(([id]) => id !== gameId))
      if (entries !== null && entries.length > 0) {
        const rule: MixerRule = mixerRuleSchema.parse({ entries })
        for (const e of rule.entries) {
          const p = isProtectedExe(e.app, this.d.ownExe, t)
          if (p.protected) throw new Error(t('audio.mixer.err.protectedEntry', { app: e.app, reason: p.reason ?? t('audio.mixer.err.neverChanged') }))
        }
        rules[gameId] = rule
      }
      return { ...f, rules }
    })
  }

  // ---- hand-moved sliders ------------------------------------------------------------------------------------

  /** The owner moved a slider or pressed Mute for one program. Applies to all of its sessions. */
  setApp(exe: string, change: { volume?: number | undefined; muted?: boolean | undefined }): Promise<MixerSnapshot> {
    return this.enqueue(async () => {
      const key = exe.toLowerCase()
      const p = isProtectedExe(key, this.d.ownExe, t)
      if (p.protected) throw new Error(p.reason ?? t('audio.mixer.err.thatNeverChanged'))
      if (change.volume === undefined && change.muted === undefined) throw new Error(t('audio.mixer.err.nothingToChange'))
      if (change.volume !== undefined && !(change.volume >= 0 && change.volume <= 100)) throw new Error('A volume is 0 to 100.')
      const sessions = (await this.d.backend.list()).filter((s) => !s.system && s.exe === key)
      if (sessions.length === 0) throw new Error(t('audio.mixer.err.notPlaying'))
      const name = nameOf(sessions[0] as MixerSession)
      const target = `App volume: ${key}`
      const before = sessions.map((s) => valueText(s.volume, s.muted)).join(' / ')
      const afterText = describeEntries([{ name, ...(change.volume !== undefined ? { volume: Math.round(change.volume) } : {}), ...(change.muted !== undefined ? { mute: change.muted } : {}) }])
      let journalId = this.manualJournal.get(key) ?? ''
      let created = false
      if (this.d.recorder && journalId === '') {
        journalId = this.d.recorder.begin({
          source: 'mixer',
          what: clip(`Changed the volume of ${name} by hand: ${afterText}`),
          target,
          before: clip(`${name} ${before}`),
          after: clip(afterText),
          reversible: 'yes',
          persistent: true,
          ref: { kind: 'manual', exe: key }
        })
        created = journalId !== ''
        if (created) this.manualJournal.set(key, journalId)
      } else if (this.d.recorder) {
        this.d.recorder.amended('mixer', target, { what: clip(`Changed the volume of ${name} by hand: ${afterText}`), after: clip(afterText) })
      }
      let changed = 0
      const problems: string[] = []
      for (const s of sessions) {
        this.hold(s, MANUAL)
        try {
          const found = await this.d.backend.set(s.id, { ...(change.volume !== undefined ? { volume: change.volume / 100 } : {}), ...(change.muted !== undefined ? { muted: change.muted } : {}) })
          if (found) changed++
          else this.release(s.id, MANUAL)
        } catch (err) {
          problems.push(msg(err))
          this.release(s.id, MANUAL)
        }
      }
      if (created) {
        if (changed === 0) {
          this.d.recorder?.failed(journalId, problems[0] ?? 'The program was gone before the change.')
          this.manualJournal.delete(key)
        } else this.d.recorder?.applied(journalId)
      }
      if (changed === 0 && problems.length > 0) throw new Error(t('audio.mixer.err.couldNotChange', { name, error: String(problems[0]) }))
      return this.snapshot()
    })
  }

  // ---- games ----------------------------------------------------------------------------------------------------

  /** A game started: apply its rule, if the owner made one. Raises when the change could not be made. */
  gameStarted(gameId: string, gameName: string): Promise<void> {
    return this.enqueue(async () => {
      const rule = this.d.store.get().rules[gameId]
      if (!rule || rule.entries.length === 0) return
      if (this.d.store.loadError) throw new Error(t('audio.mixer.err.notChanged', { error: this.d.store.loadError }))
      this.active = [...this.active.filter((g) => g.id !== gameId), { id: gameId, name: gameName }]
      this.suspended.delete(gameId)
      this.d.store.update((f) => ({ ...f, games: { ...f.games, [gameId]: gameName } }))
      // Polling starts first: a program that is not running yet is picked up when it appears.
      this.startPolling()
      // When nothing could be applied this raises; what was applied is put back by the exit path.
      await this.reconcile()
    })
  }

  /** Returns what could not be put back (empty when all is well). */
  gameExited(gameId: string): Promise<string[]> {
    return this.enqueue(async () => {
      if (!this.active.some((g) => g.id === gameId)) return []
      const game = this.active.find((g) => g.id === gameId) as ActiveGame
      this.active = this.active.filter((g) => g.id !== gameId)
      this.suspended.delete(gameId)
      if (this.active.length === 0) this.stopPolling()
      const r = await this.releaseOwner(`${GAME}${gameId}`)
      this.settleGameJournal(game, r)
      this.forgetGameName(gameId)
      return r.problems
    })
  }

  /** The app is closing: put back what games changed. Hand-moved sliders stay (they are the owner's own choice). */
  async shutdown(): Promise<string[]> {
    const problems: string[] = []
    for (const g of [...this.active].reverse()) problems.push(...(await this.gameExited(g.id)))
    this.stopPolling()
    return problems
  }

  /**
   * At start: a game's volumes were still changed when the app ended. Put them back from the record.
   * A program whose volume the owner also moved by hand keeps that value (the hand-made record stays).
   */
  recoverOnStartup(): Promise<string | null> {
    return this.enqueue(async () => {
      const f = this.d.store.get()
      const gameHeld = f.held.filter((h) => h.owners.some((o) => o.startsWith(GAME)))
      if (gameHeld.length === 0) return null
      const owners = new Set(gameHeld.flatMap((h) => h.owners.filter((o) => o.startsWith(GAME))))
      let restored = 0
      let gone = 0
      const problems: string[] = []
      for (const owner of owners) {
        const r = await this.releaseOwner(owner, false)
        restored += r.restored
        gone += r.gone
        problems.push(...r.problems)
        const id = owner.slice(GAME.length)
        const name = f.games[id] ?? id
        this.d.recorder?.reverted('mixer', `App volumes for ${name}`, problems.length === 0 ? { ok: true, note: 'Put back at the next start.' } : { ok: false, error: problems.join('; ') })
        this.forgetGameName(id)
      }
      if (problems.length > 0) throw new Error(t('audio.mixer.err.recover', { problems: problems.join('; ') }))
      return gone > 0 ? t('audio.mixer.recoveredGone', { count: restored, gone: String(gone) }) : t('audio.mixer.recovered', { count: restored })
    })
  }

  // ---- "Restore my volumes" -----------------------------------------------------------------------------------------

  /** Put every program this app changed back to what it had. The rules of games running now stay off until that game ends. */
  restoreAll(): Promise<MixerRestoreResult> {
    return this.enqueue(async () => {
      const held = [...this.d.store.get().held]
      const result: MixerRestoreResult = { restored: 0, gone: 0, problems: [] }
      for (const g of this.active) this.suspended.add(g.id)
      for (const h of held) await this.putBack(h, result)
      // The journal lines are settled whether or not each program was still there.
      for (const [exe] of [...this.manualJournal]) this.d.recorder?.reverted('mixer', `App volume: ${exe}`, result.problems.length === 0 ? { ok: true } : { ok: false, error: result.problems.join('; ') })
      this.manualJournal.clear()
      for (const g of this.active) {
        if (this.gameJournal.has(g.id)) this.d.recorder?.reverted('mixer', `App volumes for ${g.name}`, result.problems.length === 0 ? { ok: true } : { ok: false, error: result.problems.join('; ') })
      }
      this.gameJournal.clear()
      this.appliedText.clear()
      return result
    })
  }

  /** The restore history asks to undo one line: a game's rule, or one program changed by hand. */
  undoRef(ref: { kind: 'game'; id: string } | { kind: 'manual'; exe: string }): Promise<void> {
    return this.enqueue(async () => {
      if (ref.kind === 'game') {
        this.suspended.add(ref.id)
        const r = await this.releaseOwner(`${GAME}${ref.id}`)
        if (r.problems.length > 0) throw new Error(r.problems.join('; '))
        this.gameJournal.delete(ref.id)
        this.appliedText.delete(ref.id)
        return
      }
      const r = await this.releaseOwner(MANUAL, true, ref.exe)
      if (r.problems.length > 0) throw new Error(r.problems.join('; '))
      this.manualJournal.delete(ref.exe)
    })
  }

  /** Is anything still changed for this owner (what the history compares against). */
  isChanged(ref: { kind: 'game'; id: string } | { kind: 'manual'; exe: string }): boolean {
    const f = this.d.store.get()
    if (ref.kind === 'game') return f.held.some((h) => h.owners.includes(`${GAME}${ref.id}`))
    return f.held.some((h) => h.exe === ref.exe && h.owners.includes(MANUAL))
  }

  // ---- the apply / put-back machinery ---------------------------------------------------------------------------------

  /** Apply every active game's rule to the sessions that exist now and are not yet held for it. */
  private async reconcile(): Promise<void> {
    const sessions = await this.d.backend.list()
    const problems: string[] = []
    let applied = 0
    for (const game of this.active) {
      if (this.suspended.has(game.id)) continue
      const rule = this.d.store.get().rules[game.id]
      if (!rule) continue
      const owner = `${GAME}${game.id}`
      const items: { s: MixerSession; e: MixerRuleEntry }[] = []
      for (const e of rule.entries) {
        for (const s of sessions) {
          if (s.system || s.exe !== e.app) continue
          if (isProtectedExe(s.exe, this.d.ownExe, t).protected) continue
          const held = this.d.store.get().held.find((h) => h.id === s.id)
          if (held?.owners.includes(owner)) continue
          items.push({ s, e })
        }
      }
      if (items.length === 0) continue
      const created = this.journalGame(game, items)
      let did = 0
      for (const { s, e } of items) {
        this.hold(s, owner)
        try {
          const found = await this.d.backend.set(s.id, { ...(e.volume !== undefined ? { volume: e.volume / 100 } : {}), ...(e.mute !== undefined ? { muted: e.mute } : {}) })
          if (found) {
            did++
            const texts = this.appliedText.get(game.id) as { before: string[]; after: string[] }
            if (!texts.before.some((b) => b.startsWith(`${nameOf(s)} `))) texts.before.push(`${nameOf(s)} ${valueText(s.volume, s.muted)}`)
            texts.after.push(describeEntries([{ name: nameOf(s), ...(e.volume !== undefined ? { volume: e.volume } : {}), ...(e.mute !== undefined ? { mute: e.mute } : {}) }]))
          } else this.release(s.id, owner)
        } catch (err) {
          problems.push(`${nameOf(s)}: ${msg(err)}`)
          this.release(s.id, owner)
        }
      }
      applied += did
      this.finishGameJournal(game, did, problems, created)
    }
    if (problems.length > 0 && applied === 0) throw new Error(t('audio.mixer.err.ruleFailed', { problems: problems.join('; ') }))
    if (problems.length > 0) this.d.reportError?.(t('audio.mixer.err.someFailed', { problems: problems.join('; ') }))
  }

  /** Writes the journal line before the first change for this game; true when it was written now. */
  private journalGame(game: ActiveGame, items: { s: MixerSession; e: MixerRuleEntry }[]): boolean {
    if (!this.appliedText.has(game.id)) this.appliedText.set(game.id, { before: [], after: [] })
    if (!this.d.recorder) return false
    const target = `App volumes for ${game.name}`
    const existing = this.gameJournal.get(game.id)
    if (existing === undefined) {
      const after = describeEntries(items.map(({ s, e }) => ({ name: nameOf(s), ...(e.volume !== undefined ? { volume: e.volume } : {}), ...(e.mute !== undefined ? { mute: e.mute } : {}) })))
      const id = this.d.recorder.begin({
        source: 'mixer',
        what: clip(`App volumes for ${game.name}: ${after}`),
        target,
        before: clip(items.map(({ s }) => `${nameOf(s)} ${valueText(s.volume, s.muted)}`).join('; ')),
        after: clip(after),
        reversible: 'yes',
        ref: { kind: 'game', id: game.id }
      })
      if (id !== '') this.gameJournal.set(game.id, id)
      return id !== ''
    }
    return false
  }

  private finishGameJournal(game: ActiveGame, did: number, problems: string[], created: boolean): void {
    const id = this.gameJournal.get(game.id)
    if (!this.d.recorder || id === undefined || (did === 0 && !created)) return
    const texts = this.appliedText.get(game.id)
    if (did === 0) {
      this.d.recorder.failed(id, problems[0] ?? 'None of the programs was making sound.')
      this.gameJournal.delete(game.id)
      return
    }
    if (texts) {
      this.d.recorder.amended('mixer', `App volumes for ${game.name}`, {
        what: clip(`App volumes for ${game.name}: ${texts.after.join('; ')}`),
        after: clip(texts.after.join('; '))
      })
    }
    if (created) this.d.recorder.applied(id, problems.length > 0 ? clip(`Some could not be set: ${problems.join('; ')}`, 500) : undefined)
  }

  private settleGameJournal(game: ActiveGame, r: MixerRestoreResult): void {
    if (this.gameJournal.has(game.id)) {
      this.d.recorder?.reverted('mixer', `App volumes for ${game.name}`, r.problems.length === 0 ? { ok: true } : { ok: false, error: r.problems.join('; ') })
    }
    this.gameJournal.delete(game.id)
    this.appliedText.delete(game.id)
  }

  private forgetGameName(gameId: string): void {
    const f = this.d.store.get()
    if (f.games[gameId] === undefined) return
    if (f.held.some((h) => h.owners.includes(`${GAME}${gameId}`))) return
    this.d.store.update((x) => {
      return { ...x, games: Object.fromEntries(Object.entries(x.games).filter(([id]) => id !== gameId)) }
    })
  }

  /** Write down what this session has (once) and add the owner. Written BEFORE the session is changed. */
  private hold(s: MixerSession, owner: string): void {
    this.d.store.update((f) => {
      const held = [...f.held]
      const i = held.findIndex((h) => h.id === s.id)
      if (i >= 0) {
        const h = held[i] as MixerHeld
        if (!h.owners.includes(owner)) held[i] = { ...h, owners: [...h.owners, owner] }
        return { ...f, held }
      }
      let list = held
      if (list.length >= MIXER_MAX_HELD) throw new Error(t('audio.mixer.err.tooMany', { max: String(MIXER_MAX_HELD) }))
      list = [...list, { id: s.id, exe: s.exe, name: nameOf(s).slice(0, 120), volume: s.volume, muted: s.muted, owners: [owner], at: (this.d.now?.() ?? new Date()).toISOString() }]
      return { ...f, held: list }
    })
  }

  /** Drop an owner from a record after a failed or vanished change; nothing was changed, so nothing is put back. */
  private release(id: string, owner: string): void {
    this.d.store.update((f) => ({
      ...f,
      held: f.held.flatMap((h) => {
        if (h.id !== id) return [h]
        const owners = h.owners.filter((o) => o !== owner)
        return owners.length === 0 ? [] : [{ ...h, owners }]
      })
    }))
  }

  private async putBack(h: MixerHeld, r: MixerRestoreResult): Promise<void> {
    try {
      const found = await this.d.backend.set(h.id, { volume: h.volume, muted: h.muted })
      if (found) r.restored++
      else r.gone++
      this.d.store.update((f) => ({ ...f, held: f.held.filter((x) => x.id !== h.id) }))
    } catch (err) {
      // Kept in the record so the next try (or the next start) can still put it back.
      r.problems.push(`${h.name}: ${msg(err)}`)
    }
  }

  /**
   * Take one owner off every program it holds. A program nobody else holds is put back; one another
   * game's rule still holds gets that rule's values again; one the owner also moved by hand stays.
   */
  private async releaseOwner(owner: string, reapply = true, onlyExe?: string): Promise<MixerRestoreResult> {
    const r: MixerRestoreResult = { restored: 0, gone: 0, problems: [] }
    const mine = this.d.store.get().held.filter((h) => h.owners.includes(owner) && (onlyExe === undefined || h.exe === onlyExe))
    for (const h of mine) {
      const rest = h.owners.filter((o) => o !== owner)
      if (rest.length === 0) {
        await this.putBack(h, r)
        continue
      }
      if (rest.includes(MANUAL)) {
        this.setOwners(h.id, rest)
        continue
      }
      // Another game's rule still holds it: give it that rule's values (the one started last wins).
      const next = reapply ? this.latestRuleFor(rest, h.exe) : null
      if (next === null) {
        await this.putBack(h, r)
        continue
      }
      try {
        const found = await this.d.backend.set(h.id, { ...(next.volume !== undefined ? { volume: next.volume / 100 } : {}), ...(next.mute !== undefined ? { muted: next.mute } : {}) })
        if (found) this.setOwners(h.id, rest)
        else {
          r.gone++
          this.d.store.update((f) => ({ ...f, held: f.held.filter((x) => x.id !== h.id) }))
        }
      } catch (err) {
        r.problems.push(`${h.name}: ${msg(err)}`)
      }
    }
    return r
  }

  private latestRuleFor(owners: readonly string[], exe: string): MixerRuleEntry | null {
    const f = this.d.store.get()
    for (const g of [...this.active].reverse()) {
      if (!owners.includes(`${GAME}${g.id}`)) continue
      const e = f.rules[g.id]?.entries.find((x) => x.app === exe)
      if (e) return e
    }
    return null
  }

  private setOwners(id: string, owners: string[]): void {
    this.d.store.update((f) => ({ ...f, held: f.held.map((h) => (h.id === id ? { ...h, owners } : h)) }))
  }

  // ---- polling, queue ----------------------------------------------------------------------------------------------------

  private startPolling(): void {
    if (this.poll !== null) return
    const t: MixerTimers = this.d.timers ?? { setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>) }
    this.poll = t.setInterval(() => void this.pollOnce(), this.d.pollMs ?? 5000)
    ;(this.poll as { unref?: () => void } | null)?.unref?.()
  }

  private stopPolling(): void {
    if (this.poll === null) return
    const t: MixerTimers = this.d.timers ?? { setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>) }
    t.clearInterval(this.poll)
    this.poll = null
  }

  /** An app that started after the game: it gets the game's rule too. Public so the tests can drive it without a timer. */
  async pollOnce(): Promise<void> {
    if (this.polling || this.active.length === 0) return
    this.polling = true
    try {
      await this.enqueue(async () => {
        if (this.active.length === 0) return
        await this.reconcile()
      })
      this.lastPollProblem = ''
    } catch (err) {
      const m = msg(err)
      // The same problem every few seconds is said once.
      if (m !== this.lastPollProblem) {
        this.lastPollProblem = m
        this.d.reportError?.(m)
      }
    } finally {
      this.polling = false
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(() => fn())
    this.chain = run.catch(() => undefined)
    return run
  }
}
