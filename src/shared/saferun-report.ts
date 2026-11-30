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
import type { I18n } from './i18n'
import type { RunRecord } from './saferun'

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
  /** Why done.json could not be used, when it was there but wrong: a code, put in words by buildReport. */
  doneProblem: 'format' | 'unreadable' | null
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
  let doneProblem: ParsedResults['doneProblem'] = null
  if (input.doneText !== null) {
    try {
      const d = doneSchema.safeParse(JSON.parse(input.doneText.replace(/^\uFEFF/, '').trim()))
      if (d.success) done = d.data
      else doneProblem = 'format'
    } catch {
      doneProblem = 'unreadable'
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

const LOCATION_KEY = {
  'startup-folder': 'saferun.loc.startupFolder',
  desktop: 'saferun.loc.desktop',
  documents: 'saferun.loc.documents',
  appdata: 'saferun.loc.appdata',
  temp: 'saferun.loc.temp',
  programdata: 'saferun.loc.programdata',
  'program-files': 'saferun.loc.programFiles',
  public: 'saferun.loc.public',
  other: 'saferun.loc.other'
} as const satisfies Record<Location, string>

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

/** The translator and number formatter a report is written with. */
export type ReportI18n = Pick<I18n, 't' | 'fmt'>

function sizeText(n: number, { t, fmt }: ReportI18n): string {
  const one = (v: number): string => fmt.number(v, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false })
  if (n < 1024) return t('saferun.size.b', { n: fmt.number(n, { useGrouping: false }) })
  if (n < 1024 * 1024) return t('saferun.size.kb', { n: one(n / 1024) })
  return t('saferun.size.mb', { n: one(n / 1024 / 1024) })
}

export function buildReport(input: ReportInput, i18n: ReportI18n): Report {
  const { t, fmt } = i18n
  const secs = (n: number): string => fmt.number(Math.round(n))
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
      summary = t('saferun.report.ranError', { error: sampleError.message })
    } else if (!sampleStart) {
      summary = outcome === 'no-data' ? t('saferun.report.ranNoData') : t('saferun.report.ranNoStart')
    } else if (sampleExit) {
      summary =
        sampleExit.exitCode !== null
          ? t('saferun.report.ranEndedCode', { code: sampleExit.exitCode, seconds: secs(sampleExit.t) })
          : t('saferun.report.ranEnded', { seconds: secs(sampleExit.t) })
    } else {
      summary = t('saferun.report.ranStill')
    }
    verdicts.push({ id: 'ran', title: t('saferun.report.ranTitle'), level, summary, items: [], more: 0 })
  }

  // startup
  {
    const lines = [
      ...runKeys.map((r) => t('saferun.report.runEntry', { name: r.name, key: r.key.replace(/^HK(CU|LM):\\/, 'HK$1\\'), value: r.value })),
      ...startupFolderFiles.map((f) => t('saferun.report.startupFile', { path: f.path }))
    ]
    const l = list(lines)
    const title = t('saferun.report.startupTitle')
    verdicts.push(
      lines.length === 0
        ? { id: 'startup', title, level: 'none', summary: t('saferun.report.startupNone'), items: [], more: 0 }
        : { id: 'startup', title, level: 'notable', summary: t('saferun.report.startupSeen', { count: lines.length }), ...l }
    )
  }

  // persist
  {
    const lines = [
      ...tasks.map((k) => t('saferun.report.task', { name: k.name, action: k.action || t('saferun.report.noAction') })),
      ...services.map((s) => t('saferun.report.service', { name: s.name, path: s.path || t('saferun.report.noPath') }))
    ]
    const l = list(lines)
    const title = t('saferun.report.persistTitle')
    verdicts.push(
      lines.length === 0
        ? { id: 'persist', title, level: 'none', summary: t('saferun.report.persistNone'), items: [], more: 0 }
        : {
            id: 'persist',
            title,
            level: 'notable',
            summary: t('saferun.report.persistSeen', { tasks: t('saferun.report.tasks', { count: tasks.length }), services: t('saferun.report.services', { count: services.length }) }),
            ...l
          }
    )
  }

  // spawn
  {
    const lines = started.map((p) => `${p.name}${p.cmd ? `: ${p.cmd}` : p.path ? `: ${p.path}` : ''}`)
    const l = list(lines)
    const title = t('saferun.report.spawnTitle')
    if (started.length === 0) {
      verdicts.push({ id: 'spawn', title, level: 'none', summary: t('saferun.report.spawnNone'), items: [], more: 0 })
    } else if (tools.length > 0) {
      const names = [...new Set(tools.map((p) => p.name.toLowerCase()))].join(', ')
      verdicts.push({ id: 'spawn', title, level: 'notable', summary: t('saferun.report.spawnTools', { count: started.length, names }), ...l })
    } else {
      verdicts.push({ id: 'spawn', title, level: 'seen', summary: t('saferun.report.spawnSeen', { count: started.length }), ...l })
    }
  }

  // contact
  {
    const names = dnsNames.map((n) => t('saferun.report.lookedUp', { name: n }))
    const targets = connections.map((c) => `${c.process || t('saferun.report.aProgram')} -> ${c.remote}:${c.port} (${c.state})`)
    const lines = [...names, ...targets]
    const l = list(lines)
    const title = t('saferun.report.contactTitle')
    const counts = { addresses: t('saferun.report.toAddresses', { count: connections.length }), names: t('saferun.report.names', { count: dnsNames.length }) }
    if (lines.length === 0) {
      verdicts.push({
        id: 'contact',
        title,
        level: 'none',
        summary: input.allowInternet ? t('saferun.report.contactNone') : t('saferun.report.contactNoneOff'),
        items: [],
        more: 0
      })
    } else if (input.allowInternet) {
      verdicts.push({ id: 'contact', title, level: 'seen', summary: t('saferun.report.contactSeen', counts), ...l })
    } else {
      verdicts.push({ id: 'contact', title, level: 'notable', summary: t('saferun.report.contactOff', counts), ...l })
    }
  }

  // drop
  {
    const byLocation = new Map<Location, number>()
    for (const f of created) byLocation.set(f.location, (byLocation.get(f.location) ?? 0) + 1)
    const where = [...byLocation.entries()].map(([loc, n]) => t('saferun.report.filesIn', { count: n, place: t(LOCATION_KEY[loc]) })).join(', ')
    const lines = [
      ...droppedPrograms.map((f) => t('saferun.report.programWritten', { path: f.path, size: sizeText(f.size, i18n) })),
      ...created.filter((f) => !EXECUTABLE_EXT.test(f.path)).map((f) => t('saferun.report.fileWritten', { path: f.path, size: sizeText(f.size, i18n) })),
      ...changed.map((f) => t('saferun.report.fileChanged', { path: f.path }))
    ]
    const l = list(lines)
    const title = t('saferun.report.dropTitle')
    const files = t('saferun.report.newFiles', { count: created.length })
    if (created.length === 0 && changed.length === 0) {
      verdicts.push({ id: 'drop', title, level: 'none', summary: t('saferun.report.dropNone'), items: [], more: 0 })
    } else if (droppedPrograms.length > 0) {
      verdicts.push({ id: 'drop', title, level: 'notable', summary: t('saferun.report.dropNotable', { files, where, programs: t('saferun.report.ofThemPrograms', { count: droppedPrograms.length }) }), ...l })
    } else {
      const changedText = t('saferun.report.files', { count: changed.length })
      verdicts.push({
        id: 'drop',
        title,
        level: 'seen',
        summary: where !== '' ? t('saferun.report.dropSeenWhere', { files, where, changed: changedText }) : t('saferun.report.dropSeen', { files, changed: changedText }),
        ...l
      })
    }
  }

  const notable = verdicts.filter((v) => v.level === 'notable')
  const notableCount = notable.length

  // notes about the recording itself
  if (outcome === 'no-data') notes.push(t('saferun.report.noteNoData'))
  if (outcome === 'closed-early') notes.push(t('saferun.report.noteClosedEarly'))
  if (outcome === 'time-limit-closed') notes.push(t('saferun.report.noteTimeLimit'))
  if (outcome === 'cancelled') notes.push(t('saferun.report.noteCancelled'))
  if (!input.allowInternet) notes.push(t('saferun.report.noteInternetOff'))
  if (noiseFiles > 0) notes.push(t('saferun.report.noteNoise', { count: noiseFiles }))
  if (parsed.rejectedLines > 0) notes.push(t('saferun.report.noteRejected', { count: parsed.rejectedLines }))
  if (parsed.truncated) notes.push(t('saferun.report.noteTruncated'))
  if (parsed.doneProblem) notes.push(t('saferun.report.noteDone', { problem: parsed.doneProblem === 'format' ? t('saferun.done.format') : t('saferun.done.unreadable') }))
  for (const p of parsed.recorderProblems) notes.push(t('saferun.report.noteRecorder', { problem: p }))
  notes.push(t('saferun.report.noteCoverage'))

  let headline: string
  if (outcome === 'no-data') headline = t('saferun.report.headlineNoData')
  else if (notableCount === 0) headline = watchedSec !== null ? t('saferun.report.headlineQuietFor', { seconds: secs(watchedSec) }) : t('saferun.report.headlineQuiet')
  else headline = t('saferun.report.headlineNotable', { count: notableCount })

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
    disclaimer: t('saferun.quietNote')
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

export const LEVEL_KEY = { none: 'saferun.level.none', seen: 'saferun.level.seen', notable: 'saferun.level.notable' } as const satisfies Record<VerdictLevel, string>

/** A plain-text report. The caller passes it through the Doctor's redactor before it is saved. */
export function reportToText(report: Report, meta: ExportMeta, { t, fmt }: ReportI18n): string {
  const out: string[] = []
  const title = t('saferun.export.title')
  out.push(title)
  out.push('='.repeat(title.length))
  out.push(t('saferun.export.file', { name: meta.fileName }))
  out.push(`SHA-256: ${meta.sha256}`)
  if (meta.signature) out.push(t('saferun.export.signature', { signature: meta.signature }))
  out.push(t('saferun.export.run', { at: meta.startedAt }))
  out.push(meta.allowInternet ? t('saferun.export.internetAllowed') : t('saferun.export.internetOff'))
  const limit = fmt.number(meta.limitSec)
  out.push(report.watchedSec !== null ? t('saferun.export.limitWatched', { limit, watched: fmt.number(Math.round(report.watchedSec)) }) : t('saferun.export.limit', { limit }))
  out.push('')
  out.push(report.headline)
  out.push(report.disclaimer)
  out.push('')
  for (const v of report.verdicts) {
    out.push(`${v.title}: ${t(LEVEL_KEY[v.level])}`)
    out.push(`  ${v.summary}`)
    for (const i of v.items) out.push(`  - ${i}`)
    if (v.more > 0) out.push(`  ${t('saferun.page.more', { count: v.more })}`)
    out.push('')
  }
  if (report.notes.length > 0) {
    out.push(t('saferun.export.about'))
    for (const n of report.notes) out.push(`  - ${n}`)
    out.push('')
  }
  out.push(t('saferun.export.masked'))

  return out.join('\r\n')
}

// saferun: end
