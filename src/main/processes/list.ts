import type { ProcessGroup, ProcessInfo } from '../../shared/types'
import { runPowerShell } from '../exec'
import { snapshotProcesses } from '../native/win32'

export type { ProcessGroup, ProcessInfo }

/** Parse one CSV line with quoted fields ("a","b","c"). */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        current += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      fields.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  fields.push(current)
  return fields
}

/** Parse `tasklist /fo csv /nh` output. Lines that do not parse are an error. */
export function parseTasklistCsv(text: string): ProcessInfo[] {
  const result: ProcessInfo[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    const fields = parseCsvLine(line)
    const name = fields[0]
    const pid = Number(fields[1])
    if (!name || !Number.isInteger(pid) || pid < 0) {
      throw new Error(`unexpected tasklist line: ${line}`)
    }
    result.push({ name, pid })
  }
  return result
}

/**
 * Every running process. Read in-process from a Toolhelp snapshot: tasklist.exe, which this used
 * to start, was seen stalling for the full 15 s timeout on a PC under full CPU load (an admin
 * helper request failed with "it did not finish in time and was stopped"). A snapshot is one call
 * that takes a few milliseconds and has no child process to hang.
 */
export async function listProcesses(): Promise<ProcessInfo[]> {
  return snapshotProcesses().map((p) => ({ name: p.name, pid: p.pid }))
}

/** Group processes by exe name (case-insensitive), sorted by name. */
export function groupByName(processes: readonly ProcessInfo[]): ProcessGroup[] {
  const groups = new Map<string, ProcessGroup>()
  for (const p of processes) {
    const key = p.name.toLowerCase()
    const g = groups.get(key)
    if (g) g.pids.push(p.pid)
    else groups.set(key, { name: p.name, pids: [p.pid] })
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Exe paths for the given PIDs (null when Windows will not tell a normal user, e.g. elevated processes). */
export async function getProcessPaths(pids: readonly number[]): Promise<Map<number, string | null>> {
  const map = new Map<number, string | null>()
  if (pids.length === 0) return map
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`invalid pid ${pid}`)
  }
  const filter = pids.map((p) => `ProcessId=${p}`).join(' OR ')
  const out = await runPowerShell(
    `@(Get-CimInstance Win32_Process -Filter '${filter}' | Select-Object ProcessId, ExecutablePath) | ConvertTo-Json -Compress`
  )
  const text = out.trim()
  if (text === '') return map
  const parsed: unknown = JSON.parse(text)
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  for (const row of rows) {
    const r = row as { ProcessId?: unknown; ExecutablePath?: unknown }
    if (typeof r.ProcessId === 'number') {
      map.set(r.ProcessId, typeof r.ExecutablePath === 'string' ? r.ExecutablePath : null)
    }
  }
  return map
}
