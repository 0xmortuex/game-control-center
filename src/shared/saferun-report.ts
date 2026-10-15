/**
 * Reads what the recorder inside the sandbox wrote and turns it into a plain-English report.
 *
 * The text comes out of a folder the tested program could write to, so every line is treated as
 * untrusted: a size and line cap, one JSON object per line checked against a strict shape, strings
 * cut short with control characters removed, anything that does not match counted and dropped
 * (and said so in the report). Nothing here runs or renders anything.
 *
 * Pure: no files, no clock, no Electron.
 */
import { z } from 'zod'
import { QUIET_NOTE, type RunRecord } from './saferun'

// saferun: begin

export const MAX_EVENTS_BYTES = 4 * 1024 * 1024
export const MAX_EVENT_LINES = 6000
export const MAX_DONE_BYTES = 4096
export const MAX_ERRORS_BYTES = 16 * 1024
const MAX_LIST = 25

/** Control characters out, length capped. The same cleaning is applied to every string read from the results folder. */
export function cleanText(s: string, max = 400): string {
  // eslint-disable-next-line no-control-regex
  const stripped = s.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
  return stripped.length > max ? `${stripped.slice(0, max)}...` : stripped
}

const str = (max = 400): z.ZodType<string> => z.string().transform((s) => cleanText(s, max))
const t = z.number().min(0).max(100000)

export const eventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('start'), t, runId: str(40).optional(), limitSec: z.number().optional(), internet: z.boolean().optional() }),
  z.object({
    kind: z.literal('process'),
    t,
    pid: z.number().int(),
    ppid: z.number().int(),
    name: str(120),
    path: str(500).nullable().optional(),
    cmd: str(600).nullable().optional(),
    fromSample: z.boolean()
  }),
  z.object({ kind: z.literal('sample-start'), t, pid: z.number().int(), command: str(500) }),
  z.object({ kind: z.literal('sample-exit'), t, exitCode: z.number().int().nullable() }),
  z.object({ kind: z.literal('sample-error'), t, message: str(500) }),
  z.object({ kind: z.literal('file'), t, action: z.enum(['created', 'changed']), path: str(500), size: z.number().min(0) }),
  z.object({ kind: z.literal('runkey'), t, key: str(300), name: str(200), value: str(600) }),
  z.object({ kind: z.literal('task'), t, name: str(300), action: str(600) }),
  z.object({ kind: z.literal('service'), t, name: str(200), path: str(600) }),
  z.object({ kind: z.literal('connection'), t, pid: z.number().int(), process: str(120), remote: str(100), port: z.number().int().min(0).max(65535), state: str(40) }),
  z.object({ kind: z.literal('dns'), t, name: str(253) }),
  z.object({ kind: z.literal('screenshot'), t, file: z.string().regex(/^shot-\d{1,4}s\.png$/) })
])
export type SandboxEvent = z.infer<typeof eventSchema>

export const doneSchema = z
  .object({
    finished: z.boolean(),
    elapsedSec: z.number().min(0).max(100000),
    sampleExited: z.boolean(),
    exitCode: z.number().int().nullable()
  })
  .strict()
export type DoneInfo = z.infer<typeof doneSchema>

export interface ParsedResults {
  events: SandboxEvent[]
  /** Lines that were not one valid event (counted, not shown). */
  rejectedLines: number
  /** True when the file was longer than the line or size cap, so the report is partial. */
  truncated: boolean
  done: DoneInfo | null
  /** Why done.json could not be used, when it was there but wrong. */
  doneProblem: string | null
  /** Lines the recorder wrote about its own problems. */
  recorderProblems: string[]
}

export function parseResults(input: { eventsText: string | null; doneText: string | null; errorsText: string | null; eventsTooBig?: boolean }): ParsedResults {
  const events: SandboxEvent[] = []
  let rejected = 0
  let truncated = input.eventsTooBig === true
  if (input.eventsText !== null) {
    const lines = input.eventsText.split(/\r?\n/)
    let used = 0
    for (const line of lines) {
      if (line.trim() === '') continue
      if (used >= MAX_EVENT_LINES) {
        truncated = true
        break
      }
      used++
      let raw: unknown
      try {
        raw = JSON.parse(line.replace(/^\uFEFF/, ''))
      } catch {
        rejected++
        continue
      }
      const parsed = eventSchema.safeParse(raw)
      if (parsed.success) events.push(parsed.data)
      else rejected++
    }
  }
  let done: DoneInfo | null = null
  let doneProblem: string | null = null
  if (input.doneText !== null) {
    try {
      const d = doneSchema.safeParse(JSON.parse(input.doneText.replace(/^\uFEFF/, '').trim()))
      if (d.success) done = d.data
      else doneProblem = 'the recorder\'s finish note was not in the expected format'
    } catch {
      doneProblem = 'the recorder\'s finish note could not be read'
    }
  }
  const recorderProblems = (input.errorsText ?? '')
    .split(/\r?\n/)
    .map((l) => cleanText(l.trim(), 300))
    .filter((l) => l !== '')
    .slice(0, 20)
  return { events, rejectedLines: rejected, truncated, done, doneProblem, recorderProblems }
}

// ---- classification ----

/** Programs a downloaded file rarely needs to start, and that malware often uses to do its work. */
const SCRIPT_TOOLS = new Set(['powershell.exe', 'pwsh.exe', 'cmd.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe', 'rundll32.exe', 'regsvr32.exe', 'certutil.exe', 'bitsadmin.exe', 'schtasks.exe', 'reg.exe', 'netsh.exe', 'wmic.exe', 'msbuild.exe', 'installutil.exe', 'sc.exe', 'curl.exe', 'vssadmin.exe', 'bcdedit.exe', 'taskkill.exe', 'attrib.exe', 'icacls.exe'])

const EXECUTABLE_EXT = /\.(exe|dll|sys|scr|bat|cmd|ps1|vbs|vbe|js|jse|wsf|jar|lnk|msi|com|cpl|hta)$/i

/** Windows' own background activity inside a fresh sandbox; not shown as something the file did. */
const NOISE_PATH = /\\AppData\\Local\\(Microsoft\\(Windows\\(WebCache|INetCache|INetCookies|Explorer|Caches|History|Notifications|UsrClass|WER|Themes|Fonts)|Edge|OneDrive|Windows Defender)|Packages|Temp\\(MpCmdRun|Low)|D3DSCache|CrashDumps)|\\ProgramData\\Microsoft\\(Windows Defender|Windows\\(WER|Caches|AppRepository|Start Menu\\Programs\\StartUp\\desktop\.ini)|Search|Diagnosis|Network)/i

const STARTUP_FOLDER = /\\Start Menu\\Programs\\Startup\\/i

export type Location = 'startup-folder' | 'desktop' | 'documents' | 'appdata' | 'temp' | 'programdata' | 'program-files' | 'public' | 'other'

export function locationOf(path: string): Location {
  if (STARTUP_FOLDER.test(path)) return 'startup-folder'
  if (/\\AppData\\Local\\Temp\\/i.test(path) || /\\Windows\\Temp\\/i.test(path)) return 'temp'
  if (/\\Desktop\\/i.test(path)) return 'desktop'
  if (/\\Documents\\/i.test(path)) return 'documents'
  if (/\\AppData\\/i.test(path)) return 'appdata'
  if (/^[A-Za-z]:\\ProgramData\\/i.test(path)) return 'programdata'
  if (/^[A-Za-z]:\\Program Files/i.test(path)) return 'program-files'
  if (/^[A-Za-z]:\\Users\\Public\\/i.test(path)) return 'public'
  return 'other'
}

const LOCATION_LABEL: Record<Location, string> = {
  'startup-folder': 'the Windows Startup folder',
  desktop: 'the desktop',
  documents: 'Documents',
  appdata: 'AppData',
  temp: 'a Temp folder',
  programdata: 'ProgramData',
  'program-files': 'Program Files',
  public: 'the shared Public folder',
  other: 'another folder'
}

export function isNoisePath(path: string): boolean {
  return NOISE_PATH.test(path)
}

// ---- the report ----

export type VerdictLevel = 'none' | 'seen' | 'notable'
export type VerdictId = 'ran' | 'startup' | 'persist' | 'spawn' | 'contact' | 'drop'

export interface Verdict {
  id: VerdictId
  title: string
  level: VerdictLevel
  summary: string
  items: string[]
  /** Items beyond the list cap. */
  more: number
}

export interface ReportProcess {
  pid: number
  name: string
  path: string | null
  cmd: string | null
  fromSample: boolean
  atSec: number
}
export interface ReportFile {
  action: 'created' | 'changed'
  path: string
  size: number
  location: Location
}
export interface ReportConnection {
  process: string
  remote: string
  port: number
  state: string
}

export type Outcome = 'finished' | 'time-limit-closed' | 'closed-early' | 'cancelled' | 'no-data'

export interface Report {
  outcome: Outcome
  /** One sentence for the top of the report. */
  headline: string
  /** Number of verdicts at level "notable". */
  notableCount: number
  /** How long it was watched, when known. */
  watchedSec: number | null
  verdicts: Verdict[]
  processes: ReportProcess[]
  files: ReportFile[]
  connections: ReportConnection[]
  dnsNames: string[]
  screenshots: string[]
  /** Things about the recording itself the reader should know (what it could not see, what was ignored). */
  notes: string[]
  disclaimer: string
}

export interface ScreenshotView {
  name: string
  dataUrl: string
}

export interface RunReportView {
  run: RunRecord
  report: Report
  screenshots: ScreenshotView[]
}

export interface ReportInput {
  parsed: ParsedResults
  fileName: string
  allowInternet: boolean
  limitSec: number
  /** How the host ended the watch: the sandbox closed itself, the host closed it at the limit, or the person pressed stop. */
  ended: 'self' | 'host-limit' | 'cancelled' | 'window-closed'
  /** Names of screenshot files that exist in the results folder (already checked as PNG files). */
  screenshotFiles: string[]
}

function list(items: string[]): { items: string[]; more: number } {
  const unique = [...new Set(items)]
  return { items: unique.slice(0, MAX_LIST), more: Math.max(0, unique.length - MAX_LIST) }
}

function sizeText(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

export function buildReport(input: ReportInput): Report {
  const { parsed } = input
  const ev = parsed.events
  const notes: string[] = []

  const sampleStart = ev.find((e) => e.kind === 'sample-start')
  const sampleError = ev.find((e) => e.kind === 'sample-error')
  const sampleExit = ev.find((e) => e.kind === 'sample-exit')

  let outcome: Outcome
  if (ev.length === 0 && parsed.done === null) outcome = 'no-data'
  else if (input.ended === 'cancelled') outcome = 'cancelled'
  else if (parsed.done?.finished) outcome = 'finished'
  else if (input.ended === 'host-limit') outcome = 'time-limit-closed'
  else outcome = 'closed-early'

  const watchedSec = parsed.done?.elapsedSec ?? (ev.length > 0 ? Math.max(...ev.map((e) => e.t)) : null)

  // processes
  const procEvents = ev.filter((e): e is Extract<SandboxEvent, { kind: 'process' }> => e.kind === 'process')
  const processes: ReportProcess[] = procEvents.slice(0, 300).map((p) => ({ pid: p.pid, name: p.name, path: p.path ?? null, cmd: p.cmd ?? null, fromSample: p.fromSample, atSec: p.t }))
  const started = processes.filter((p) => p.fromSample && p.pid !== sampleStart?.pid)
  const tools = started.filter((p) => SCRIPT_TOOLS.has(p.name.toLowerCase()))

  // files
  const fileEvents = ev.filter((e): e is Extract<SandboxEvent, { kind: 'file' }> => e.kind === 'file')
  let noiseFiles = 0
  const files: ReportFile[] = []
  for (const f of fileEvents) {
    if (isNoisePath(f.path)) {
      noiseFiles++
      continue
    }
    files.push({ action: f.action, path: f.path, size: f.size, location: locationOf(f.path) })
  }
  const created = files.filter((f) => f.action === 'created')
  const changed = files.filter((f) => f.action === 'changed')
  const droppedPrograms = created.filter((f) => EXECUTABLE_EXT.test(f.path))

  // startup / persistence
  const runKeys = ev.filter((e): e is Extract<SandboxEvent, { kind: 'runkey' }> => e.kind === 'runkey')
  const startupFolderFiles = created.filter((f) => f.location === 'startup-folder')
  const tasks = ev.filter((e): e is Extract<SandboxEvent, { kind: 'task' }> => e.kind === 'task')
  const services = ev.filter((e): e is Extract<SandboxEvent, { kind: 'service' }> => e.kind === 'service')

  // network
  const conns = ev.filter((e): e is Extract<SandboxEvent, { kind: 'connection' }> => e.kind === 'connection')
  const connections: ReportConnection[] = conns.slice(0, 200).map((c) => ({ process: c.process, remote: c.remote, port: c.port, state: c.state }))
  const dnsNames = [...new Set(ev.filter((e): e is Extract<SandboxEvent, { kind: 'dns' }> => e.kind === 'dns').map((d) => d.name))].slice(0, 100)

  const verdicts: Verdict[] = []

  // ran
  {
    let level: VerdictLevel = 'none'
    let summary: string
    if (sampleError) {
      level = 'seen'
      summary = `It did not start inside the sandbox: ${sampleError.message}`
    } else if (!sampleStart) {
      summary = outcome === 'no-data' ? 'The sandbox did not report back, so it is not known whether the file started.' : 'The recorder did not report starting the file.'
    } else if (sampleExit) {
      summary = `It started, and it ended on its own${sampleExit.exitCode !== null ? ` (exit code ${sampleExit.exitCode})` : ''} after about ${Math.round(sampleExit.t)} seconds.`
    } else {
      summary = 'It started and was still running when the watch ended.'
    }
    verdicts.push({ id: 'ran', title: 'Did it start?', level, summary, items: [], more: 0 })
  }

  // startup
  {
    const lines = [
      ...runKeys.map((r) => `Run entry "${r.name}" in ${r.key.replace(/^HK(CU|LM):\\/, 'HK$1\\')}: ${r.value}`),
      ...startupFolderFiles.map((f) => `File put in the Startup folder: ${f.path}`)
    ]
    const l = list(lines)
    verdicts.push(
      lines.length === 0
        ? { id: 'startup', title: 'Start with Windows', level: 'none', summary: 'Nothing was seen asking to start with Windows (Run keys and the Startup folder).', items: [], more: 0 }
        : { id: 'startup', title: 'Start with Windows', level: 'notable', summary: `It set up ${plural(lines.length, 'way')} to start itself every time Windows starts.`, ...l }
    )
  }

  // persist
  {
    const lines = [...tasks.map((t) => `Scheduled task "${t.name}": ${t.action || 'no action shown'}`), ...services.map((s) => `Service "${s.name}": ${s.path || 'no path shown'}`)]
    const l = list(lines)
    verdicts.push(
      lines.length === 0
        ? { id: 'persist', title: 'Staying on the PC', level: 'none', summary: 'No new scheduled task or Windows service was seen.', items: [], more: 0 }
        : { id: 'persist', title: 'Staying on the PC', level: 'notable', summary: `It created ${plural(tasks.length, 'scheduled task')} and ${plural(services.length, 'service')}, which keep a program running or coming back.`, ...l }
    )
  }

  // spawn
  {
    const lines = started.map((p) => `${p.name}${p.cmd ? `: ${p.cmd}` : p.path ? `: ${p.path}` : ''}`)
    const l = list(lines)
    if (started.length === 0) {
      verdicts.push({ id: 'spawn', title: 'Other programs it started', level: 'none', summary: 'It did not start any other program that was seen.', items: [], more: 0 })
    } else if (tools.length > 0) {
      const names = [...new Set(tools.map((p) => p.name.toLowerCase()))].join(', ')
      verdicts.push({ id: 'spawn', title: 'Other programs it started', level: 'notable', summary: `It started ${plural(started.length, 'other program')}, including Windows tools that are often used to change settings or download things (${names}).`, ...l })
    } else {
      verdicts.push({ id: 'spawn', title: 'Other programs it started', level: 'seen', summary: `It started ${plural(started.length, 'other program')}.`, ...l })
    }
  }

  // contact
  {
    const names = dnsNames.map((n) => `Looked up the name ${n}`)
    const targets = connections.map((c) => `${c.process || 'a program'} -> ${c.remote}:${c.port} (${c.state})`)
    const lines = [...names, ...targets]
    const l = list(lines)
    if (lines.length === 0) {
      verdicts.push({
        id: 'contact',
        title: 'Contacting the internet',
        level: 'none',
        summary: input.allowInternet ? 'No outgoing connection or name lookup was seen.' : 'The internet was off for this run, and no attempt to reach it was seen.',
        items: [],
        more: 0
      })
    } else if (input.allowInternet) {
      verdicts.push({ id: 'contact', title: 'Contacting the internet', level: 'seen', summary: `It tried to reach ${plural(connections.length, 'address', 'addresses')} and looked up ${plural(dnsNames.length, 'name')}.`, ...l })
    } else {
      verdicts.push({
        id: 'contact',
        title: 'Contacting the internet',
        level: 'notable',
        summary: `The internet was off, but it still tried to reach ${plural(connections.length, 'address', 'addresses')} and looked up ${plural(dnsNames.length, 'name')}. Nothing got through.`,
        ...l
      })
    }
  }

  // drop
  {
    const byLocation = new Map<Location, number>()
    for (const f of created) byLocation.set(f.location, (byLocation.get(f.location) ?? 0) + 1)
    const where = [...byLocation.entries()].map(([loc, n]) => `${plural(n, 'file')} in ${LOCATION_LABEL[loc]}`)
    const lines = [
      ...droppedPrograms.map((f) => `Program file written: ${f.path} (${sizeText(f.size)})`),
      ...created.filter((f) => !EXECUTABLE_EXT.test(f.path)).map((f) => `File written: ${f.path} (${sizeText(f.size)})`),
      ...changed.map((f) => `File changed: ${f.path}`)
    ]
    const l = list(lines)
    if (created.length === 0 && changed.length === 0) {
      verdicts.push({ id: 'drop', title: 'Files it wrote', level: 'none', summary: 'No new or changed files were seen in the places that are watched (desktop, Documents, AppData, Temp, ProgramData, Program Files).', items: [], more: 0 })
    } else if (droppedPrograms.length > 0) {
      verdicts.push({ id: 'drop', title: 'Files it wrote', level: 'notable', summary: `It wrote ${plural(created.length, 'new file')} (${where.join(', ')}), ${plural(droppedPrograms.length, 'of them a program or script', 'of them programs or scripts')}.`, ...l })
    } else {
      verdicts.push({ id: 'drop', title: 'Files it wrote', level: 'seen', summary: `It wrote ${plural(created.length, 'new file')}${where.length > 0 ? ` (${where.join(', ')})` : ''} and changed ${plural(changed.length, 'file')}.`, ...l })
    }
  }

  const notable = verdicts.filter((v) => v.level === 'notable')
  const notableCount = notable.length

  // notes about the recording itself
  if (outcome === 'no-data') notes.push('Nothing came back from the sandbox. It may not have started, or it was closed before it could record anything.')
  if (outcome === 'closed-early') notes.push('The sandbox was closed before the recorder finished, so the last moments may be missing.')
  if (outcome === 'time-limit-closed') notes.push('The sandbox did not finish by itself in time, so Game Control Center closed it. Events after that point are not in this report.')
  if (outcome === 'cancelled') notes.push('You stopped this run before it finished, so what is shown is partial.')
  if (!input.allowInternet) notes.push('Internet was off. Anything the file would only do online (download a second stage, phone home) could not happen, so it shows only as an attempt.')
  if (noiseFiles > 0) notes.push(`${plural(noiseFiles, 'file')} written by Windows itself (caches and Defender) ${noiseFiles === 1 ? 'was' : 'were'} left out.`)
  if (parsed.rejectedLines > 0) notes.push(`${plural(parsed.rejectedLines, 'line')} in the recorder's log did not look like a recorded event and ${parsed.rejectedLines === 1 ? 'was' : 'were'} ignored.`)
  if (parsed.truncated) notes.push('The log was longer than the limit this page reads, so only the first part is shown.')
  if (parsed.doneProblem) notes.push(`The sandbox's finish note was ignored: ${parsed.doneProblem}.`)
  for (const p of parsed.recorderProblems) notes.push(`Recorder problem: ${p}`)
  notes.push('The recorder looks at the desktop, Documents, AppData, ProgramData, Program Files, Run keys, scheduled tasks, services, processes and network connections every few seconds. A very short action between two looks can be missed, and anything inside the sandbox that is not in that list is not seen.')

  let headline: string
  if (outcome === 'no-data') headline = 'No result: the sandbox did not report back.'
  else if (notableCount === 0) headline = `Nothing that needs a closer look was seen${watchedSec !== null ? ` in ${Math.round(watchedSec)} seconds` : ''}.`
  else headline = `${plural(notableCount, 'thing')} worth a closer look. The sections marked below say what.`

  return {
    outcome,
    headline,
    notableCount,
    watchedSec,
    verdicts,
    processes,
    files: files.slice(0, 300),
    connections,
    dnsNames,
    screenshots: input.screenshotFiles.filter((f) => /^shot-\d{1,4}s\.png$/.test(f)).sort((a, b) => parseInt(a.slice(5), 10) - parseInt(b.slice(5), 10)),
    notes,
    disclaimer: QUIET_NOTE
  }
}

// ---- masked export ----

export interface ExportMeta {
  fileName: string
  sha256: string
  startedAt: string
  allowInternet: boolean
  limitSec: number
  signature: string | null
}

const LEVEL_WORD: Record<VerdictLevel, string> = { none: 'Nothing seen', seen: 'Seen', notable: 'Worth a closer look' }

/** A plain-text report. The caller passes it through the Doctor's redactor before it is saved. */
export function reportToText(report: Report, meta: ExportMeta): string {
  const out: string[] = []
  out.push('Safe Run report (Game Control Center)')
  out.push('=====================================')
  out.push(`File: ${meta.fileName}`)
  out.push(`SHA-256: ${meta.sha256}`)
  if (meta.signature) out.push(`Signature: ${meta.signature}`)
  out.push(`Run: ${meta.startedAt}`)
  out.push(`Internet in the sandbox: ${meta.allowInternet ? 'allowed' : 'off'}`)
  out.push(`Time limit: ${meta.limitSec} seconds${report.watchedSec !== null ? `, watched ${Math.round(report.watchedSec)} seconds` : ''}`)
  out.push('')
  out.push(report.headline)
  out.push(report.disclaimer)
  out.push('')
  for (const v of report.verdicts) {
    out.push(`${v.title}: ${LEVEL_WORD[v.level]}`)
    out.push(`  ${v.summary}`)
    for (const i of v.items) out.push(`  - ${i}`)
    if (v.more > 0) out.push(`  ... and ${v.more} more`)
    out.push('')
  }
  if (report.notes.length > 0) {
    out.push('About this recording')
    for (const n of report.notes) out.push(`  - ${n}`)
    out.push('')
  }
  out.push('Names and paths from this PC are masked. Read it once before you share it.')
  return out.join('\r\n')
}

// saferun: end
