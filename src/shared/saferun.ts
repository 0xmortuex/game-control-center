/**
 * Safe Run: try an untrusted downloaded program inside Windows Sandbox (the built-in disposable
 * virtual machine) instead of on the real PC, and read what it did.
 *
 * Everything here is pure (no files, no processes, no Electron): the data file, the file-name and
 * path checks, the .wsb configuration the sandbox is started from, and how "is Windows Sandbox
 * available" is worked out from facts the main process reads. The recorder script that runs INSIDE
 * the sandbox is in saferun-guest.ts; reading what it wrote is in saferun-report.ts.
 *
 * Rules this feature keeps (also in the README):
 *  - The host never executes the chosen file. It is copied into a throwaway folder and that folder
 *    is mapped READ-ONLY into the sandbox, where the recorder copies it to the sandbox desktop and
 *    starts it.
 *  - Networking is off unless the person ticks "allow internet". Clipboard, printers, audio, video
 *    input and the GPU are not shared. Protected client mode is on.
 *  - Nothing is enabled for the person: if Windows Sandbox is off, this explains how they turn it
 *    on themselves. No admin rights are asked for.
 *  - The ONE writable folder is the results folder. What comes out of it is untrusted text: it is
 *    read with size limits, only from known file names, and never executed.
 *  - A quiet run does not prove a file is safe. Every report says so.
 */
import { z } from 'zod'
import type { Translate } from './i18n'

// saferun: begin

export const SAFERUN_FILE = 'saferun.json'
export const SAFERUN_FILE_VERSION = 1
/** Folder under the app's data directory: one sub-folder per run. */
export const SAFERUN_DIR = 'saferun'
/** Runs kept (with their results folders); the oldest is deleted when a new one starts. */
export const MAX_RUNS = 20
/** A file larger than this is refused (it is copied once on this PC and again inside the sandbox). */
export const MAX_SAMPLE_BYTES = 512 * 1024 * 1024
export const MAX_NAME_CHARS = 100

/** Seconds the sandbox is watched. The recorder ends the run itself at this time and shuts the sandbox down. */
export const LIMIT_CHOICES_SEC = [60, 120, 300, 600] as const
export const DEFAULT_LIMIT_SEC = 120
/** Extra seconds past the limit the host waits (the sandbox needs a while to start) before it closes the window it opened. */
export const BOOT_GRACE_SEC = 150
/** Seconds into the run at which the recorder takes a screenshot (those past the limit are skipped). */
export const SHOT_SECONDS = [5, 30, 60] as const

/** Where the sandbox sees the two mapped folders. */
export const GUEST_INPUT_DIR = 'C:\\SafeRun\\guest'
export const GUEST_RESULTS_DIR = 'C:\\SafeRun\\results'
export const GUEST_RECORDER = `${GUEST_INPUT_DIR}\\recorder.ps1`
/** Names the recorder writes into the results folder; nothing else in that folder is read. */
export const RESULT_EVENTS = 'events.jsonl'
export const RESULT_DONE = 'done.json'
export const RESULT_ERRORS = 'recorder-errors.txt'
export const SHOT_NAME_RE = /^shot-\d{1,4}s\.png$/


/** File types a run can start. Archives are refused: opening one is exactly what this feature keeps off the real PC. */
export const SAMPLE_EXTENSIONS = ['.exe', '.msi', '.bat', '.cmd', '.ps1', '.vbs', '.js', '.jar', '.scr'] as const
export type SampleExtension = (typeof SAMPLE_EXTENSIONS)[number]

export class SafeRunError extends Error {
  override name = 'SafeRunError'
}

// ---- file checks ----

const RESERVED_NAMES = new Set(['con', 'prn', 'aux', 'nul', ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`), ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`)])

/** Names of anti-cheat programs and drivers. They refuse to run in a virtual machine and are not something to test here. */
const ANTICHEAT_NAME_RE = /^(easyanticheat|eac_?launcher|beservice|battleye|beclient|vgc|vgk|vgtray|pnkbstr|punkbuster|faceit|esea|eaanticheat|gameguard|nprotect|xigncode|xhunter|equ8|ricochet|mhyprot)/i

/** Folder names that mean "part of an installed game or a game launcher". */
const GAME_PATH_RE = /[\\/](steamapps|epic games|riot games|gog galaxy|ubisoft game launcher|battle\.net|origin games)[\\/]/i

export function extensionOf(name: string): string {
  const i = name.lastIndexOf('.')
  return i <= 0 ? '' : name.slice(i).toLowerCase()
}

/**
 * Plain-sentence reason a file NAME cannot be used, or null. The name travels into the sandbox
 * only inside a JSON file the recorder reads, but it is also a path segment on this PC, so it is
 * held to the same rules Windows applies to file names.
 */
export function sampleNameProblem(name: string, t: Translate): string | null {
  if (name === '') return t('saferun.name.empty')
  if (name.length > MAX_NAME_CHARS) return t('saferun.name.tooLong', { max: MAX_NAME_CHARS })
  // eslint-disable-next-line no-control-regex
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name)) return t('saferun.name.badChar')
  if (/^[ .]|[ .]$/.test(name)) return t('saferun.name.edge')
  const stem = name.slice(0, name.length - extensionOf(name).length).toLowerCase()
  if (RESERVED_NAMES.has(stem)) return t('saferun.name.reserved', { name })
  const ext = extensionOf(name)
  if (ext === '') return t('saferun.name.noExt')
  if (!(SAMPLE_EXTENSIONS as readonly string[]).includes(ext)) {
    if (ext === '.zip' || ext === '.rar' || ext === '.7z') {
      return t('saferun.name.archive', { ext })
    }
    return t('saferun.name.badExt', { ext, list: SAMPLE_EXTENSIONS.join(' ') })
  }
  return null
}

export interface SampleWarnings {
  /** True when the file name is an anti-cheat program: the run is refused. */
  antiCheat: boolean
  /** True when the path looks like part of an installed game. */
  gamePath: boolean
}

export function sampleWarnings(fullPath: string): SampleWarnings {
  const base = fullPath.split(/[\\/]/).pop() ?? fullPath
  return { antiCheat: ANTICHEAT_NAME_RE.test(base), gamePath: GAME_PATH_RE.test(fullPath) }
}


// ---- the .wsb configuration ----

export function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

/**
 * A folder on this PC that may be mapped into the sandbox: an absolute drive path, no network
 * share, no ".." step, no quote or control character. Raises with a sentence.
 */
export function assertMappableFolder(dir: string, t: Translate): void {
  if (!/^[A-Za-z]:\\/.test(dir)) throw new SafeRunError(t('saferun.folder.notDrive', { dir }))
  // eslint-disable-next-line no-control-regex
  if (/[<>"|?*\u0000-\u001f]/.test(dir)) throw new SafeRunError(t('saferun.folder.badChar'))
  if (dir.split('\\').some((seg) => seg === '..')) throw new SafeRunError(t('saferun.folder.upLevel'))
}

export interface WsbOptions {
  /** Read-only: recorder.ps1, config.json and the file to test. */
  inputDir: string
  /** Writable: the only way anything comes back. */
  resultsDir: string
  allowInternet: boolean
  memoryMb?: number
}

/** The .wsb file text. Nothing typed by the person goes into the command; the folder paths are validated and escaped. */
export function buildWsb(o: WsbOptions, t: Translate): string {
  assertMappableFolder(o.inputDir, t)
  assertMappableFolder(o.resultsDir, t)
  if (o.inputDir.toLowerCase() === o.resultsDir.toLowerCase()) throw new SafeRunError(t('saferun.wsb.sameFolders'))
  const memory = o.memoryMb ?? 4096
  if (!Number.isInteger(memory) || memory < 2048 || memory > 16384) throw new SafeRunError(t('saferun.wsb.memory'))
  const command = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${GUEST_RECORDER}`
  return [
    '<Configuration>',
    '  <VGpu>Disable</VGpu>',
    `  <Networking>${o.allowInternet ? 'Default' : 'Disable'}</Networking>`,
    '  <AudioInput>Disable</AudioInput>',
    '  <VideoInput>Disable</VideoInput>',
    '  <ProtectedClient>Enable</ProtectedClient>',
    '  <PrinterRedirection>Disable</PrinterRedirection>',
    '  <ClipboardRedirection>Disable</ClipboardRedirection>',
    `  <MemoryInMB>${memory}</MemoryInMB>`,
    '  <MappedFolders>',
    '    <MappedFolder>',
    `      <HostFolder>${escapeXml(o.inputDir)}</HostFolder>`,
    `      <SandboxFolder>${escapeXml(GUEST_INPUT_DIR)}</SandboxFolder>`,
    '      <ReadOnly>true</ReadOnly>',
    '    </MappedFolder>',
    '    <MappedFolder>',
    `      <HostFolder>${escapeXml(o.resultsDir)}</HostFolder>`,
    `      <SandboxFolder>${escapeXml(GUEST_RESULTS_DIR)}</SandboxFolder>`,
    '      <ReadOnly>false</ReadOnly>',
    '    </MappedFolder>',
    '  </MappedFolders>',
    '  <LogonCommand>',
    `    <Command>${escapeXml(command)}</Command>`,
    '  </LogonCommand>',
    '</Configuration>',
    ''
  ].join('\r\n')
}

/** What the recorder reads from config.json inside the sandbox. */
export interface GuestConfig {
  runId: string
  fileName: string
  ext: string
  limitSec: number
  allowInternet: boolean
  shots: number[]
}

export function buildGuestConfig(o: { runId: string; fileName: string; limitSec: number; allowInternet: boolean }, t: Translate): GuestConfig {
  const problem = sampleNameProblem(o.fileName, t)
  if (problem) throw new SafeRunError(problem)
  if (!(LIMIT_CHOICES_SEC as readonly number[]).includes(o.limitSec)) throw new SafeRunError(t('saferun.config.limit', { list: LIMIT_CHOICES_SEC.join(', ') }))
  return {
    runId: o.runId,
    fileName: o.fileName,
    ext: extensionOf(o.fileName),
    limitSec: o.limitSec,
    allowInternet: o.allowInternet,
    shots: SHOT_SECONDS.filter((s) => s < o.limitSec)
  }
}

// ---- is Windows Sandbox available ----

export type FeatureState = 'ready' | 'not-enabled' | 'unsupported-edition' | 'not-windows'

export interface FeatureStatus {
  state: FeatureState
  /** The Windows edition id read from the registry (Professional, Core, ...), or null when it could not be read. */
  edition: string | null
  /** Full path of WindowsSandbox.exe when it exists. */
  exePath: string | null
  /** One plain sentence, in the language of the moment it was read. */
  message: string
  /** What the person does themselves when it is not ready. Empty when ready. */
  steps: string[]
  /** Things that could not be read, in words. */
  problems: string[]
}

export interface FeatureFacts {
  platform: string
  /** The Windows folder, e.g. C:\Windows. */
  windir: string
  /** True when System32\WindowsSandbox.exe exists. */
  exeExists: boolean
  /** EditionID from the registry, or null when it could not be read (then `editionProblem` says why). */
  edition: string | null
  editionProblem: string | null
}


const EDITIONS_WITH_SANDBOX = /^(Professional|ProfessionalWorkstation|ProfessionalEducation|Enterprise|EnterpriseS|Education|ServerStandard|ServerDatacenter)/i

export function interpretFeature(f: FeatureFacts, t: Translate): FeatureStatus {
  const problems: string[] = []
  if (f.editionProblem) problems.push(f.editionProblem)
  const exePath = f.exeExists ? `${f.windir.replace(/[\\/]+$/, '')}\\System32\\WindowsSandbox.exe` : null
  if (f.platform !== 'win32') {
    return { state: 'not-windows', edition: null, exePath: null, message: t('saferun.feature.notWindows'), steps: [], problems }
  }
  if (f.exeExists) {
    return { state: 'ready', edition: f.edition, exePath, message: t('saferun.feature.ready'), steps: [], problems }
  }
  if (f.edition !== null && !EDITIONS_WITH_SANDBOX.test(f.edition)) {
    return {
      state: 'unsupported-edition',
      edition: f.edition,
      exePath: null,
      message: t('saferun.feature.edition', { edition: f.edition }),
      steps: [],
      problems
    }
  }
  return {
    state: 'not-enabled',
    edition: f.edition,
    exePath: null,
    message: t('saferun.feature.notEnabled'),
    steps: [t('saferun.feature.step1'), t('saferun.feature.step2'), t('saferun.feature.step3'), t('saferun.feature.step4')],

    problems
  }
}

// ---- the data file ----

export const RUN_ID_RE = /^sr-[a-z0-9]{4,12}-[a-z0-9]{1,6}$/

export const RUN_STATES = ['running', 'finished', 'time-limit-closed', 'closed-early', 'cancelled', 'failed', 'interrupted'] as const
export type RunState = (typeof RUN_STATES)[number]

export const runRecordSchema = z
  .object({
    id: z.string().regex(RUN_ID_RE),
    startedAt: z.iso.datetime({ offset: true }),
    endedAt: z.iso.datetime({ offset: true }).nullable(),
    fileName: z.string().min(1).max(MAX_NAME_CHARS),
    sizeBytes: z.number().int().min(0).max(MAX_SAMPLE_BYTES),
    sha256: z.string().regex(/^[0-9A-F]{64}$/),
    allowInternet: z.boolean(),
    limitSec: z.number().int().min(10).max(3600),
    state: z.enum(RUN_STATES),
    error: z.string().max(600).nullable(),
    headline: z.string().max(400).nullable(),
    notableCount: z.number().int().min(0).max(100).nullable(),
    signature: z.object({ status: z.string().max(60), subject: z.string().max(300).nullable() }).strict().nullable()
  })
  .strict()
export type RunRecord = z.infer<typeof runRecordSchema>

export const saferunFileSchema = z
  .object({
    version: z.literal(SAFERUN_FILE_VERSION),
    runs: z.array(runRecordSchema).max(MAX_RUNS)
  })
  .strict()
export type SafeRunFile = z.infer<typeof saferunFileSchema>

export function createDefaultSafeRunFile(): SafeRunFile {
  return { version: SAFERUN_FILE_VERSION, runs: [] }
}

// ---- what the page sees ----

export type ActivePhase = 'starting' | 'running' | 'collecting'

export interface ActiveRun {
  id: string
  fileName: string
  phase: ActivePhase
  startedAt: string
  limitSec: number
  allowInternet: boolean
  /** Plain sentence about what is happening now. */
  note: string
}

export interface SafeRunSnapshot {
  feature: FeatureStatus
  runs: RunRecord[]
  active: ActiveRun | null
  /** saferun.json could not be read: changes are refused until it is moved aside. */
  loadError: string | null
  safeMode: boolean
}

export interface PickedFile {
  name: string
  sizeBytes: number
  sha256: string
  ext: string
  /** Windows' own opinion of the file's signature (Get-AuthenticodeSignature), or why it could not be asked. */
  signature: { status: string; subject: string | null } | { error: string } | null
  warnings: string[]
}

export const startOptionsSchema = z
  .object({
    allowInternet: z.boolean(),
    limitSec: z.union([z.literal(60), z.literal(120), z.literal(300), z.literal(600)])
  })
  .strict()
export type StartOptions = z.infer<typeof startOptionsSchema>

// saferun: end
