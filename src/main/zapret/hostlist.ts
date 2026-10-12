/**
 * Hostlist editing. A hostlist is a text file with one domain per line;
 * '#' starts a comment. Everything here is careful to leave what it does not
 * understand exactly as it was: comments, blank lines, line endings, a
 * byte-order mark, and any line that is not a plain domain.
 *
 * Changes only reach winws the next time a profile is started.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { hostSchema } from '../../shared/schemas'
import {
  HOSTLIST_HISTORY_LIMIT,
  ROBLOX_REQUIRED_HOSTS,
  type HostlistEditResult,
  type HostlistLine,
  type HostlistListInfo,
  type HostlistOp,
  type HostlistUndoResult,
  type HostlistView
} from '../../shared/zapret'
import type { ExtraStore, HostlistHistoryEntry } from './extra-store'

export const LIST_FILE_RE = /^[A-Za-z0-9._-]{1,64}\.txt$/
/** Lists bigger than this are not edited here (the history keeps whole copies). */
export const MAX_EDITABLE_BYTES = 256 * 1024

export class HostlistError extends Error {
  override name = 'HostlistError'
}

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/
const TLD_RE = /^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/

/** One typed or pasted value -> a lower-case host name, or the reason it is not one. */
export function normalizeHostInput(input: string): { host: string } | { reason: string } {
  let s = input.trim()
  if (s === '') return { reason: 'empty' }
  if (/\s/.test(s)) return { reason: 'contains a space' }
  if (/[/?#:@]/.test(s)) {
    const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`)
    if (!url || url.hostname === '') return { reason: 'is not a web address or domain' }
    if (url.username !== '' || url.password !== '') return { reason: 'has a user name or password in it' }
    s = url.hostname
  }
  s = s.toLowerCase().replace(/\.$/, '').replace(/^\*\./, '')
  if (IPV4_RE.test(s)) return { reason: 'is an IP address; hostlists hold domain names (IP addresses belong in an ipset)' }
  if (s.startsWith('[')) return { reason: 'is an IP address; hostlists hold domain names' }
  if (!hostSchema.safeParse(s).success) return { reason: 'is not a valid domain name' }
  const labels = s.split('.')
  if (labels.length < 2) return { reason: 'needs a dot, like example.com' }
  if (!TLD_RE.test(labels[labels.length - 1] as string)) return { reason: 'does not end in a valid top-level domain' }
  return { host: s }
}

/** Pasted text -> the values to try: one per word, '#' comments dropped. */
export function splitInputs(text: string): string[] {
  const out: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const content = line.split('#')[0] as string
    for (const tok of content.split(/[\s,;]+/)) if (tok !== '') out.push(tok)
  }
  return out
}

interface Layout {
  bom: boolean
  eol: '\r\n' | '\n'
  endsWithNewline: boolean
  lines: string[]
}

function layoutOf(text: string): Layout {
  const bom = text.startsWith('﻿')
  const body = bom ? text.slice(1) : text
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  const endsWithNewline = body.endsWith('\n')
  const lines = body.split(/\r?\n/)
  if (endsWithNewline) lines.pop()
  if (body === '') return { bom, eol, endsWithNewline: true, lines: [] }
  return { bom, eol, endsWithNewline, lines }
}

function render(l: Layout): string {
  const body = l.lines.join(l.eol) + (l.endsWithNewline && l.lines.length > 0 ? l.eol : '')
  return (l.bom ? '﻿' : '') + body
}

export function parseHostlist(text: string): HostlistLine[] {
  return layoutOf(text).lines.map((raw): HostlistLine => {
    const t = raw.trim()
    if (t === '') return { kind: 'blank', text: raw }
    if (t.startsWith('#')) return { kind: 'comment', text: raw }
    if (hostSchema.safeParse(t).success && !IPV4_RE.test(t)) return { kind: 'host', text: raw, host: t.toLowerCase() }
    return { kind: 'other', text: raw }
  })
}

export function hostsOf(lines: readonly HostlistLine[]): string[] {
  return lines.filter((l): l is HostlistLine & { host: string } => l.kind === 'host' && l.host !== undefined).map((l) => l.host)
}

export interface TextEdit {
  text: string
  added: string[]
  alreadyThere: string[]
  rejected: { input: string; reason: string }[]
  removed: string[]
  notFound: string[]
}

export function applyOp(text: string, op: HostlistOp): TextEdit {
  const layout = layoutOf(text)
  const existing = new Set(hostsOf(parseHostlist(text)))
  const result: TextEdit = { text, added: [], alreadyThere: [], rejected: [], removed: [], notFound: [] }
  if (op.kind === 'add') {
    const seenNow = new Set<string>()
    for (const input of op.inputs) {
      const n = normalizeHostInput(input)
      if ('reason' in n) {
        result.rejected.push({ input, reason: n.reason })
        continue
      }
      if (existing.has(n.host) || seenNow.has(n.host)) {
        if (!result.alreadyThere.includes(n.host)) result.alreadyThere.push(n.host)
        continue
      }
      seenNow.add(n.host)
      result.added.push(n.host)
      layout.lines.push(n.host)
    }
    if (result.added.length > 0) {
      layout.endsWithNewline = true
      result.text = render(layout)
    }
    return result
  }
  const wanted = new Set<string>()
  for (const h of op.hosts) {
    const n = normalizeHostInput(h)
    wanted.add('host' in n ? n.host : h.trim().toLowerCase())
  }
  const parsed = parseHostlist(text)
  const keep: string[] = []
  parsed.forEach((line, i) => {
    if (line.kind === 'host' && line.host !== undefined && wanted.has(line.host)) {
      if (!result.removed.includes(line.host)) result.removed.push(line.host)
      return
    }
    keep.push(layout.lines[i] as string)
  })
  for (const h of wanted) if (!result.removed.includes(h)) result.notFound.push(h)
  if (result.removed.length > 0) {
    layout.lines = keep
    result.text = render(layout)
  }
  return result
}

/** Entries that cover `host` the way winws applies a hostlist: the entry itself or a parent domain. */
export function coveredBy(hosts: readonly string[], host: string): string | null {
  const h = host.toLowerCase()
  for (const e of hosts) if (h === e || h.endsWith(`.${e}`)) return e
  return null
}

export function robloxCoverage(hosts: readonly string[]): HostlistView['robloxCoverage'] {
  return ROBLOX_REQUIRED_HOSTS.map((host) => {
    const by = coveredBy(hosts, host)
    return { host, present: by !== null, by }
  })
}

/** Lines that contain the search text (case-insensitive). */
export function searchLines(lines: readonly HostlistLine[], query: string): HostlistLine[] {
  const q = query.trim().toLowerCase()
  if (q === '') return [...lines]
  return lines.filter((l) => l.text.toLowerCase().includes(q))
}

function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

export interface HostlistServiceDeps {
  /** The app's own lists folder (where list.txt lives). */
  dir: () => string
  extra: ExtraStore
  now: () => Date
  id: () => string
}

/** Reads and edits the app's own hostlist files, keeping the last 10 edits for undo. */
export class HostlistService {
  constructor(private readonly deps: HostlistServiceDeps) {}

  private pathOf(file: string): string {
    if (!LIST_FILE_RE.test(file)) throw new HostlistError(`"${file}" is not a hostlist file name (letters, digits, dots, dashes; ends in .txt).`)
    const full = path.join(this.deps.dir(), file)
    if (!fs.existsSync(full)) throw new HostlistError(`${file} is not in the app's lists folder (${this.deps.dir()}).`)
    return full
  }

  private readText(file: string, forEdit: boolean): string {
    const full = this.pathOf(file)
    const size = fs.statSync(full).size
    if (forEdit && size > MAX_EDITABLE_BYTES) {
      throw new HostlistError(`${file} is ${Math.round(size / 1024)} KB, too large to edit here (limit ${MAX_EDITABLE_BYTES / 1024} KB). Edit it in a text editor.`)
    }
    return fs.readFileSync(full, 'utf8')
  }

  lists(): HostlistListInfo[] {
    const dir = this.deps.dir()
    if (!fs.existsSync(dir)) return []
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && LIST_FILE_RE.test(e.name))
      .map((e) => {
        const full = path.join(dir, e.name)
        const size = fs.statSync(full).size
        const hosts = size <= MAX_EDITABLE_BYTES ? hostsOf(parseHostlist(fs.readFileSync(full, 'utf8'))).length : 0
        return { file: e.name, hosts, sizeBytes: size }
      })
      .sort((a, b) => a.file.localeCompare(b.file))
  }

  view(file: string): HostlistView {
    const text = this.readText(file, false)
    const lines = parseHostlist(text)
    const hosts = hostsOf(lines)
    return { file, lines, hosts, sizeBytes: Buffer.byteLength(text), robloxCoverage: robloxCoverage(hosts) }
  }

  historyCount(): number {
    return this.deps.extra.get().hostlistHistory.length
  }

  lastEdit(): { label: string; at: string; list: string } | null {
    const h = this.deps.extra.get().hostlistHistory
    const last = h[h.length - 1]
    return last ? { label: last.label, at: last.at, list: last.list } : null
  }

  private writeAtomic(file: string, text: string): void {
    const full = this.pathOf(file)
    const tmp = `${full}.${process.pid}.tmp`
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, full)
  }

  edit(file: string, op: HostlistOp): HostlistEditResult {
    const before = this.readText(file, true)
    const r = applyOp(before, op)
    const changed = r.text !== before
    if (changed) {
      this.writeAtomic(file, r.text)
      const label = op.kind === 'add' ? `Added ${r.added.join(', ')}` : `Removed ${r.removed.join(', ')}`
      const entry: HostlistHistoryEntry = {
        id: this.deps.id(),
        at: this.deps.now().toISOString(),
        list: file,
        label: label.length > 200 ? `${label.slice(0, 197)}...` : label,
        before,
        afterSha256: sha256Text(r.text)
      }
      this.deps.extra.update((d) => ({ ...d, hostlistHistory: [...d.hostlistHistory, entry].slice(-HOSTLIST_HISTORY_LIMIT) }))
    }
    return {
      file,
      added: r.added,
      alreadyThere: r.alreadyThere,
      rejected: r.rejected,
      removed: r.removed,
      notFound: r.notFound,
      changed,
      view: this.view(file),
      historyCount: this.historyCount()
    }
  }

  /** Put back the file as it was before the most recent edit. Refuses when the file changed since. */
  undo(): HostlistUndoResult {
    const history = this.deps.extra.get().hostlistHistory
    const last = history[history.length - 1]
    if (!last) throw new HostlistError('There is no edit to undo.')
    const current = this.readText(last.list, false)
    if (sha256Text(current) !== last.afterSha256) {
      throw new HostlistError(`${last.list} was changed outside the app after "${last.label}", so undoing would lose that change. Nothing was changed.`)
    }
    this.writeAtomic(last.list, last.before)
    this.deps.extra.update((d) => ({ ...d, hostlistHistory: d.hostlistHistory.slice(0, -1) }))
    return { file: last.list, label: last.label, view: this.view(last.list), historyCount: this.historyCount() }
  }
}
