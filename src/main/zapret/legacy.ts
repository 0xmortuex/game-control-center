/**
 * "Other bypass starters on this PC": a READ-ONLY look for things that start
 * Zapret's winws outside this app (scheduled tasks, Startup-folder items,
 * Run keys, running winws.exe processes).
 *
 * The app never deletes or edits any of them. For scheduled tasks it only
 * builds the exact `schtasks /delete` command for the owner to run by hand.
 * All system reads go through LegacyProbe, so the parsers and the matching
 * are tested with fixtures and never read the real PC in tests.
 */
import fs from 'node:fs'
import path from 'node:path'
import { HELPER_FLAG, HELPER_TASK_NAME } from '../../shared/app'
import { BYPASS_TASK_NAME, type LegacyItem, type LegacyReport } from '../../shared/zapret'
import { runFile, runPowerShell } from '../exec'
import { t } from '../i18n'

// ---- what the probe returns ----------------------------------------------------

export interface TaskInfo {
  /** Full task path as Windows has it, e.g. "\Zapret-Roblox" or "\Folder\Name". */
  uri: string | null
  description: string | null
  actions: { command: string; arguments: string | null; workingDirectory: string | null }[]
  triggers: string[]
  runLevel: string | null
}

export interface StartupItem {
  file: string
  dir: string
  /** Text inside small script files (.bat, .cmd, .ps1, .vbs); null for shortcuts and binaries. */
  content: string | null
}

export interface RunEntry {
  hive: 'HKCU' | 'HKLM'
  key: string
  name: string
  value: string
}

export interface WinwsProcess {
  pid: number
  parentPid: number | null
  parentName: string | null
  parentCommandLine: string | null
  commandLine: string | null
  path: string | null
}

export interface LegacyProbe {
  /** `schtasks /query /xml ONE` output. */
  tasksXml(): Promise<string>
  /** First 64 KB of a text file, or null when it cannot be read. */
  readTextFile(file: string): Promise<string | null>
  startupItems(): Promise<StartupItem[]>
  runKeys(): Promise<RunEntry[]>
  winwsProcesses(): Promise<WinwsProcess[]>
}

// ---- parsers -------------------------------------------------------------------

function xmlUnescape(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

function firstTag(block: string, tag: string): string | null {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(block)
  return m ? xmlUnescape((m[1] as string).trim()) : null
}

/** Every task in `schtasks /query /xml ONE` output (or a single exported task). */
export function parseTasksXml(xml: string): TaskInfo[] {
  const text = xml.replaceAll(String.fromCharCode(0), '')
  const tasks: TaskInfo[] = []
  const re = /<Task\b[^>]*>([\s\S]*?)<\/Task>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const body = m[1] as string
    const actions: TaskInfo['actions'] = []
    const execRe = /<Exec>([\s\S]*?)<\/Exec>/gi
    let e: RegExpExecArray | null
    while ((e = execRe.exec(body)) !== null) {
      const command = firstTag(e[1] as string, 'Command')
      if (command) actions.push({ command, arguments: firstTag(e[1] as string, 'Arguments'), workingDirectory: firstTag(e[1] as string, 'WorkingDirectory') })
    }
    const triggersBlock = /<Triggers>([\s\S]*?)<\/Triggers>/i.exec(body)
    const triggers: string[] = []
    if (triggersBlock) {
      for (const t of (triggersBlock[1] as string).matchAll(/<([A-Za-z]+Trigger)\b/g)) triggers.push(t[1] as string)
    }
    tasks.push({ uri: firstTag(body, 'URI'), description: firstTag(body, 'Description'), actions, triggers, runLevel: firstTag(body, 'RunLevel') })
  }
  return tasks
}

/** `reg query <key>` output: lines like "    Name    REG_SZ    value". */
export function parseRegQuery(text: string, hive: RunEntry['hive']): RunEntry[] {
  const out: RunEntry[] = []
  let key = ''
  for (const raw of text.split(/\r?\n/)) {
    if (/^HKEY_/i.test(raw.trim())) {
      key = raw.trim()
      continue
    }
    const m = /^\s{2,}(.+?)\s{2,}REG_(?:EXPAND_)?SZ\s{2,}(.*)$/.exec(raw)
    if (m) out.push({ hive, key, name: (m[1] as string).trim(), value: (m[2] as string).trim() })
  }
  return out
}

/** ConvertTo-Json output: nothing, one object, or an array. */
export function parseWinwsProcessesJson(json: string): WinwsProcess[] {
  const t = json.trim()
  if (t === '') return []
  const raw = JSON.parse(t) as unknown
  const list = Array.isArray(raw) ? raw : [raw]
  return list.map((o) => {
    const r = o as Record<string, unknown>
    const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
    const num = (v: unknown): number | null => (typeof v === 'number' ? v : null)
    const pid = num(r['ProcessId'])
    if (pid === null) throw new Error('a process entry has no ProcessId')
    return {
      pid,
      parentPid: num(r['ParentProcessId']),
      parentName: str(r['ParentName']),
      parentCommandLine: str(r['ParentCommandLine']),
      commandLine: str(r['CommandLine']),
      path: str(r['ExecutablePath'])
    }
  })
}

// ---- matching ------------------------------------------------------------------

const WINWS_RE = /\bwinws\.exe\b/i
const ZAPRET_BAT_RE = /zapret[^"\r\n]*?\.(bat|cmd)\b/i
const TASK_NAME_SAFE = /^[\p{L}\p{N} ._()\-\\]+$/u

/** Task name as `schtasks /tn` takes it: no leading backslash for tasks in the root folder. */
export function taskDisplayName(uri: string): string {
  const trimmed = uri.replace(/^\\/, '')
  return trimmed
}

/** The exact command for the owner to run, or null when the name has characters that need Task Scheduler's own UI. */
export function deleteCommandFor(name: string): string | null {
  if (!TASK_NAME_SAFE.test(name)) return null
  return `schtasks /delete /tn "${name}" /f`
}

function isOwnTask(name: string): boolean {
  const n = name.toLowerCase()
  return n === HELPER_TASK_NAME.toLowerCase() || n === BYPASS_TASK_NAME.toLowerCase()
}

async function taskItem(task: TaskInfo, readText: (f: string) => Promise<string | null>): Promise<LegacyItem | null> {
  if (!task.uri) return null
  const name = taskDisplayName(task.uri)
  if (task.actions.length === 0) return null
  const own = isOwnTask(name)
  for (const a of task.actions) {
    const line = [a.command, a.arguments ?? ''].join(' ').trim()
    const detail = a.workingDirectory ? t('bypass.legacy.detailIn', { line, dir: a.workingDirectory }) : line
    let reason: string | null = null
    if (WINWS_RE.test(line)) reason = t('bypass.legacy.reasonWinws')
    else if (ZAPRET_BAT_RE.test(line) || (/\.(bat|cmd)\b/i.test(line) && /zapret/i.test(a.workingDirectory ?? ''))) {
      reason = t('bypass.legacy.reasonBat')
    } else if (/\.(bat|cmd)$/i.test(a.command)) {
      const text = await readText(a.command)
      if (text !== null && WINWS_RE.test(text)) reason = t('bypass.legacy.reasonBatWinws')
    }
    if (reason === null) continue
    const triggers = task.triggers.join(', ')
    if (own) {
      return {
        kind: 'scheduled-task',
        name,
        detail,
        reason: triggers !== '' ? t('bypass.legacy.taskOwnTrigger', { reason, triggers }) : t('bypass.legacy.taskOwn', { reason }),
        deleteCommand: null,
        advice: t('bypass.legacy.adviceOwn'),
        ownedByApp: true
      }
    }
    return {
      kind: 'scheduled-task',
      name,
      detail,
      reason: triggers !== '' ? t('bypass.legacy.taskTrigger', { reason, triggers }) : t('bypass.legacy.task', { reason }),
      deleteCommand: deleteCommandFor(name),
      advice: deleteCommandFor(name) ? t('bypass.legacy.adviceTask') : t('bypass.legacy.adviceTaskUnusual'),
      ownedByApp: false
    }
  }
  return null
}

export interface DetectOptions {
  /** Whether the app's own autostart task exists (null: unknown). Only used for the duplicate warning. */
  autostartRegistered: boolean | null
  now: () => Date
}

/** Run every probe, keep what matches, report what could not be read. */
export async function detectLegacy(probe: LegacyProbe, opts: DetectOptions): Promise<LegacyReport> {
  const items: LegacyItem[] = []
  const problems: string[] = []
  const attempt = async <T>(what: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn()
    } catch (err) {
      problems.push(`${what}: ${(err as Error).message}`)
      return null
    }
  }

  const xml = await attempt(t('bypass.legacy.tasksUnreadable'), () => probe.tasksXml())
  if (xml !== null) {
    for (const task of parseTasksXml(xml)) {
      const item = await taskItem(task, (f) => probe.readTextFile(f))
      if (item) items.push(item)
    }
  }

  const startup = await attempt(t('bypass.legacy.startupUnreadable'), () => probe.startupItems())
  for (const s of startup ?? []) {
    const hitName = /zapret|winws/i.test(s.file)
    const hitContent = s.content !== null && /zapret|winws/i.test(s.content)
    if (!hitName && !hitContent) continue
    items.push({
      kind: 'startup-item',
      name: s.file,
      detail: path.join(s.dir, s.file),
      reason: hitName ? t('bypass.legacy.reasonName') : t('bypass.legacy.reasonScript'),
      deleteCommand: null,
      advice: t('bypass.legacy.adviceStartup'),
      ownedByApp: false
    })
  }

  const runKeys = await attempt(t('bypass.legacy.runKeysUnreadable'), () => probe.runKeys())
  for (const r of runKeys ?? []) {
    if (!/zapret|winws/i.test(r.name) && !/zapret|winws/i.test(r.value)) continue
    items.push({
      kind: 'run-key',
      name: r.name,
      detail: `${r.key}: ${r.value}`,
      reason: t('bypass.legacy.reasonRunKey'),
      deleteCommand: null,
      advice: t('bypass.legacy.adviceRunKey'),
      ownedByApp: false
    })
  }

  const procs = await attempt(t('bypass.legacy.processesUnreadable'), () => probe.winwsProcesses())
  for (const p of procs ?? []) {
    const byApp = (p.parentCommandLine ?? '').includes(HELPER_FLAG)
    const parent = p.parentName ? `${p.parentName}${p.parentPid !== null ? ` (PID ${p.parentPid})` : ''}` : p.parentPid !== null ? `PID ${p.parentPid}` : t('bypass.legacy.unknownParent')
    const command = p.commandLine ?? p.path ?? t('bypass.legacy.noCommandLine')
    items.push({
      kind: 'process',
      name: `winws.exe (PID ${p.pid})`,
      detail: p.parentCommandLine
        ? t('bypass.legacy.detailProcessCmd', { command, parent, parentCommand: p.parentCommandLine })
        : t('bypass.legacy.detailProcess', { command, parent }),
      reason: t('bypass.legacy.reasonRunning'),
      deleteCommand: null,
      advice: byApp ? t('bypass.legacy.adviceByApp') : t('bypass.legacy.adviceOther'),
      ownedByApp: byApp
    })
  }

  const starters = items.filter((i) => i.kind !== 'process' && !i.ownedByApp)
  let duplicateWarning: string | null = null
  if (starters.length >= 2) {
    duplicateWarning = t('bypass.legacy.duplicateMany', { count: starters.length })
  } else if (starters.length === 1 && opts.autostartRegistered === true) {
    duplicateWarning = t('bypass.legacy.duplicateOne')
  }
  return {
    at: opts.now().toISOString(),
    items,
    problems,
    duplicateWarning,
    deleteCommands: items.map((i) => i.deleteCommand).filter((c): c is string => c !== null).join('\r\n')
  }
}

// ---- the real probe (read-only) -------------------------------------------------

const MAX_TEXT = 64 * 1024
const SCRIPT_EXT = /\.(bat|cmd|ps1|vbs|js|txt)$/i

export function realLegacyProbe(env: NodeJS.ProcessEnv = process.env): LegacyProbe {
  return {
    async tasksXml() {
      return (await runFile('schtasks.exe', ['/query', '/xml', 'ONE'], 60000)).stdout
    },
    readTextFile(file) {
      try {
        const fd = fs.openSync(file, 'r')
        try {
          const buf = Buffer.alloc(MAX_TEXT)
          const n = fs.readSync(fd, buf, 0, MAX_TEXT, 0)
          return Promise.resolve(buf.subarray(0, n).toString('utf8'))
        } finally {
          fs.closeSync(fd)
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return Promise.resolve(null)
        return Promise.reject(err instanceof Error ? err : new Error(String(err)))
      }
    },
    startupItems() {
      const dirs = [
        env['APPDATA'] ? path.join(env['APPDATA'], 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : null,
        env['ProgramData'] ? path.join(env['ProgramData'], 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : null
      ].filter((d): d is string => d !== null)
      const items: StartupItem[] = []
      for (const dir of dirs) {
        if (!fs.existsSync(dir)) continue
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!e.isFile() || e.name.toLowerCase() === 'desktop.ini') continue
          let content: string | null = null
          if (SCRIPT_EXT.test(e.name)) content = fs.readFileSync(path.join(dir, e.name)).subarray(0, MAX_TEXT).toString('utf8')
          items.push({ file: e.name, dir, content })
        }
      }
      return Promise.resolve(items)
    },
    async runKeys() {
      const keys: { hive: RunEntry['hive']; key: string }[] = [
        { hive: 'HKCU', key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' },
        { hive: 'HKLM', key: 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' },
        { hive: 'HKLM', key: 'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run' }
      ]
      const out: RunEntry[] = []
      for (const k of keys) {
        try {
          out.push(...parseRegQuery((await runFile('reg.exe', ['query', k.key])).stdout, k.hive))
        } catch (err) {
          // A key that does not exist exits with 1; anything else is a real problem.
          if ((err as { exitCode?: number | null }).exitCode !== 1) throw err
        }
      }
      return out
    },
    async winwsProcesses() {
      const script = [
        "$p = @(Get-CimInstance Win32_Process -Filter \"Name='winws.exe'\")",
        'if ($p.Count -eq 0) { return }',
        '$p | ForEach-Object {',
        '  $parent = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $_.ParentProcessId) -ErrorAction SilentlyContinue',
        '  [pscustomobject]@{ ProcessId = [int]$_.ProcessId; ParentProcessId = [int]$_.ParentProcessId; ExecutablePath = $_.ExecutablePath; CommandLine = $_.CommandLine; ParentName = $parent.Name; ParentCommandLine = $parent.CommandLine }',
        '} | ConvertTo-Json -Compress'
      ].join('\n')
      return parseWinwsProcessesJson(await runPowerShell(script, 30000))
    }
  }
}
