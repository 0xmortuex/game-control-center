/**
 * Quick actions: one strip (Dashboard) and one tray menu for the things the app already does.
 *
 * Nothing here is a new capability. Each action calls what the app already had:
 *   bypass         start (the chosen profile) / stop the app's own winws
 *   boost-restore  put a running game boost back now
 *   gamma          the gamma light toggle         (its hotkey lives in Settings, as before)
 *   crosshair      the crosshair window toggle    (its hotkey lives in Settings, as before)
 *   overlay        the stats overlay toggle       (its hotkey lives in Settings, as before)
 *   sounds-stop    Stop all sounds                (its hotkey lives on the Sounds page, as before)
 *   mic            microphone engine start / stop (only when the engine exists)
 *
 * Only bypass, boost-restore and mic get a NEW hotkey, kept in quick.json (own file, own version).
 * The hotkey rules are the Sounds page's (src/shared/sound-hotkeys.ts): reserved combinations are
 * refused, and so is a key another action already uses.
 *
 * This module is pure: the main process and the renderer both build the same views from the same
 * inputs, so the strip, the tray and the hotkeys can never disagree about what an action does.
 */
import { z } from 'zod'
import { acceleratorSchema, idSchema, type AppData } from './schemas'
import type { AppStatus } from './types'
import { normalizeAccelerator, prettyAccelerator, reservedReason, type AppHotkey } from './sound-hotkeys'
import type { Translate } from './i18n'

export const QUICK_FILE = 'quick.json'
export const QUICK_FILE_VERSION = 1

export const QUICK_ACTION_IDS = ['bypass', 'boost-restore', 'gamma', 'crosshair', 'overlay', 'sounds-stop', 'mic'] as const
export type QuickActionId = (typeof QUICK_ACTION_IDS)[number]

/** The actions whose hotkey is stored here (the others keep the hotkey they always had). */
export const QUICK_OWN_IDS = ['bypass', 'boost-restore', 'mic'] as const
export type QuickOwnId = (typeof QUICK_OWN_IDS)[number]

/** The name of a quick action, as on the strip and in messages. */
export function quickLabel(id: QuickActionId, t: Translate): string {
  return t(`dashboard.quick.label.${id}`)
}

export const quickFileSchema = z
  .object({
    version: z.literal(QUICK_FILE_VERSION),
    /** The profile the strip's Start button and the bypass hotkey start (null = the first profile). */
    bypassProfileId: idSchema.nullable(),
    hotkeys: z
      .object({
        bypass: acceleratorSchema.nullable(),
        'boost-restore': acceleratorSchema.nullable(),
        mic: acceleratorSchema.nullable()
      })
      .strict()
  })
  .strict()
  .superRefine((f, ctx) => {
    const seen = new Map<string, string>()
    for (const id of QUICK_OWN_IDS) {
      const accel = f.hotkeys[id]
      if (accel === null) continue
      const n = normalizeAccelerator(accel)
      const other = seen.get(n)
      if (other !== undefined) ctx.addIssue({ code: 'custom', path: ['hotkeys', id], message: `${accel} is used twice (${other} and ${id})` })
      else seen.set(n, id)
    }
  })
export type QuickFile = z.infer<typeof quickFileSchema>

export function createDefaultQuickFile(): QuickFile {
  return { version: QUICK_FILE_VERSION, bypassProfileId: null, hotkeys: { bypass: null, 'boost-restore': null, mic: null } }
}

// ---- hotkey rules ------------------------------------------------------------------------------

export function ownHotkeyBindings(f: QuickFile): { id: QuickOwnId; accelerator: string }[] {
  const out: { id: QuickOwnId; accelerator: string }[] = []
  for (const id of QUICK_OWN_IDS) {
    const accelerator = f.hotkeys[id]
    if (accelerator !== null) out.push({ id, accelerator })
  }
  return out
}

/**
 * Can `id` use `accel`? Returns the reason it cannot (reserved by Windows, or used by another
 * action: the overlay, gamma, crosshair, a sound, or another quick action), or null.
 * `others` are the keys the rest of the app owns, already named for a sentence.
 */
export function checkQuickHotkey(accel: string, id: QuickOwnId, file: QuickFile, others: readonly AppHotkey[], t: Translate): string | null {
  const reserved = reservedReason(accel, t)
  if (reserved) return reserved
  const n = normalizeAccelerator(accel)
  const pretty = prettyAccelerator(accel)
  const hit = others.find((o) => normalizeAccelerator(o.accelerator) === n)
  if (hit) return t('dashboard.quick.usedBy', { keys: pretty, owner: hit.name })
  for (const b of ownHotkeyBindings(file)) {
    if (b.id === id) continue
    if (normalizeAccelerator(b.accelerator) === n) return t('dashboard.quick.usedByQuick', { keys: pretty, action: quickLabel(b.id, t) })
  }
  return null
}

/** Problems already present in a stored file (a key taken meanwhile by a sound or another hotkey): the later user is flagged. */
export function findQuickProblems(file: QuickFile, others: readonly AppHotkey[], t: Translate): Map<QuickOwnId, string> {
  const problems = new Map<QuickOwnId, string>()
  const seen = new Map<string, QuickOwnId>()
  for (const b of ownHotkeyBindings(file)) {
    const n = normalizeAccelerator(b.accelerator)
    const pretty = prettyAccelerator(b.accelerator)
    const reserved = reservedReason(b.accelerator, t)
    const hit = others.find((o) => normalizeAccelerator(o.accelerator) === n)
    const first = seen.get(n)
    if (reserved) problems.set(b.id, reserved)
    else if (hit) problems.set(b.id, t('dashboard.quick.usedBy', { keys: pretty, owner: hit.name }))
    else if (first) problems.set(b.id, t('dashboard.quick.usedByQuick', { keys: pretty, action: quickLabel(first, t) }))
    else seen.set(n, b.id)
  }
  return problems
}

/** The hotkeys the rest of the app owns, named for messages. */
export function otherHotkeys(data: AppData, soundNames: readonly AppHotkey[], t: Translate): AppHotkey[] {
  const s = data.settings
  return [
    { name: t('dashboard.quick.overlayHotkey'), accelerator: s.overlay.hotkey },
    { name: t('dashboard.quick.gammaHotkey'), accelerator: s.gamma.hotkey },
    { name: t('dashboard.quick.crosshairHotkey'), accelerator: s.crosshair.hotkey },
    ...soundNames
  ]
}

// ---- state the main process sends ----------------------------------------------------------------

export interface QuickState {
  file: QuickFile
  /** Own hotkeys: why one is not active ("taken by another app", a clash), or null. */
  problems: Record<QuickOwnId, string | null>
  /** The Sounds feature, or null when it is not running. */
  sounds: { stopAllHotkey: string | null; stopAllProblem: string | null; playing: number } | null
  /** The Microphone service, or null when it is not running. */
  mic: { phase: 'idle' | 'starting' | 'ready' | 'restarting' | 'stopping' | 'failed'; running: boolean; engineFound: boolean; blocked: boolean } | null
  loadError: string | null
}

export interface QuickHotkeyView {
  accelerator: string | null
  /** quick = set in Settings > Hotkeys (new); settings = the existing Settings hotkey; sounds = the Sounds page. */
  where: 'quick' | 'settings' | 'sounds'
  problem: string | null
}

export interface QuickActionView {
  id: QuickActionId
  label: string
  /** The toggle's current state, or null for a one-shot action. */
  on: boolean | null
  /** The current state in words ("Running: Roblox", "Off", "2 playing"). */
  stateText: string
  /** The verb on the button ("Stop", "Start", "Turn on"). */
  verb: string
  available: boolean
  unavailableReason: string | null
  hotkey: QuickHotkeyView
}

export interface QuickViewInput {
  status: AppStatus
  data: AppData
  state: QuickState
}

/** The profile the strip and the hotkey start: the chosen one if it still exists, else the first. */
export function quickBypassProfile(data: AppData, file: QuickFile): { id: string; name: string } | null {
  const chosen = file.bypassProfileId ? data.bypassProfiles.find((p) => p.id === file.bypassProfileId) : undefined
  const p = chosen ?? data.bypassProfiles[0]
  return p ? { id: p.id, name: p.name } : null
}

export function buildQuickActions({ status, data, state }: QuickViewInput, t: Translate): QuickActionView[] {
  const out: QuickActionView[] = []
  function own(id: QuickOwnId): QuickHotkeyView {
    return { accelerator: state.file.hotkeys[id], where: 'quick', problem: state.problems[id] }
  }

  // Bypass
  {
    const b = status.bypass
    const profile = quickBypassProfile(data, state.file)
    const running = b.state === 'running'
    let available = true
    let reason: string | null = null
    let text = t('dashboard.quick.off')
    let verb = t('dashboard.quick.start')
    if (running) {
      const name = data.bypassProfiles.find((p) => p.id === b.profileId)?.name
      text = name ? t('dashboard.quick.runningProfile', { name }) : t('dashboard.quick.runningAny')
      verb = t('dashboard.quick.stop')
    } else if (b.state === 'external') {
      text = t('dashboard.quick.external')
      available = false
      reason = t('dashboard.quick.externalReason', { pids: b.externalPids.join(', ') })
    } else if (b.state === 'starting' || b.state === 'stopping') {
      text = b.state === 'starting' ? t('dashboard.quick.starting') : t('dashboard.quick.stopping')
      available = false
      reason = b.state === 'starting' ? t('dashboard.quick.bypassStarting') : t('dashboard.quick.bypassStopping')
    } else if (b.state === 'error') {
      text = t('dashboard.quick.error')
    }
    if (!running && available) {
      if (status.safeMode) {
        available = false
        reason = t('dashboard.quick.safeMode')
      } else if (!profile) {
        available = false
        reason = t('dashboard.quick.noProfile')
      } else {
        verb = t('dashboard.quick.startProfile', { name: profile.name })
      }
    }
    out.push({ id: 'bypass', label: quickLabel('bypass', t), on: running, stateText: text, verb, available, unavailableReason: reason, hotkey: own('bypass') })
  }

  // Restore boost
  {
    const active = status.boost.active
    out.push({
      id: 'boost-restore',
      label: quickLabel('boost-restore', t),
      on: active !== null,
      stateText: active ? t('dashboard.quick.boosting', { game: active.gameName }) : t('dashboard.quick.noBoost'),
      verb: t('dashboard.quick.restoreNow'),
      available: active !== null,
      unavailableReason: active ? null : t('dashboard.quick.noBoostReason'),
      hotkey: own('boost-restore')
    })
  }

  // Gamma, crosshair, overlay: the toggles that already had hotkeys in Settings.
  out.push({
    id: 'gamma',
    label: quickLabel('gamma', t),
    on: status.gamma.active !== 'off',
    stateText: status.gamma.active === 'off' ? t('dashboard.quick.off') : status.gamma.active === 'light' ? t('dashboard.gamma.light') : t('dashboard.gamma.strong'),
    verb: status.gamma.active === 'off' ? t('dashboard.quick.turnOn') : t('dashboard.quick.turnOff'),
    available: true,
    unavailableReason: null,
    hotkey: { accelerator: data.settings.gamma.hotkey, where: 'settings', problem: status.hotkeys.gamma }
  })
  out.push({
    id: 'crosshair',
    label: quickLabel('crosshair', t),
    on: status.crosshair.visible,
    stateText: status.crosshair.visible
      ? status.crosshair.presetName
        ? t('dashboard.quick.showingPreset', { name: status.crosshair.presetName })
        : t('dashboard.quick.showing')
      : t('dashboard.quick.hidden'),
    verb: status.crosshair.visible ? t('dashboard.quick.hide') : t('dashboard.quick.show'),
    available: true,
    unavailableReason: null,
    hotkey: { accelerator: data.settings.crosshair.hotkey, where: 'settings', problem: status.hotkeys.crosshair }
  })
  out.push({
    id: 'overlay',
    label: quickLabel('overlay', t),
    on: status.overlay.visible,
    stateText: status.overlay.visible ? t('dashboard.quick.showing') : t('dashboard.quick.hidden'),
    verb: status.overlay.visible ? t('dashboard.quick.hide') : t('dashboard.quick.show'),
    available: true,
    unavailableReason: null,
    hotkey: { accelerator: data.settings.overlay.hotkey, where: 'settings', problem: status.hotkeys.overlay }
  })

  // Stop all sounds
  {
    const s = state.sounds
    out.push({
      id: 'sounds-stop',
      label: quickLabel('sounds-stop', t),
      on: null,
      stateText: s === null ? t('dashboard.quick.notRunning') : s.playing > 0 ? t('dashboard.quick.playing', { count: s.playing }) : t('dashboard.quick.nothingPlaying'),
      verb: t('dashboard.quick.stop'),
      available: s !== null,
      unavailableReason: s === null ? t('dashboard.quick.soundsOff') : null,
      hotkey: { accelerator: s?.stopAllHotkey ?? null, where: 'sounds', problem: s?.stopAllProblem ?? null }
    })
  }

  // Microphone: only when the service exists and has an engine to run.
  {
    const m = state.mic
    if (m !== null && m.engineFound) {
      const busy = m.phase === 'starting' || m.phase === 'stopping' || m.phase === 'restarting'
      const phase = m.phase === 'starting' ? t('dashboard.quick.starting') : m.phase === 'stopping' ? t('dashboard.quick.stopping') : t('dashboard.quick.restarting')
      const text = m.running ? t('dashboard.quick.processing') : m.phase === 'failed' ? t('dashboard.quick.engineFailed') : busy ? phase : t('dashboard.quick.off')
      let available = true
      let reason: string | null = null
      if (busy) {
        available = false
        reason = m.phase === 'starting' ? t('dashboard.quick.micStarting') : m.phase === 'stopping' ? t('dashboard.quick.micStopping') : t('dashboard.quick.micRestarting')
      } else if (!m.running && m.blocked) {
        available = false
        reason = t('dashboard.quick.micboost')
      }
      out.push({ id: 'mic', label: quickLabel('mic', t), on: m.running, stateText: text, verb: m.running ? t('dashboard.quick.stop') : t('dashboard.quick.start'), available, unavailableReason: reason, hotkey: own('mic') })
    }
  }

  return out
}

// ---- IPC argument schemas (used by src/main/ipc-validation.ts) ------------------------------------

export const quickActionIdSchema = z.enum(QUICK_ACTION_IDS)
export const quickOwnIdSchema = z.enum(QUICK_OWN_IDS)
