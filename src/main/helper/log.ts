/**
 * Small rotating log shared by the app and the helper:
 * %APPDATA%\game-control-center\helper.log. The elevated helper has no
 * window, so this file is the only way to see why it did not connect.
 * It never holds the session token: 64-digit hex strings are masked.
 */
import fs from 'node:fs'
import path from 'node:path'

export const HELPER_LOG_MAX_BYTES = 64 * 1024

const HEX64 = /\b[0-9a-fA-F]{64}\b/g

export function redact(text: string): string {
  return text.replace(HEX64, '<hex64>')
}

export class HelperLog {
  private reportedFailure = false

  constructor(
    readonly file: string,
    private readonly who: 'app' | 'helper',
    private readonly maxBytes: number = HELPER_LOG_MAX_BYTES,
    private readonly now: () => Date = () => new Date()
  ) {}

  info(message: string): void {
    this.write(message)
  }

  error(message: string): void {
    this.write(`ERROR ${message}`)
  }

  /** Create the file if needed (so the "open log" button always has something to open). */
  ensureExists(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    fs.appendFileSync(this.file, '')
  }

  private write(message: string): void {
    const line = `${this.now().toISOString()} [${this.who} pid=${process.pid}] ${redact(message).replace(/\r?\n/g, ' | ')}\n`
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      this.rotateIfNeeded()
      fs.appendFileSync(this.file, line)
    } catch (err) {
      // A log that cannot be written must not take the helper down, but it must not be silent either.
      if (!this.reportedFailure) {
        this.reportedFailure = true
        console.error(`helper log ${this.file} could not be written: ${(err as Error).message}`)
      }
    }
  }

  private rotateIfNeeded(): void {
    let size: number
    try {
      size = fs.statSync(this.file).size
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
    if (size < this.maxBytes) return
    fs.renameSync(this.file, `${this.file}.1`)
  }
}
