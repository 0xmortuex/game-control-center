/**
 * FPS from PresentMon (Intel's open-source frame tracer). PresentMon reads
 * Windows' own ETW events about presented frames: nothing is injected into
 * the game. It needs admin rights, so the helper runs it (from its own
 * verified copy, see presentmon-gate.ts).
 *
 * Command line: every flag below is listed by `PresentMon-2.6.0-x64.exe --help`.
 * Output: CSV on stdout, one line per presented frame.
 */

import { parseCsvLine } from '../processes/list'

/** Columns of the CSV that matter. FrameTime is PresentMon 2.x, MsBetweenPresents the 1.x name. */
const FRAME_TIME_COLUMNS = ['FrameTime', 'MsBetweenPresents'] as const

/** One presented frame. */
export interface PresentedFrame {
  /** The process that presented it. */
  pid: number
  /** The swap chain (a game can have several; the one that really presents has the most frames). */
  swapChain: string
  /** Time since the previous frame of this swap chain, in ms. */
  ms: number
}

export class PresentMonParser {
  private cols: { frameTime: number; pid: number; swapChain: number } | null = null

  /**
   * Feed one CSV line. Returns the frame for a data line, null for the header and for lines that
   * hold no usable number (PresentMon writes NA for a frame it could not time).
   * Raises when the header is there but lacks the columns this parser needs.
   */
  feed(line: string): PresentedFrame | null {
    const text = line.trim()
    if (text === '') return null
    const fields = parseCsvLine(text)
    if (this.cols === null) {
      // The first line that names the Application column is the header; anything before it is noise.
      if (!fields.includes('Application')) return null
      const frameTime = FRAME_TIME_COLUMNS.map((n) => fields.indexOf(n)).find((i) => i >= 0) ?? -1
      const pid = fields.indexOf('ProcessID')
      const swapChain = fields.indexOf('SwapChainAddress')
      if (frameTime < 0 || pid < 0 || swapChain < 0) {
        const missing = [frameTime < 0 ? 'FrameTime' : '', pid < 0 ? 'ProcessID' : '', swapChain < 0 ? 'SwapChainAddress' : ''].filter((s) => s !== '')
        throw new Error(`PresentMon's CSV header lacks the column(s) ${missing.join(', ')} (header: ${text.slice(0, 200)})`)
      }
      this.cols = { frameTime, pid, swapChain }
      return null
    }
    const ms = Number(fields[this.cols.frameTime])
    const pid = Number(fields[this.cols.pid])
    const swapChain = fields[this.cols.swapChain]
    if (!Number.isFinite(ms) || ms <= 0 || ms >= 10000) return null
    if (!Number.isInteger(pid) || pid <= 0 || swapChain === undefined || swapChain === '') return null
    return { pid, swapChain, ms }
  }

  hasHeader(): boolean {
    return this.cols !== null
  }
}

/** A program name PresentMon may be asked to watch: a file name, never a path or an option. */
export function isSafeExeName(name: string): boolean {
  if (name.length === 0 || name.length > 255 || name.startsWith('-') || !/\.exe$/i.test(name)) return false
  for (const ch of name) {
    if (ch.charCodeAt(0) < 0x20 || '\\/:*?"<>|'.includes(ch)) return false
  }
  return true
}

/**
 * Arguments for watching every process of one program. Capturing by program name (not PID)
 * follows the game across a restart and across its helper processes; the CSV says which process
 * presented each frame. The session name is fixed so a leftover trace session can be replaced.
 */
export function presentMonArgs(exeName: string): string[] {
  if (!isSafeExeName(exeName)) throw new Error(`refusing to give PresentMon the program name "${exeName}"`)
  return ['--process_name', exeName, '--output_stdout', '--no_console_stats', '--v2_metrics', '--stop_existing_session', '--session_name', 'GameControlCenter']
}
