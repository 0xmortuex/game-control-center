/**
 * The writer. There is no service: every emit opens today's day file in append mode, writes ONE
 * line with ONE write call, and closes it again. Nothing stays open and nothing runs in between.
 *
 * Atomicity (documented limits):
 *  - The line is written with a single write(2)-style call on a handle opened for appending. On a
 *    local NTFS volume the file system serialises appends and places each at the then-current end of
 *    file, so two processes appending lines of < 4 KB do not interleave or overwrite each other.
 *    The test suite checks that with two processes writing 5,000 lines each.
 *  - This is NOT promised on network shares (SMB), cloud-synced "online-only" files or FAT volumes,
 *    and not for a write the OS only partly completes (disk full, process killed mid-call). Such a
 *    line is torn: readers skip any line that is not complete JSON, and the next writer starts its
 *    line on a fresh row (it checks that the file ends with a newline before it writes).
 *  - Lines are kept under MAX_LINE_BYTES (4096) by the schemas; an oversize line is cut down to a
 *    marker rather than written long.
 *
 * Failure policy: emit() NEVER throws. A failed append is reported through onProblem once per run
 * (the first failure), then silently counted.
 */
import fs from 'node:fs'
import path from 'node:path'
import { dayFileName, dayOf } from './files'
import { applyRetention, type RetentionPolicy } from './retention'
import { KIND_SCHEMAS, maskText, maskValue } from './registry'
import { newEventId } from './ulid'
import { MAX_LINE_BYTES, PCBB_VERSION, isKnownKind, type AppendResult, type PcbbEvent, type PcbbEventInput, type PcbbSource } from './types'

export interface WriterOptions {
  dir: string
  src: PcbbSource
  /** Checked on every emit; false = write nothing (the owner switched the Black Box off). */
  enabled?: () => boolean
  now?: () => Date
  /** Called once per run, with the first failure. */
  onProblem?: (message: string) => void
  /** When given, retention runs once per run and once per new UTC day, at the first emit (no timer). */
  retention?: () => RetentionPolicy | null
}

export interface PcbbWriter {
  emit(input: PcbbEventInput): AppendResult
  /** How many emits were refused or failed since this writer was made. */
  failures(): number
  /** The folder this writer appends to. */
  readonly dir: string
}

/** Append one complete line (a trailing newline is added). Starts a new row if the file ends mid-line. */
export function appendLine(file: string, line: string): void {
  const fd = fs.openSync(file, 'a+')
  try {
    let prefix = ''
    const size = fs.fstatSync(fd).size
    if (size > 0) {
      const last = Buffer.alloc(1)
      fs.readSync(fd, last, 0, 1, size - 1)
      if (last[0] !== 0x0a) prefix = '\n'
    }
    const buf = Buffer.from(`${prefix}${line}\n`, 'utf8')
    let off = 0
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off)
  } finally {
    fs.closeSync(fd)
  }
}

/** Turn an input into the line's object, or say why it cannot be one. Pure. */
export function buildEvent(input: PcbbEventInput, src: PcbbSource, now: Date): { ok: true; event: PcbbEvent } | { ok: false; reason: string } {
  if (!isKnownKind(input.kind)) return { ok: false, reason: `unknown kind "${String(input.kind)}"` }
  const t = input.t === undefined ? now : new Date(input.t)
  if (Number.isNaN(t.getTime())) return { ok: false, reason: 'the time is not a valid date' }
  const parsed = KIND_SCHEMAS[input.kind].safeParse(maskValue(input.data ?? {}))
  if (!parsed.success) return { ok: false, reason: `${input.kind}: ${parsed.error.message.slice(0, 200)}` }
  const ev: PcbbEvent = { v: PCBB_VERSION, id: newEventId(t.getTime()), t: t.toISOString(), src, kind: input.kind, data: parsed.data }
  if (input.game !== undefined && input.game !== '') ev.game = maskText(input.game).slice(0, 120)
  if (input.sessionId !== undefined && input.sessionId !== '') ev.sessionId = input.sessionId.slice(0, 80)
  if (input.ref) ev.ref = { file: maskText(input.ref.file).slice(0, 64), id: input.ref.id.slice(0, 80) }
  return { ok: true, event: ev }
}

export function createWriter(o: WriterOptions): PcbbWriter {
  let failed = 0
  let reported = false
  let madeDir = false
  let retentionDay: string | null = null
  const now = o.now ?? ((): Date => new Date())

  const report = (message: string): void => {
    failed++
    if (reported) return
    reported = true
    try {
      o.onProblem?.(message)
    } catch {
      // the reporter itself failed; there is nobody left to tell
    }
  }

  return {
    dir: o.dir,
    failures: () => failed,
    emit(input) {
      try {
        if (o.enabled && !o.enabled()) return { ok: false, reason: 'off' }
        const built = buildEvent(input, o.src, now())
        if (!built.ok) {
          report(`PC Black Box: an event was not written (${built.reason}).`)
          return built
        }
        let line = JSON.stringify(built.event)
        if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
          line = JSON.stringify({ ...built.event, data: { truncated: true }, ref: undefined })
        }
        if (!madeDir) {
          fs.mkdirSync(o.dir, { recursive: true })
          madeDir = true
        }
        const day = dayOf(built.event.t)
        appendLine(path.join(o.dir, dayFileName(day)), line)
        if (o.retention && retentionDay !== day) {
          retentionDay = day
          const policy = o.retention()
          if (policy) applyRetention(o.dir, policy, now())
        }
        return { ok: true, id: built.event.id }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        report(`PC Black Box: could not write to ${path.basename(o.dir)}: ${reason}`)
        return { ok: false, reason }
      }
    }
  }
}
