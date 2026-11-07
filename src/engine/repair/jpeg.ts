// JPEG repair: truncated files, garbage after the end marker, and broken headers (with a reference).
//
// A JPEG is a list of segments (FF xx + 16-bit length) up to SOS (start of scan); after SOS comes
// entropy-coded data, where a literal 0xFF is always stuffed as FF 00, so the next real marker is
// the first FF not followed by 00, FF or a restart marker (D0-D7).

import type { Analysis, RepairOptions, RepairResult } from './types'

const EOI = Buffer.from([0xff, 0xd9])
const SOS = Buffer.from([0xff, 0xda])

type Stop = 'eoi' | 'truncated-scan' | 'truncated-segment' | 'bad-marker' | 'bad-length' | 'no-data'

export interface JpegWalk {
  /** Offset of the first byte of entropy-coded data after the first SOS header, or -1. */
  firstScan: number
  /** Offset of the EOI marker, or -1. */
  eoi: number
  stop: Stop
  /** Where walking stopped (start of the broken or cut-off part). */
  stopAt: number
  hasSof: boolean
  hasDqt: boolean
  hasDht: boolean
}

/** Next real marker in entropy-coded data starting at `p`, or -1 when the data runs to the end. */
export function nextMarker(buf: Buffer, p: number): number {
  let i = buf.indexOf(0xff, p)
  while (i !== -1 && i < buf.length - 1) {
    const m = buf[i + 1]!
    if (m !== 0x00 && m !== 0xff && !(m >= 0xd0 && m <= 0xd7)) return i
    i = buf.indexOf(0xff, i + 1)
  }
  return -1
}

/** Walks segments from `start` (just after SOI). Never throws: the result says where it stopped and why. */
export function walkJpeg(buf: Buffer, start: number): JpegWalk {
  const w: JpegWalk = { firstScan: -1, eoi: -1, stop: 'no-data', stopAt: start, hasSof: false, hasDqt: false, hasDht: false }
  let p = start
  const done = (stop: Stop, at: number): JpegWalk => {
    w.stop = stop
    w.stopAt = at
    return w
  }
  for (;;) {
    if (p >= buf.length) return done(w.firstScan >= 0 ? 'truncated-segment' : 'no-data', p)
    if (buf[p] !== 0xff) return done('bad-marker', p)
    // Fill bytes: any number of FF may precede a marker.
    let q = p
    while (q + 1 < buf.length && buf[q + 1] === 0xff) q++
    if (q + 1 >= buf.length) return done('truncated-segment', p)
    const m = buf[q + 1]!
    if (m === 0xd9) {
      w.eoi = q
      return done('eoi', q)
    }
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) {
      p = q + 2
      continue
    }
    if (m === 0xd8 || m === 0x00) return done('bad-marker', p)
    if (q + 4 > buf.length) return done('truncated-segment', p)
    const len = buf.readUInt16BE(q + 2)
    if (len < 2) return done('bad-length', p)
    if (q + 2 + len > buf.length) return done('truncated-segment', p)
    if (m === 0xda) {
      const ns = buf[q + 4]!
      if (ns < 1 || ns > 4 || len !== 6 + 2 * ns) return done('bad-length', p)
      if (w.firstScan < 0) w.firstScan = q + 2 + len
      const next = nextMarker(buf, q + 2 + len)
      if (next === -1) return done('truncated-scan', buf.length)
      p = next
      continue
    }
    if (m === 0xdb) w.hasDqt = true
    else if (m === 0xc4) w.hasDht = true
    else if (m >= 0xc0 && m <= 0xcf && m !== 0xc8 && m !== 0xcc) w.hasSof = true
    p = q + 2 + len
  }
}

const isSoi = (buf: Buffer, at: number) => buf.length >= at + 3 && buf[at] === 0xff && buf[at + 1] === 0xd8 && buf[at + 2] === 0xff

/** A usable header walked cleanly to the first scan and had every table a decoder needs. */
function headerIntact(w: JpegWalk): boolean {
  return w.firstScan >= 0 && w.hasSof && w.hasDht && w.hasDqt
}

/** True when bytes 0-1 are not FF D8 but a complete header starts at offset 2 (only SOI was destroyed). */
function onlySoiMissing(buf: Buffer): boolean {
  if (buf.length < 6 || isSoi(buf, 0) || buf[2] !== 0xff) return false
  return headerIntact(walkJpeg(buf, 2))
}

/**
 * Finds where the main image's entropy-coded data starts in a file whose header can't be walked.
 * The EXIF thumbnail has its own SOS followed by its own EOI, so a candidate with an EOI before
 * the next candidate is a thumbnail and is skipped. Returns -1 when no SOS segment survived.
 */
export function findMainScan(buf: Buffer): number {
  const cands: number[] = []
  for (let i = buf.indexOf(SOS); i !== -1 && i + 5 < buf.length; i = buf.indexOf(SOS, i + 2)) {
    const len = buf.readUInt16BE(i + 2)
    const ns = buf[i + 4]!
    if (ns >= 1 && ns <= 4 && len === 6 + 2 * ns && i + 2 + len <= buf.length) cands.push(i)
  }
  for (let k = 0; k < cands.length; k++) {
    const at = cands[k]!
    const next = k + 1 < cands.length ? cands[k + 1]! : buf.length
    const eoi = buf.indexOf(EOI, at)
    if (k === cands.length - 1 || eoi === -1 || eoi > next) return at + 2 + buf.readUInt16BE(at + 2)
  }
  return -1
}

export function analyze(buf: Buffer, opts: RepairOptions = {}): Analysis {
  const problems: string[] = []
  if (buf.length < 4) return { ok: false, problems: ['The file is too small to be a photo'], repairable: false }
  const soi = isSoi(buf, 0)
  const soiOnly = !soi && onlySoiMissing(buf)
  if (!soi) problems.push(soiOnly ? 'The start-of-image marker is missing (the rest of the header looks intact)' : 'The start-of-image marker (SOI) is missing')
  const w = walkJpeg(buf, soi || soiOnly ? 2 : 0)
  if ((soi || soiOnly) && headerIntact(w)) {
    if (w.stop === 'eoi') {
      if (w.eoi + 2 < buf.length) problems.push(`${buf.length - w.eoi - 2} bytes of extra data after the end-of-image marker`)
    } else if (w.stop === 'truncated-scan') problems.push('The file is cut off inside the image data (no end-of-image marker)')
    else if (w.stop === 'truncated-segment') problems.push(`The file is cut off at offset ${w.stopAt} (no end-of-image marker)`)
    else problems.push(`Corrupt data at offset ${w.stopAt}; no end-of-image marker after it`)
    return { ok: problems.length === 0, problems, repairable: problems.length > 0 }
  }
  if (soi) {
    if (w.firstScan < 0 && w.stop === 'bad-length') problems.push(`Bad segment length at offset ${w.stopAt}`)
    else if (w.firstScan < 0 && w.stop === 'bad-marker') problems.push(`Corrupt header: no valid marker at offset ${w.stopAt}`)
    else if (w.firstScan < 0) problems.push('The file ends inside the header, before any image data')
    if (w.firstScan < 0) problems.push('No usable start-of-scan (SOS) segment found by walking the header')
    else problems.push('The header is missing required tables (frame, quantization or Huffman)')
  }
  // The header can't be used: only a reference photo's header can replace it.
  const hasData = findMainScan(buf) >= 0 || buf.length > 1024
  if (!hasData) {
    problems.push('No image data was found to rescue')
    return { ok: false, problems, repairable: false }
  }
  if (!opts.reference) {
    problems.push('Repairing the header needs a healthy reference photo taken with the same camera and settings')
    return { ok: false, problems, repairable: false, needsReference: true }
  }
  return { ok: false, problems, repairable: true, needsReference: true }
}

/** Header bytes of a healthy reference: everything up to and including the first SOS segment. */
export function referenceHeader(ref: Buffer): Buffer {
  if (!isSoi(ref, 0)) throw new Error('The reference photo is not a JPEG (no start-of-image marker)')
  const w = walkJpeg(ref, 2)
  if (!headerIntact(w)) throw new Error('The reference photo is damaged itself; choose a healthy photo')
  if (w.stop !== 'eoi') throw new Error('The reference photo is incomplete; choose a healthy photo')
  return ref.subarray(0, w.firstScan)
}

/** Ends `img` (which starts with SOI) cleanly at `w`'s stop point and closes it with EOI. */
function closeImage(img: Buffer, w: JpegWalk, actions: string[]): Buffer {
  if (w.stop === 'eoi') {
    if (w.eoi + 2 < img.length) actions.push(`Removed ${img.length - w.eoi - 2} bytes of extra data after the end-of-image marker`)
    return img.subarray(0, w.eoi + 2)
  }
  if (w.stop === 'truncated-scan') {
    // A dangling FF would merge with our EOI into a different marker; drop it first.
    let end = img.length
    while (end > w.firstScan && img[end - 1] === 0xff) end--
    actions.push('The image data was cut off: added an end-of-image marker so the part that exists can be viewed')
    return Buffer.concat([img.subarray(0, end), EOI])
  }
  actions.push(`Cut the file at offset ${w.stopAt} (data after it is cut off or corrupt) and added an end-of-image marker`)
  return Buffer.concat([img.subarray(0, w.stopAt), EOI])
}

export function repair(buf: Buffer, opts: RepairOptions = {}): RepairResult {
  const actions: string[] = []
  const soi = isSoi(buf, 0)
  const soiOnly = !soi && onlySoiMissing(buf)
  if (soi || soiOnly) {
    let img = buf
    if (soiOnly) {
      img = Buffer.concat([Buffer.from([0xff, 0xd8]), buf.subarray(2)])
      actions.push('Restored the start-of-image marker')
    }
    const w = walkJpeg(img, 2)
    if (headerIntact(w)) {
      const out = closeImage(img, w, actions)
      if (!actions.length) throw new Error('Nothing to repair: the photo has no problems DriveKit can detect')
      return { data: out, actions }
    }
  }
  if (!opts.reference) throw new Error('This photo has a broken header. Choose a healthy reference photo from the same camera to repair it')
  const header = referenceHeader(opts.reference)
  let dataStart = findMainScan(buf)
  if (dataStart >= 0) actions.push(`Found the image data at offset ${dataStart} and placed it after the reference photo's header`)
  else {
    // No SOS survived: photos from the same camera have near-identical header sizes.
    dataStart = header.length
    if (dataStart >= buf.length) throw new Error('The file is smaller than the reference header: there is no image data to rescue')
    actions.push(`No scan header survived; assumed the image data starts at offset ${dataStart}, as in the reference photo`)
  }
  actions.push(`Replaced the header with the first ${header.length} bytes of the reference photo`)
  const img = Buffer.concat([header, buf.subarray(dataStart)])
  const w = walkJpeg(img, 2)
  if (w.firstScan !== header.length) throw new Error('Internal error: the rebuilt header did not parse')
  return { data: closeImage(img, w, actions), actions }
}
