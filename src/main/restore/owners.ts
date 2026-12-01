/**
 * One small adapter per feature: how the restore layer reads a feature's value now and undoes one
 * change THROUGH that feature's own restore function. Nothing here writes a registry value, a
 * setting or a file; each adapter only calls what the feature already has.
 *
 * The feature types are narrow interfaces, so tests pass fakes and the real classes fit.
 */
import { stepSpecSchema, type StepSpec } from '../../shared/boost2'
import type { RestoreResult } from '../../shared/types'
import type { JournalEntry } from '../../shared/restore'
import type { RestoreOwner } from './service'
import { t } from '../i18n'

function refOf(e: JournalEntry): Record<string, unknown> {
  if (!e.ref) throw new Error(t('doctor.restoreMain.noRef'))
  return e.ref
}

function intOf(v: unknown, what: 'step' | 'adapter'): number {
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new Error(what === 'step' ? t('doctor.restoreMain.noStep') : t('doctor.restoreMain.noAdapter'))
  return v
}

// ---- advanced boost ---------------------------------------------------------------------------------

export interface AdvancedLike {
  hasItem(seq: number, spec: StepSpec): boolean
  currentFor(spec: StepSpec): Promise<string>
  undoItem(seq: number, spec: StepSpec): Promise<void>
}

export function boost2Owner(svc: AdvancedLike): RestoreOwner {
  const read = (e: JournalEntry): { seq: number; spec: StepSpec } => {
    const r = refOf(e)
    return { seq: intOf(r['seq'], 'step'), spec: stepSpecSchema.parse(r['spec']) }
  }
  return {
    source: 'boost2',
    current: (e) => svc.currentFor(read(e).spec),
    hasRecord: async (e) => {
      const { seq, spec } = read(e)
      return svc.hasItem(seq, spec)
    },
    undo: async (e) => {
      const { seq, spec } = read(e)
      await svc.undoItem(seq, spec)
    }
  }
}

// ---- the basic boost ------------------------------------------------------------------------------------

export interface BoostLike {
  /** The game a live boost session belongs to, or null. */
  boostGameId(): string | null
  restoreBoostNow(): Promise<RestoreResult>
}

/**
 * The basic boost restores its whole session at once, so undoing one of its lines puts back all of
 * that session. It keeps no live value per line, so "now" is read from its session record.
 */
export function boostOwner(c: BoostLike): RestoreOwner {
  const gameOf = (e: JournalEntry): string | null => {
    const g = e.ref?.['gameId']
    return typeof g === 'string' ? g : null
  }
  return {
    source: 'boost',
    current: async (e) => (c.boostGameId() !== null && c.boostGameId() === gameOf(e) ? e.after : e.before),
    hasRecord: async (e) => c.boostGameId() !== null && c.boostGameId() === gameOf(e),
    undo: async () => {
      const r = await c.restoreBoostNow()
      if (r.errors.length > 0) throw new Error(r.errors.join('; '))
    }
  }
}

// ---- start-up apps -----------------------------------------------------------------------------------------

export interface StartupLike {
  stateOf(entryId: string): Promise<string | null>
  hasChange(changeId: string): boolean
  undo(changeId: string): Promise<unknown>
}

export function startupOwner(s: StartupLike): RestoreOwner {
  const entryId = (e: JournalEntry): string => e.target.replace(/^startup /, '')
  const changeId = (e: JournalEntry): string => {
    const c = refOf(e)['changeId']
    if (typeof c !== 'string') throw new Error(t('doctor.restoreMain.noChange'))
    return c
  }
  return {
    source: 'startup',
    current: (e) => s.stateOf(entryId(e)),
    hasRecord: async (e) => s.hasChange(changeId(e)),
    undo: async (e) => {
      await s.undo(changeId(e))
    }
  }
}

// ---- refresh rate ----------------------------------------------------------------------------------------------

export interface DisplayLike {
  restorePoint(): { now: string | null; active: boolean }
  restoreNow(): void
}

export function displayOwner(d: DisplayLike): RestoreOwner {
  return {
    source: 'display',
    current: async () => d.restorePoint().now,
    hasRecord: async () => d.restorePoint().active,
    undo: async () => d.restoreNow()
  }
}

// ---- DNS ------------------------------------------------------------------------------------------------------------

export interface DnsLike {
  dnsNow(interfaceIndex: number): Promise<string | null>
  hasDnsSnapshot(): boolean
  restoreDns(): Promise<void>
}

export function dnsOwner(c: DnsLike): RestoreOwner {
  return {
    source: 'dns',
    current: async (e) => c.dnsNow(intOf(refOf(e)['interfaceIndex'], 'adapter')),
    hasRecord: async () => c.hasDnsSnapshot(),
    undo: async () => c.restoreDns()
  }
}

// ---- screen colours ----------------------------------------------------------------------------------------------------

export interface GammaLike {
  active(): string
  off(): void
  hasRestoreFile(): boolean
}

export function gammaOwner(g: GammaLike): RestoreOwner {
  return {
    source: 'gamma',
    current: async () => g.active(),
    hasRecord: async () => g.hasRestoreFile(),
    undo: async () => g.off()
  }
}

// ---- microphone ------------------------------------------------------------------------------------------------------------

export interface MicLike {
  restorePoint(): { now: string | null; inEffect: boolean }
  undoGamePreset(): Promise<void>
}

export function micOwner(m: MicLike): RestoreOwner {
  return {
    source: 'mic',
    current: async () => m.restorePoint().now,
    hasRecord: async () => m.restorePoint().inEffect,
    undo: async () => m.undoGamePreset()
  }
}

// mixer: begin
// ---- app volumes (the mixer) ----------------------------------------------------------------------------------------

export interface MixerLike {
  isChanged(ref: { kind: 'game'; id: string } | { kind: 'manual'; exe: string }): boolean
  undoRef(ref: { kind: 'game'; id: string } | { kind: 'manual'; exe: string }): Promise<void>
}

function mixerRef(e: JournalEntry): { kind: 'game'; id: string } | { kind: 'manual'; exe: string } {
  const r = refOf(e)
  if (r['kind'] === 'game' && typeof r['id'] === 'string') return { kind: 'game', id: r['id'] }
  if (r['kind'] === 'manual' && typeof r['exe'] === 'string') return { kind: 'manual', exe: r['exe'] }
  throw new Error(t('doctor.restoreMain.noVolume'))
}

/** App volumes: "now" is what the entry says while the mixer still holds the earlier values, else the earlier values. */
export function mixerOwner(m: MixerLike): RestoreOwner {
  return {
    source: 'mixer',
    current: async (e) => (m.isChanged(mixerRef(e)) ? e.after : e.before),
    hasRecord: async (e) => m.isChanged(mixerRef(e)),
    undo: async (e) => m.undoRef(mixerRef(e))
  }
}
// mixer: end
