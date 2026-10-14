/**
 * system.update detection: a tiny fingerprint (OS build, GPU driver version, the app's own
 * version) is compared with the one saved at the last start. The first start only saves a baseline.
 * One small file per writer, state-<src>.json, next to the day files. It is not an event store.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { PcbbWriter } from './writer'
import type { PcbbSource } from './types'

export interface Fingerprint {
  osBuild: string | null
  gpuDriver: string | null
  appVersion: string | null
}

export interface FingerprintChange {
  field: keyof Fingerprint
  from: string | null
  to: string | null
}

const FIELDS: readonly (keyof Fingerprint)[] = ['osBuild', 'gpuDriver', 'appVersion']

export function diffFingerprints(prev: Fingerprint, next: Fingerprint): FingerprintChange[] {
  const out: FingerprintChange[] = []
  for (const field of FIELDS) {
    // A value that could not be read this time is not a change.
    if (next[field] === null) continue
    if (prev[field] !== next[field]) out.push({ field, from: prev[field], to: next[field] })
  }
  return out
}

function readState(file: string): Fingerprint | null {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  const raw = JSON.parse(text) as Partial<Record<keyof Fingerprint, unknown>>
  const pick = (k: keyof Fingerprint): string | null => (typeof raw[k] === 'string' ? (raw[k] as string) : null)
  return { osBuild: pick('osBuild'), gpuDriver: pick('gpuDriver'), appVersion: pick('appVersion') }
}

/**
 * Compare with the saved fingerprint, emit one system.update when something differs, and save the
 * new one. Raises on an unreadable state file (the caller decides how to report it).
 */
export function checkSystemUpdate(opts: { dir: string; src: PcbbSource; current: Fingerprint; writer: PcbbWriter }): FingerprintChange[] {
  const file = path.join(opts.dir, `state-${opts.src}.json`)
  const prev = readState(file)
  if (prev === null) {
    saveState(file, opts.current)
    return []
  }
  const changes = diffFingerprints(prev, opts.current)
  if (changes.length === 0) return []
  opts.writer.emit({ kind: 'system.update', data: { changes } })
  saveState(file, { ...prev, ...Object.fromEntries(Object.entries(opts.current).filter(([, v]) => v !== null)) } as Fingerprint)
  return changes
}

function saveState(file: string, fp: Fingerprint): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(fp), 'utf8')
  fs.renameSync(tmp, file)
}
