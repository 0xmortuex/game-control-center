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
  if (!m) throw new Error('The Game Mode registry value could not be read from the answer of reg.exe.')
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
  return row(id, group, title, status, `Could not be read: ${error}`, todo)
}

function short(hash: string): string {
  return `${hash.slice(0, 12)}...`
}

function list(items: readonly string[], max = 6): string {
  if (items.length <= max) return items.join(', ')
  return `${items.slice(0, max).join(', ')} and ${items.length - max} more`
}

// ---- the checks ----------------------------------------------------------------------

function checkApp(s: DoctorSnapshot): DoctorCheck {
  return row('app', 'system', 'Game Control Center', 'pass', `Version ${s.appVersion}${s.safeMode ? ', running in safe mode (nothing on this PC is changed)' : ''}.`)
}

function checkHelper(s: DoctorSnapshot): DoctorCheck {
  const h = s.helper
  const title = 'Admin helper'
  switch (h.state) {
    case 'safe-mode':
      return row('helper', 'helper', title, 'warn', h.message ?? 'Safe mode: the admin helper is disabled.', 'Start the app without GCC_SAFE_MODE to use the helper.')
    case 'not-installed':
      return row('helper', 'helper', title, 'warn', 'The helper task is not installed, so the bypass, FPS capture, the power plan and priority, DNS, power throttling and CPU sets, and the disk scan are not available.', 'Open Settings > Admin helper > Set up admin helper and accept the one Windows prompt.')
    case 'error':
      return row('helper', 'helper', title, 'fail', `The helper reported a problem: ${h.message ?? 'no detail given'}`, 'Open Settings > Admin helper > Open helper log to see why, then use Test connection.')
    case 'installed':
    case 'starting':
      return row('helper', 'helper', title, 'pass', 'The helper task is installed. It starts on demand when something needs admin rights, so whether it is elevated is only known once it is connected.')
    case 'connected':
      return h.elevated === true
        ? row('helper', 'helper', title, 'pass', 'The helper is installed, connected and running elevated.')
        : row('helper', 'helper', title, 'fail', 'The helper is connected but does not run with admin rights, so it cannot start winws or change the power plan.', 'Remove the helper in Settings and set it up again from this app.')
  }
}

function checkCable(s: DoctorSnapshot): DoctorCheck {
  const title = 'Virtual audio cable (VB-Cable)'
  const todo = 'Install VB-Audio Virtual Cable (vb-audio.com) and restart Windows if its installer asks. Only the Audio page (microphone and sounds) needs it.'
  if (!s.cable.ok) return unreadable('cable', 'audio', title, s.cable.error, 'warn', 'Run the check again; if it keeps failing, open Windows Sound settings and look for "CABLE Input".')
  const { input, output } = analyseCable(s.cable.value)
  if (input && output) return row('cable', 'audio', title, 'pass', `Found "${input}" and "${output}".`)
  if (!input && !output) return row('cable', 'audio', title, 'warn', 'No "CABLE Input" or "CABLE Output" device is present.', todo)
  return row('cable', 'audio', title, 'warn', `Only one side is present: ${input ?? output ?? ''}. The ${input ? 'output' : 'input'} side is missing.`, 'Reinstall VB-Audio Virtual Cable (run its setup as administrator), then restart Windows.')
}

function checkMicEngine(s: DoctorSnapshot): DoctorCheck {
  const title = 'Microphone engine (micboost-engine.exe)'
  if (!s.micEngine.ok) return unreadable('mic-engine', 'audio', title, s.micEngine.error, 'fail', 'Close anything that has the engine file open and run the check again.')
  const e = s.micEngine.value
  if (e.path === null) {
    return row('mic-engine', 'audio', title, 'warn', `The engine was not found. Looked in: ${list(e.tried, 4)}.`, 'On the Audio page (Microphone tab), choose micboost-engine.exe with Browse, or rebuild the app with the engine staged.')
  }
  if (e.sha256 === null) return row('mic-engine', 'audio', title, 'warn', `Found ${e.path} but its SHA-256 was not read.`, 'Run the check again.')
  if (e.sha256.toUpperCase() === KNOWN_ENGINE_SHA256) return row('mic-engine', 'audio', title, 'pass', `Found ${e.path}; it is the build this page was tested with (SHA-256 ${short(e.sha256)}).`)
  return row(
    'mic-engine',
    'audio',
    title,
    'warn',
    `Found ${e.path}, but it is not the tested build (SHA-256 ${short(e.sha256)} instead of ${short(KNOWN_ENGINE_SHA256)}). It may still work.`,
    'If the Audio page misbehaves, rebuild micboost-engine.exe from the current micboost sources.'
  )
}

function checkZapret(s: DoctorSnapshot): DoctorCheck[] {
  const files = 'Zapret files (winws.exe and WinDivert)'
  const integrity = 'Zapret copy inside the app'
  const users = 'Other WinDivert programs'
  const legacy = 'Other things that start the bypass'
  const out: DoctorCheck[] = []

  if (!s.zapret.ok) {
    out.push(unreadable('zapret-files', 'bypass', files, s.zapret.error, 'fail', 'Open the Bypass page and check the Zapret folder.'))
    out.push(unreadable('zapret-integrity', 'bypass', integrity, s.zapret.error, 'warn', 'Open the Bypass page.'))
    out.push(unreadable('windivert-users', 'bypass', users, s.zapret.error, 'warn', 'Run the check again.'))
  } else {
    const z = s.zapret.value
    if (z.missingFiles.length > 0) {
      out.push(
        row(
          'zapret-files',
          'bypass',
          files,
          'fail',
          `Missing from ${z.settingsDir}\\binaries\\windows-x86_64: ${list(z.missingFiles)}.`,
          'Open Bypass > Zapret in the app and import your Zapret folder, or point Settings > Zapret folder at a complete Zapret folder.'
        )
      )
    } else {
      out.push(row('zapret-files', 'bypass', files, 'pass', `winws.exe, WinDivert.dll, WinDivert64.sys and cygwin1.dll are in ${z.settingsDir}\\binaries\\windows-x86_64.`))
    }

    if (!z.imported || z.verify === null) {
      out.push(row('zapret-integrity', 'bypass', integrity, 'warn', 'Nothing has been imported into the app yet, so the app cannot tell whether winws.exe was changed.', 'Open Bypass > Zapret in the app and import the Zapret folder; the app then checks it by hash before every start.'))
    } else {
      const bad = z.verify.items.filter((i) => i.state !== 'ok')
      if (bad.length === 0) {
        out.push(row('zapret-integrity', 'bypass', integrity, 'pass', `The ${z.verify.items.length} imported files match what was recorded at import.`))
      } else {
        const names = bad.map((i) => `${i.name} (${i.state})`)
        out.push(row('zapret-integrity', 'bypass', integrity, 'fail', `Changed or missing since the import: ${list(names)}.`, 'If you did not change them yourself, re-import the Zapret folder after checking the files; do not start the bypass from a copy you do not trust.'))
      }
    }

    if (z.goodbyeDpiPids.length > 0) {
      out.push(row('windivert-users', 'bypass', users, 'warn', `GoodbyeDPI is running (PID ${z.goodbyeDpiPids.join(', ')}). It uses WinDivert too and clashes with winws.`, 'Close GoodbyeDPI before starting a bypass.'))
    } else {
      out.push(row('windivert-users', 'bypass', users, 'pass', 'No GoodbyeDPI process is running.'))
    }
  }

  if (!s.legacy.ok) {
    out.push(unreadable('legacy-starters', 'bypass', legacy, s.legacy.error, 'warn', 'Open Bypass > Zapret in the app and use "Other bypass starters".'))
  } else {
    const l = s.legacy.value
    const others = l.items.filter((i) => !i.ownedByApp)
    const parts: string[] = []
    if (others.length > 0) parts.push(`${others.length} found: ${list(others.map((i) => `${i.name} (${i.kind.replace('-', ' ')})`))}.`)
    if (l.duplicateWarning) parts.push(l.duplicateWarning)
    if (l.problems.length > 0) parts.push(`The scan could not check everything: ${list(l.problems, 3)}.`)
    if (parts.length === 0) {
      out.push(row('legacy-starters', 'bypass', legacy, 'pass', 'No scheduled task, Startup item, Run key or running winws.exe outside this app was found.'))
    } else {
      out.push(row('legacy-starters', 'bypass', legacy, 'warn', parts.join(' '), 'Open Bypass > Zapret in the app to see each one with the exact command to remove it; the app never removes them itself.'))
    }
  }
  return out
}

function checkPresentMon(s: DoctorSnapshot): DoctorCheck {
  const title = 'FPS capture (PresentMon)'
  const id = 'presentmon'
  if (!s.fpsCapture.ok) return unreadable(id, 'overlay', title, s.fpsCapture.error, 'warn', 'Run the check again.')
  const f = s.fpsCapture.value
  if (!f.exists) {
    return row(id, 'overlay', title, 'fail', `PresentMon.exe is missing from the app's files (${f.sourceFile}), so the overlay cannot show FPS.`, 'Reinstall Game Control Center.')
  }
  if (f.sha256?.toLowerCase() !== PRESENTMON_SHA256) {
    return row(
      id,
      'overlay',
      title,
      'fail',
      `The shipped PresentMon.exe is not the build this app expects (SHA-256 ${f.sha256 ? short(f.sha256) : 'unknown'}, expected ${short(PRESENTMON_SHA256)}). The helper refuses to run it.`,
      'Reinstall Game Control Center.'
    )
  }
  if (f.signatureProblem !== null) {
    return row(id, 'overlay', title, 'fail', `The shipped PresentMon.exe failed the signature check: ${f.signatureProblem}`, 'Reinstall Game Control Center.')
  }
  const file = f.signatureNote
    ? `PresentMon ${PRESENTMON_VERSION} is present and its SHA-256 matches; ${f.signatureNote}.`
    : `PresentMon ${PRESENTMON_VERSION} is present, its SHA-256 matches and it is signed by ${PRESENTMON_SIGNER}.`
  const h = s.helper
  if (h.state === 'connected') return row(id, 'overlay', title, 'pass', `${file} The admin helper is connected, so FPS capture is ready.`)
  if (h.state === 'installed' || h.state === 'starting') {
    return row(id, 'overlay', title, 'pass', `${file} The admin helper is set up and starts by itself when a game runs with the overlay shown.`)
  }
  if (h.state === 'safe-mode') return row(id, 'overlay', title, 'warn', `${file} Safe mode keeps the admin helper off, so there is no FPS capture.`, 'Start the app normally.')
  if (h.state === 'not-installed') {
    return row(id, 'overlay', title, 'warn', `${file} The admin helper is not set up, and PresentMon needs admin rights to read frame events, so the overlay shows no FPS.`, 'Set up the admin helper in Settings.')
  }
  return row(id, 'overlay', title, 'warn', `${file} The admin helper has a problem${h.message ? `: ${h.message}` : '.'}`, 'Open Settings > Open helper log, then run the helper setup again.')
}

function checkHotkeys(s: DoctorSnapshot): DoctorCheck {
  const title = 'Overlay, gamma and crosshair hotkeys'
  const entries = (['overlay', 'gamma', 'crosshair'] as const).flatMap((k) => (s.hotkeys[k] ? [`${k}: ${s.hotkeys[k]}`] : []))
  if (entries.length === 0) return row('hotkeys', 'overlay', title, 'pass', 'All three hotkeys are registered and no other app holds them.')
  return row('hotkeys', 'overlay', title, 'warn', entries.join(' '), 'Choose another key for it in Settings, or close the app that holds the key.')
}

function checkDataFile(f: DataFileProbe): DoctorCheck {
  const id = `file-${f.name}`
  const title = `${f.name} (${f.label})`
  if (!f.result.ok) return unreadable(id, 'data', title, f.result.error, 'fail', 'Check that the file is not locked or protected, then run the check again.')
  const v = f.result.value
  if (v === null) {
    if (f.required) return row(id, 'data', title, 'fail', 'The file does not exist.', 'Restart the app (it creates a default file), or restore it from a backup on this page.')
    return row(id, 'data', title, 'pass', 'Not created yet: nothing has been saved on that page.')
  }
  if (v.state === 'invalid') {
    return row(id, 'data', title, 'fail', `The file is not valid: ${v.reason}.`, 'Restore it from a backup file on this page, or keep a copy of the file and let the app start it fresh.')
  }
  if (v.state === 'newer') {
    return row(id, 'data', title, 'fail', `It was written by a newer app (file version ${v.version}, this app understands up to ${v.known}).`, 'Update the app, or restore an older backup. Nothing was changed.')
  }
  return row(id, 'data', title, 'pass', `Readable, version ${v.version}: ${v.summary.join(', ')}.`)
}

function checkPower(s: DoctorSnapshot): DoctorCheck {
  const title = 'Windows power plan'
  if (!s.powerPlan.ok) return unreadable('power-plan', 'system', title, s.powerPlan.error, 'warn', 'Run the check again; powercfg.exe should be available on Windows.')
  const p = s.powerPlan.value
  if (p.guid === POWER_SAVER_GUID) {
    return row('power-plan', 'system', title, 'warn', `The active plan is "${p.name}", which lowers CPU speed.`, 'Switch to Balanced or High performance in Windows power settings, or set a game boost to switch the plan while you play.')
  }
  return row('power-plan', 'system', title, 'pass', `The active plan is "${p.name}".`)
}

function checkGameMode(s: DoctorSnapshot): DoctorCheck {
  const title = 'Windows Game Mode'
  if (!s.gameMode.ok) return unreadable('game-mode', 'system', title, s.gameMode.error, 'warn', 'Run the check again, or look in Windows Settings > Gaming > Game Mode.')
  if (s.gameMode.value === 0) return row('game-mode', 'system', title, 'warn', 'Game Mode is turned off for your user.', 'Turn it on in Windows Settings > Gaming > Game Mode.')
  if (s.gameMode.value === null) return row('game-mode', 'system', title, 'pass', 'The setting has not been changed, so Windows uses its default (on).')
  return row('game-mode', 'system', title, 'pass', 'Game Mode is on.')
}

function checkSpace(s: DoctorSnapshot): DoctorCheck {
  const title = 'Free space on the system drive'
  if (!s.freeSpace.ok) return unreadable('disk-space', 'system', title, s.freeSpace.error, 'warn', 'Run the check again.')
  const { drive, freeBytes, totalBytes } = s.freeSpace.value
  const free = (freeBytes / GIB).toFixed(1)
  const total = (totalBytes / GIB).toFixed(0)
  const text = `${drive} has ${free} GB free of ${total} GB.`
  if (freeBytes < LOW_SPACE_FAIL_BYTES) return row('disk-space', 'system', title, 'fail', `${text} That is very little; Windows and games can fail.`, 'Free space now: Tools > Disk cleaner shows what can be removed safely.')
  if (freeBytes < LOW_SPACE_WARN_BYTES) return row('disk-space', 'system', title, 'warn', `${text} That is getting low.`, 'Tools > Disk cleaner and the Space viewer show what takes the room.')
  return row('disk-space', 'system', title, 'pass', text)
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
