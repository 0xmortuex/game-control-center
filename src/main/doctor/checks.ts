/**
 * The Doctor's checks. Every check is a pure function of a snapshot of facts that were
 * read from the PC by injected readers (see service.ts); nothing here touches the system,
 * so each rule is unit-tested with plain objects.
 *
 * A check only reports. It never starts, stops, installs or fixes anything: "todo" is a
 * sentence for the person to act on.
 *
 * A reader that fails is reported as a row that says what failed (never turned into a pass
 * and never dropped).
 */
import type { CheckGroup, CheckStatus, DoctorCheck, DoctorReport } from '../../shared/doctor'
import type { HelperStatus, HotkeyStatus } from '../../shared/types'
import type { LegacyReport, VerifyReport } from '../../shared/zapret'
import { KNOWN_ENGINE_SHA256 } from '../mic/discovery'
import type { DataFileInspection } from './data-files'
import { PRESENTMON_SHA256, PRESENTMON_SIGNER, PRESENTMON_VERSION } from '../overlay/presentmon-gate'
import { fmt, t } from '../i18n'

export type Probed<T> = { ok: true; value: T } | { ok: false; error: string }

/** Run a reader and turn a throw or a rejection into `{ ok: false, error }`. */
export async function probe<T>(read: () => Promise<T> | T): Promise<Probed<T>> {
  try {
    return { ok: true, value: await read() }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export interface DataFileProbe {
  name: string
  label: string
  required: boolean
  /** null = the file does not exist. */
  result: Probed<DataFileInspection | null>
}

export interface ZapretFacts {
  /** Settings > Zapret folder. */
  settingsDir: string
  /** That folder is the app's own copy. */
  pointsAtAppCopy: boolean
  /** The app has an import record (an app copy exists). */
  imported: boolean
  /** Required files (winws.exe, WinDivert.dll, WinDivert64.sys, cygwin1.dll) that are not in the settings folder's binaries. */
  missingFiles: string[]
  /** The app copy compared with the import record; null when nothing was imported. */
  verify: VerifyReport | null
  goodbyeDpiPids: number[]
}

export interface MicEngineFacts {
  path: string | null
  source: string | null
  /** Where it looked, in order. */
  tried: string[]
  sha256: string | null
}

/** What the app can see of the FPS capture without the admin helper: the file it ships. */
export interface FpsCaptureFacts {
  sourceFile: string
  exists: boolean
  /** SHA-256 of the shipped file; null when it does not exist. */
  sha256: string | null
  /** Why the signature check failed (not Valid, other signer, could not be read); null when it is fine or there is no file. */
  signatureProblem: string | null
  /** "signature not re-verified: <reason>" when the signature tool could not run (the pinned hash still matched). */
  signatureNote?: string | null
}

export interface DoctorSnapshot {
  appVersion: string
  safeMode: boolean
  helper: HelperStatus
  hotkeys: HotkeyStatus
  /** Names of the audio endpoints Windows knows (read-only). */
  cable: Probed<string[]>
  micEngine: Probed<MicEngineFacts>
  zapret: Probed<ZapretFacts>
  legacy: Probed<LegacyReport>
  fpsCapture: Probed<FpsCaptureFacts>
  dataFiles: DataFileProbe[]
  powerPlan: Probed<{ guid: string; name: string }>
  /** 1 = on, 0 = off, null = the value is not set (Windows then uses its default, on). */
  gameMode: Probed<number | null>
  freeSpace: Probed<{ drive: string; freeBytes: number; totalBytes: number }>
}

// ---- small parsers (also used by the readers in app.ts) ------------------------------

export function analyseCable(names: readonly string[]): { input: string | null; output: string | null } {
  const input = names.find((n) => /cable input/i.test(n)) ?? null
  const output = names.find((n) => /cable output/i.test(n)) ?? null
  return { input, output }
}

/** `powercfg /getactivescheme`: the GUID and the name in brackets; the words around them depend on the language. */
export function parseActiveScheme(text: string): { guid: string; name: string } | null {
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+\((.+?)\)\s*\*?\s*$/im.exec(text)
  return m ? { guid: (m[1] as string).toLowerCase(), name: m[2] as string } : null
}

/** `reg query HKCU\Software\Microsoft\GameBar /v AutoGameModeEnabled`: 0x1 or 0x0. */
export function parseGameMode(text: string): number {
  const m = /AutoGameModeEnabled\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(text)
  if (!m) throw new Error(t('doctor.checks.gameModeParse'))
  return parseInt(m[1] as string, 16)
}

// ---- helpers -----------------------------------------------------------------------

const POWER_SAVER_GUID = 'a1841308-3541-4fab-bc81-f71556f20b4a'
const GIB = 1024 ** 3
export const LOW_SPACE_WARN_BYTES = 20 * GIB
export const LOW_SPACE_FAIL_BYTES = 5 * GIB

function row(id: string, group: CheckGroup, title: string, status: CheckStatus, detail: string, todo: string | null = null): DoctorCheck {
  return { id, group, title, status, detail, todo: status === 'pass' ? null : todo }
}

function unreadable(id: string, group: CheckGroup, title: string, error: string, status: CheckStatus, todo: string): DoctorCheck {
  return row(id, group, title, status, t('doctor.checks.unreadable', { error }), todo)
}

function short(hash: string): string {
  return `${hash.slice(0, 12)}...`
}

function list(items: readonly string[], max = 6): string {
  if (items.length <= max) return items.join(', ')
  return t('doctor.checks.listMore', { items: items.slice(0, max).join(', '), count: items.length - max })
}

// ---- the checks ----------------------------------------------------------------------

function checkApp(s: DoctorSnapshot): DoctorCheck {
  return row('app', 'system', 'Game Control Center', 'pass', s.safeMode ? t('doctor.checks.appSafe', { version: s.appVersion }) : t('doctor.checks.app', { version: s.appVersion }))
}

function checkHelper(s: DoctorSnapshot): DoctorCheck {
  const h = s.helper
  const title = t('doctor.checks.helperTitle')
  switch (h.state) {
    case 'safe-mode':
      return row('helper', 'helper', title, 'warn', h.message ?? t('doctor.checks.helperSafe'), t('doctor.checks.helperSafeTodo'))
    case 'not-installed':
      return row('helper', 'helper', title, 'warn', t('doctor.checks.helperMissing'), t('doctor.checks.helperMissingTodo'))
    case 'error':
      return row('helper', 'helper', title, 'fail', t('doctor.checks.helperError', { message: h.message ?? t('doctor.checks.noDetail') }), t('doctor.checks.helperErrorTodo'))
    case 'installed':
    case 'starting':
      return row('helper', 'helper', title, 'pass', t('doctor.checks.helperInstalled'))
    case 'connected':
      return h.elevated === true
        ? row('helper', 'helper', title, 'pass', t('doctor.checks.helperConnected'))
        : row('helper', 'helper', title, 'fail', t('doctor.checks.helperNotElevated'), t('doctor.checks.helperNotElevatedTodo'))
  }
}

function checkCable(s: DoctorSnapshot): DoctorCheck {
  const title = t('doctor.checks.cableTitle')
  const todo = t('doctor.checks.cableTodo')
  if (!s.cable.ok) return unreadable('cable', 'audio', title, s.cable.error, 'warn', t('doctor.checks.cableUnreadableTodo'))
  const { input, output } = analyseCable(s.cable.value)
  if (input && output) return row('cable', 'audio', title, 'pass', t('doctor.checks.cableFound', { input, output }))
  if (!input && !output) return row('cable', 'audio', title, 'warn', t('doctor.checks.cableNone'), todo)
  return row(
    'cable',
    'audio',
    title,
    'warn',
    input ? t('doctor.checks.cableNoOutput', { found: input }) : t('doctor.checks.cableNoInput', { found: output ?? '' }),
    t('doctor.checks.cableReinstall')
  )
}

function checkMicEngine(s: DoctorSnapshot): DoctorCheck {
  const title = t('doctor.checks.micTitle')
  if (!s.micEngine.ok) return unreadable('mic-engine', 'audio', title, s.micEngine.error, 'fail', t('doctor.checks.micUnreadableTodo'))
  const e = s.micEngine.value
  if (e.path === null) {
    return row('mic-engine', 'audio', title, 'warn', t('doctor.checks.micMissing', { places: list(e.tried, 4) }), t('doctor.checks.micMissingTodo'))
  }
  if (e.sha256 === null) return row('mic-engine', 'audio', title, 'warn', t('doctor.checks.micNoHash', { path: e.path }), t('doctor.checks.runAgain'))
  if (e.sha256.toUpperCase() === KNOWN_ENGINE_SHA256) return row('mic-engine', 'audio', title, 'pass', t('doctor.checks.micTested', { path: e.path, hash: short(e.sha256) }))
  return row(
    'mic-engine',
    'audio',
    title,
    'warn',
    t('doctor.checks.micUntested', { path: e.path, hash: short(e.sha256), expected: short(KNOWN_ENGINE_SHA256) }),
    t('doctor.checks.micUntestedTodo')
  )
}

function checkZapret(s: DoctorSnapshot): DoctorCheck[] {
  const files = t('doctor.checks.zapretFilesTitle')
  const integrity = t('doctor.checks.zapretCopyTitle')
  const users = t('doctor.checks.windivertTitle')
  const legacy = t('doctor.checks.legacyTitle')
  const out: DoctorCheck[] = []

  if (!s.zapret.ok) {
    out.push(unreadable('zapret-files', 'bypass', files, s.zapret.error, 'fail', t('doctor.checks.zapretUnreadableTodo')))
    out.push(unreadable('zapret-integrity', 'bypass', integrity, s.zapret.error, 'warn', t('doctor.checks.openBypass')))
    out.push(unreadable('windivert-users', 'bypass', users, s.zapret.error, 'warn', t('doctor.checks.runAgain')))
  } else {
    const z = s.zapret.value
    if (z.missingFiles.length > 0) {
      out.push(
        row(
          'zapret-files',
          'bypass',
          files,
          'fail',
          t('doctor.checks.zapretMissing', { dir: z.settingsDir, files: list(z.missingFiles) }),
          t('doctor.checks.zapretMissingTodo')
        )
      )
    } else {
      out.push(row('zapret-files', 'bypass', files, 'pass', t('doctor.checks.zapretFilesOk', { dir: z.settingsDir })))
    }

    if (!z.imported || z.verify === null) {
      out.push(row('zapret-integrity', 'bypass', integrity, 'warn', t('doctor.checks.zapretNotImported'), t('doctor.checks.zapretNotImportedTodo')))
    } else {
      const bad = z.verify.items.filter((i) => i.state !== 'ok')
      if (bad.length === 0) {
        out.push(row('zapret-integrity', 'bypass', integrity, 'pass', t('doctor.checks.zapretCopyOk', { count: z.verify.items.length })))
      } else {
        const names = bad.map((i) => (i.state === 'missing' ? t('doctor.checks.fileMissing', { name: i.name }) : t('doctor.checks.fileChanged', { name: i.name })))
        out.push(row('zapret-integrity', 'bypass', integrity, 'fail', t('doctor.checks.zapretCopyBad', { files: list(names) }), t('doctor.checks.zapretCopyBadTodo')))
      }
    }

    if (z.goodbyeDpiPids.length > 0) {
      out.push(row('windivert-users', 'bypass', users, 'warn', t('doctor.checks.goodbye', { pids: z.goodbyeDpiPids.join(', ') }), t('doctor.checks.goodbyeTodo')))
    } else {
      out.push(row('windivert-users', 'bypass', users, 'pass', t('doctor.checks.noGoodbye')))
    }
  }

  if (!s.legacy.ok) {
    out.push(unreadable('legacy-starters', 'bypass', legacy, s.legacy.error, 'warn', t('doctor.checks.legacyUnreadableTodo')))
  } else {
    const l = s.legacy.value
    const others = l.items.filter((i) => !i.ownedByApp)
    const parts: string[] = []
    if (others.length > 0) {
      const items = list(others.map((i) => t('doctor.checks.legacyItem', { name: i.name, kind: t(`doctor.checks.kind.${i.kind}`) })))
      parts.push(t('doctor.checks.legacyFound', { count: others.length, items }))
    }
    if (l.duplicateWarning) parts.push(l.duplicateWarning)
    if (l.problems.length > 0) parts.push(t('doctor.checks.legacyPartial', { problems: list(l.problems, 3) }))
    if (parts.length === 0) {
      out.push(row('legacy-starters', 'bypass', legacy, 'pass', t('doctor.checks.legacyNone')))
    } else {
      out.push(row('legacy-starters', 'bypass', legacy, 'warn', parts.join(' '), t('doctor.checks.legacyTodo')))
    }
  }
  return out
}

function checkPresentMon(s: DoctorSnapshot): DoctorCheck {
  const title = t('doctor.checks.pmTitle')
  const id = 'presentmon'
  const reinstall = t('doctor.checks.reinstall')
  if (!s.fpsCapture.ok) return unreadable(id, 'overlay', title, s.fpsCapture.error, 'warn', t('doctor.checks.runAgain'))
  const f = s.fpsCapture.value
  if (!f.exists) {
    return row(id, 'overlay', title, 'fail', t('doctor.checks.pmMissing', { file: f.sourceFile }), reinstall)
  }
  if (f.sha256?.toLowerCase() !== PRESENTMON_SHA256) {
    return row(
      id,
      'overlay',
      title,
      'fail',
      t('doctor.checks.pmWrongBuild', { hash: f.sha256 ? short(f.sha256) : t('doctor.checks.unknown'), expected: short(PRESENTMON_SHA256) }),
      reinstall
    )
  }
  if (f.signatureProblem !== null) {
    return row(id, 'overlay', title, 'fail', t('doctor.checks.pmSignature', { problem: f.signatureProblem }), reinstall)
  }
  // The signature note is the overlay area's own text ("signature not re-verified: ..."); it is passed on as it is.
  const file = f.signatureNote
    ? t('doctor.checks.pmFileNote', { version: PRESENTMON_VERSION, note: f.signatureNote })
    : t('doctor.checks.pmFileSigned', { version: PRESENTMON_VERSION, signer: PRESENTMON_SIGNER })
  const h = s.helper
  if (h.state === 'connected') return row(id, 'overlay', title, 'pass', t('doctor.checks.pmConnected', { file }))
  if (h.state === 'installed' || h.state === 'starting') {
    return row(id, 'overlay', title, 'pass', t('doctor.checks.pmInstalled', { file }))
  }
  if (h.state === 'safe-mode') return row(id, 'overlay', title, 'warn', t('doctor.checks.pmSafe', { file }), t('doctor.checks.pmSafeTodo'))
  if (h.state === 'not-installed') {
    return row(id, 'overlay', title, 'warn', t('doctor.checks.pmNoHelper', { file }), t('doctor.checks.pmNoHelperTodo'))
  }
  return row(
    id,
    'overlay',
    title,
    'warn',
    h.message ? t('doctor.checks.pmHelperProblemWhy', { file, message: h.message }) : t('doctor.checks.pmHelperProblem', { file }),
    t('doctor.checks.pmHelperProblemTodo')
  )
}

function checkHotkeys(s: DoctorSnapshot): DoctorCheck {
  const title = t('doctor.checks.hotkeysTitle')
  const entries = (['overlay', 'gamma', 'crosshair'] as const).flatMap((k) => {
    const problem = s.hotkeys[k]
    return problem ? [t(`doctor.checks.hotkey.${k}`, { problem })] : []
  })
  if (entries.length === 0) return row('hotkeys', 'overlay', title, 'pass', t('doctor.checks.hotkeysOk'))
  return row('hotkeys', 'overlay', title, 'warn', entries.join(' '), t('doctor.checks.hotkeysTodo'))
}

function checkDataFile(f: DataFileProbe): DoctorCheck {
  const id = `file-${f.name}`
  const title = t('doctor.checks.fileTitle', { name: f.name, label: f.label })
  if (!f.result.ok) return unreadable(id, 'data', title, f.result.error, 'fail', t('doctor.checks.fileUnreadableTodo'))
  const v = f.result.value
  if (v === null) {
    if (f.required) return row(id, 'data', title, 'fail', t('doctor.checks.fileMissingRequired'), t('doctor.checks.fileMissingRequiredTodo'))
    return row(id, 'data', title, 'pass', t('doctor.checks.fileNotYet'))
  }
  if (v.state === 'invalid') {
    return row(id, 'data', title, 'fail', t('doctor.checks.fileInvalid', { reason: v.reason }), t('doctor.checks.fileInvalidTodo'))
  }
  if (v.state === 'newer') {
    return row(id, 'data', title, 'fail', t('doctor.checks.fileNewer', { version: v.version, known: v.known }), t('doctor.checks.fileNewerTodo'))
  }
  return row(id, 'data', title, 'pass', t('doctor.checks.fileOk', { version: v.version, summary: v.summary.join(', ') }))
}

function checkPower(s: DoctorSnapshot): DoctorCheck {
  const title = t('doctor.checks.powerTitle')
  if (!s.powerPlan.ok) return unreadable('power-plan', 'system', title, s.powerPlan.error, 'warn', t('doctor.checks.powerUnreadableTodo'))
  const p = s.powerPlan.value
  if (p.guid === POWER_SAVER_GUID) {
    return row('power-plan', 'system', title, 'warn', t('doctor.checks.powerSaver', { name: p.name }), t('doctor.checks.powerSaverTodo'))
  }
  return row('power-plan', 'system', title, 'pass', t('doctor.checks.powerOk', { name: p.name }))
}

function checkGameMode(s: DoctorSnapshot): DoctorCheck {
  const title = t('doctor.checks.gameModeTitle')
  if (!s.gameMode.ok) return unreadable('game-mode', 'system', title, s.gameMode.error, 'warn', t('doctor.checks.gameModeUnreadableTodo'))
  if (s.gameMode.value === 0) return row('game-mode', 'system', title, 'warn', t('doctor.checks.gameModeOff'), t('doctor.checks.gameModeOffTodo'))
  if (s.gameMode.value === null) return row('game-mode', 'system', title, 'pass', t('doctor.checks.gameModeDefault'))
  return row('game-mode', 'system', title, 'pass', t('doctor.checks.gameModeOn'))
}

function checkSpace(s: DoctorSnapshot): DoctorCheck {
  const title = t('doctor.checks.spaceTitle')
  if (!s.freeSpace.ok) return unreadable('disk-space', 'system', title, s.freeSpace.error, 'warn', t('doctor.checks.runAgain'))
  const { drive, freeBytes, totalBytes } = s.freeSpace.value
  const free = fmt().number(freeBytes / GIB, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
  const total = fmt().number(Math.round(totalBytes / GIB))
  if (freeBytes < LOW_SPACE_FAIL_BYTES) return row('disk-space', 'system', title, 'fail', t('doctor.checks.spaceVeryLow', { drive, free, total }), t('doctor.checks.spaceVeryLowTodo'))
  if (freeBytes < LOW_SPACE_WARN_BYTES) return row('disk-space', 'system', title, 'warn', t('doctor.checks.spaceLow', { drive, free, total }), t('doctor.checks.spaceLowTodo'))
  return row('disk-space', 'system', title, 'pass', t('doctor.checks.spaceOk', { drive, free, total }))
}

/** All checks, in the order the page shows them. */
export function runChecks(s: DoctorSnapshot): DoctorCheck[] {
  return [
    checkApp(s),
    checkHelper(s),
    checkCable(s),
    checkMicEngine(s),
    ...checkZapret(s),
    checkPresentMon(s),
    checkHotkeys(s),
    ...s.dataFiles.map(checkDataFile),
    checkPower(s),
    checkGameMode(s),
    checkSpace(s)
  ]
}

export function buildReport(s: DoctorSnapshot, now: Date): DoctorReport {
  const checks = runChecks(s)
  const counts: Record<CheckStatus, number> = { pass: 0, warn: 0, fail: 0 }
  for (const c of checks) counts[c.status] += 1
  return { at: now.toISOString(), appVersion: s.appVersion, safeMode: s.safeMode, checks, counts, restoreStaged: false }
}
