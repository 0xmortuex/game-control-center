// Messages and shared types for PC Transfer. After pairing, all of these travel encrypted.
//
// sender -> receiver: offer, then per file: file, data*, end (or skip); then done. cancel at any time.
// receiver -> sender: accept | reject; result at the end; cancel or error at any time.

export const DEFAULT_PORT = 48620
export const MAX_FAILED_ATTEMPTS = 5

export type ItemKind = 'folder' | 'bookmarks' | 'apps'

export interface OfferItem {
  kind: ItemKind
  label: string
  files: number
  bytes: number
}

export interface Offer {
  from: string
  items: OfferItem[]
  totalFiles: number
  totalBytes: number
}

export interface Progress {
  files: number
  totalFiles: number
  bytes: number
  totalBytes: number
  current: string
}

export interface FileProblem {
  path: string
  error: string
}

export interface ReceiveResult {
  outcome: 'done' | 'rejected' | 'cancelled' | 'failed'
  received: number
  bytes: number
  renamed: number
  failed: FileProblem[]
  /** Files that were saved but with a caveat, e.g. their date could not be kept. */
  notes: string[]
  folder: string | null
  error?: string
  /** Text of the winget app list (APP_LIST_PATH in an "apps" item), once saved and checksum-verified. */
  appList?: string
}

export interface SendResult {
  outcome: 'done' | 'rejected' | 'cancelled'
  sent: number
  bytes: number
  skipped: FileProblem[]
  /** What the receiver reported back: files it could not save. */
  receiverFailed: FileProblem[]
  reason?: string
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

function cleanLabel(v: unknown): string {
  if (typeof v !== 'string') throw new Error('Offer item has no name')
  // Shown in the UI: strip control characters and cap length; the text itself is the sender's.
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120)
}

/** Validates an offer from the (authenticated but still not trusted to be well-formed) sender. */
export function parseOffer(m: Record<string, unknown>): Offer {
  if (m.t !== 'offer') throw new Error('The other PC did not send a list of items first')
  const items = m.items
  if (!Array.isArray(items) || items.length > 1000) throw new Error('The offer has a malformed item list')
  const parsed: OfferItem[] = items.map((raw: unknown) => {
    const it = raw as Record<string, unknown>
    if (typeof it !== 'object' || it === null) throw new Error('The offer has a malformed item')
    if (it.kind !== 'folder' && it.kind !== 'bookmarks' && it.kind !== 'apps') throw new Error('The offer has an unknown item type')
    if (!isCount(it.files) || !isCount(it.bytes)) throw new Error('The offer has a malformed size')
    return { kind: it.kind, label: cleanLabel(it.label), files: it.files, bytes: it.bytes }
  })
  if (!isCount(m.totalFiles) || !isCount(m.totalBytes)) throw new Error('The offer has a malformed total')
  const sumFiles = parsed.reduce((a, b) => a + b.files, 0)
  const sumBytes = parsed.reduce((a, b) => a + b.bytes, 0)
  if (sumFiles !== m.totalFiles || sumBytes !== m.totalBytes) throw new Error('The offer totals do not add up')
  return { from: cleanLabel(m.from ?? 'Unknown PC'), items: parsed, totalFiles: m.totalFiles, totalBytes: m.totalBytes }
}

export function isFileProblemList(v: unknown): v is FileProblem[] {
  return Array.isArray(v) && v.every((p) => typeof p === 'object' && p !== null && typeof p.path === 'string' && typeof p.error === 'string')
}
