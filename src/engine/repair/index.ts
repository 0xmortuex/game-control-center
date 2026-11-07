// File-type detection and dispatch to the per-format repairers.

import * as jpeg from './jpeg'
import * as mp4 from './mp4'
import * as pdf from './pdf'
import * as png from './png'
import * as zip from './zip'
import type { Analysis, RepairOptions, RepairResult } from './types'

export type { Analysis, RepairOptions, RepairResult } from './types'
export { writeUnique } from './output'

export type RepairKind = 'jpeg' | 'png' | 'zip' | 'pdf' | 'mp4'

export interface Detected {
  kind: RepairKind | null
  /** Display name: JPEG, PNG, DOCX, XLSX, PPTX, ODT, EPUB, ZIP, PDF, MP4/MOV. */
  label: string
  /** True when the type came from the file extension because the magic bytes are damaged. */
  fromExtension: boolean
}

const EXT_KIND: Record<string, RepairKind> = {
  jpg: 'jpeg',
  jpeg: 'jpeg',
  jpe: 'jpeg',
  png: 'png',
  zip: 'zip',
  docx: 'zip',
  xlsx: 'zip',
  pptx: 'zip',
  odt: 'zip',
  epub: 'zip',
  pdf: 'pdf',
  mp4: 'mp4',
  m4v: 'mp4',
  mov: 'mp4'
}

const MP4_TOP = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot'])

/** Recognises the format by its magic bytes. Returns null when no supported signature matches. */
export function detectType(buf: Buffer): RepairKind | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg'
  if (buf.subarray(0, 8).equals(png.PNG_SIG)) return 'png'
  if (buf.subarray(0, 4).toString('latin1') === 'PK\x03\x04') return 'zip'
  if (buf.subarray(0, 1024).toString('latin1').includes('%PDF-')) return 'pdf'
  if (buf.length >= 8 && MP4_TOP.has(buf.toString('latin1', 4, 8))) return 'mp4'
  return null
}

function labelOf(kind: RepairKind | null, buf: Buffer, ext: string): string {
  if (kind === 'zip') {
    const f = zip.zipFlavor(buf)
    return (f === 'zip' && EXT_KIND[ext] === 'zip' ? ext : f).toUpperCase()
  }
  if (kind === 'mp4') return ext === 'mov' ? 'MOV' : 'MP4'
  return kind ? kind.toUpperCase() : 'Unknown'
}

/** Magic bytes first; damaged files often lost exactly those, so the extension is the second source. */
export function detect(buf: Buffer, ext: string): Detected {
  const e = ext.replace(/^\./, '').toLowerCase()
  const magic = detectType(buf)
  const kind = magic ?? EXT_KIND[e] ?? null
  return { kind, label: labelOf(kind, buf, e), fromExtension: !magic && kind !== null }
}

export function analyzeAs(kind: RepairKind, buf: Buffer, opts: RepairOptions = {}): Analysis {
  switch (kind) {
    case 'jpeg':
      return jpeg.analyze(buf, opts)
    case 'png':
      return png.analyze(buf)
    case 'zip':
      return zip.analyze(buf)
    case 'pdf':
      return pdf.analyze(buf)
    case 'mp4':
      return mp4.analyze(buf)
  }
}

/** Note: MP4 repair patches `buf` in place (no second copy of a large video); copy it first if the original is still needed. */
export function repairAs(kind: RepairKind, buf: Buffer, opts: RepairOptions = {}): RepairResult {
  switch (kind) {
    case 'jpeg':
      return jpeg.repair(buf, opts)
    case 'png':
      return png.repair(buf)
    case 'zip':
      return zip.repair(buf)
    case 'pdf':
      return pdf.repair(buf)
    case 'mp4':
      return mp4.repair(buf)
  }
}

/** Checks that `ref` is a healthy JPEG usable as a header reference; throws a plain-language error if not. */
export function checkReference(ref: Buffer): void {
  jpeg.referenceHeader(ref)
}
