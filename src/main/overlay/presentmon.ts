/**
 * FPS from PresentMon (Intel's open-source frame tracer). PresentMon reads
 * Windows' own ETW events about presented frames: nothing is injected into
 * the game. It needs admin rights, so the helper runs it; it is only used
 * when PresentMon 2.x is installed under Program Files.
 */
import path from 'node:path'
import fs from 'node:fs'

/** Column names PresentMon has used for "time between frames" (2.x first, then 1.x). */
const FRAME_TIME_COLUMNS = ['FrameTime', 'MsBetweenPresents', 'msBetweenPresents']

export class PresentMonParser {
  private column = -1

  /** Feed one CSV line. Returns the frame time in ms for data lines, null otherwise. */
  feed(line: string): number | null {
    const fields = line.trim().split(',')
    if (this.column < 0) {
      for (const name of FRAME_TIME_COLUMNS) {
        const idx = fields.indexOf(name)
        if (idx >= 0) {
          this.column = idx
          return null
        }
      }
      return null
    }
    const raw = fields[this.column]
    if (raw === undefined) return null
    const v = Number(raw)
    return Number.isFinite(v) && v > 0 && v < 10000 ? v : null
  }

  hasHeader(): boolean {
    return this.column >= 0
  }
}

/** Average FPS over a set of frame times (ms). */
export function fpsFromFrametimes(frametimesMs: readonly number[]): number | null {
  if (frametimesMs.length === 0) return null
  const total = frametimesMs.reduce((a, b) => a + b, 0)
  return total > 0 ? (1000 * frametimesMs.length) / total : null
}

/** Keep only the frames of the last `windowMs` (frames are in order, newest last). */
export function trimToWindow(frametimesMs: readonly number[], windowMs: number): number[] {
  let sum = 0
  let i = frametimesMs.length - 1
  for (; i >= 0; i--) {
    sum += frametimesMs[i] as number
    if (sum > windowMs) break
  }
  return frametimesMs.slice(Math.max(0, i + 1))
}

/**
 * Admin-only locations the helper will run PresentMon from. A copy in a
 * user-writable folder is ignored on purpose: the helper runs elevated.
 */
export function presentMonCandidates(programFiles: string): string[] {
  return [path.join(programFiles, 'PresentMon'), path.join(programFiles, 'Intel', 'PresentMon', 'PresentMonCli'), path.join(programFiles, 'Intel', 'PresentMon')]
}

export function findPresentMon(programFiles: string, readdir: (dir: string) => string[] = safeReaddir): string | null {
  for (const dir of presentMonCandidates(programFiles)) {
    const exe = readdir(dir)
      .filter((f) => /^presentmon[^\\/]*\.exe$/i.test(f) && !/service|capture/i.test(f))
      .sort()
      .pop()
    if (exe) return path.join(dir, exe)
  }
  return null
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
}

export function presentMonArgs(pid: number): string[] {
  return [
    '--process_id',
    String(pid),
    '--output_stdout',
    '--stop_existing_session',
    '--terminate_on_proc_exit',
    '--no_console_stats',
    '--session_name',
    'GameControlCenter'
  ]
}
