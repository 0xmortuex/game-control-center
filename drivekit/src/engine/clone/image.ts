// Raw disk images (.img) with an optional JSON sidecar describing where they came from.

import { readFile, writeFile } from 'node:fs/promises'
import { openDevice, type BlockDevice } from '../device'
import { cloneDevice, type CloneOptions, type CloneResult } from './clone'
import type { CloneMode } from './plan'
import { openWritable, type WritableDevice } from './writable'

export interface ImageSidecar {
  format: 'drivekit-image'
  version: 1
  createdAt: string
  source: { description: string; kind: 'disk' | 'partition' | 'image'; size: number; scheme: string }
  size: number
  mode: CloneMode
  /** SHA-256 of the whole image file. */
  sha256: string
}

export function sidecarPath(imagePath: string): string {
  return `${imagePath}.json`
}

export async function writeSidecar(imagePath: string, s: ImageSidecar): Promise<string> {
  const p = sidecarPath(imagePath)
  await writeFile(p, JSON.stringify(s, null, 2) + '\n', 'utf8')
  return p
}

/** Reads the sidecar next to an image. Null when there is none; throws when it is malformed. */
export async function readSidecar(imagePath: string): Promise<ImageSidecar | null> {
  let text: string
  try {
    text = await readFile(sidecarPath(imagePath), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  const v = JSON.parse(text) as Partial<ImageSidecar>
  if (v.format !== 'drivekit-image' || v.version !== 1) throw new Error(`${sidecarPath(imagePath)} is not a DriveKit image description`)
  if (typeof v.size !== 'number' || !Number.isSafeInteger(v.size) || v.size <= 0) throw new Error(`${sidecarPath(imagePath)} has an invalid size`)
  if (typeof v.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(v.sha256)) throw new Error(`${sidecarPath(imagePath)} has an invalid sha256`)
  return v as ImageSidecar
}

export interface CreateImageOptions extends Omit<CloneOptions, 'hashWhole' | 'fixGpt'> {
  overwrite: boolean
  sidecar?: { description: string; kind: ImageSidecar['source']['kind'] }
}

export interface CreateImageResult extends CloneResult {
  sidecarPath: string | null
}

/** Writes `source` to a new image file of the same size. Skipped gaps ('used' mode) read back as zeros. */
export async function createImage(source: BlockDevice, imagePath: string, opts: CreateImageOptions): Promise<CreateImageResult> {
  const target = await openWritable(imagePath, { create: { size: source.size, overwrite: opts.overwrite } })
  let res: CloneResult
  try {
    res = await cloneDevice(source, target, { ...opts, hashWhole: true, fixGpt: false })
  } finally {
    await target.close()
  }
  return { ...res, sidecarPath: await finishImage(imagePath, res, opts.sidecar) }
}

/** Writes the sidecar for a finished image copy (nothing for a cancelled one). */
export async function finishImage(imagePath: string, res: CloneResult, sidecar: CreateImageOptions['sidecar']): Promise<string | null> {
  if (!sidecar || res.cancelled) return null
  if (!res.sha256) throw new Error('No image hash was computed')
  return writeSidecar(imagePath, {
    format: 'drivekit-image',
    version: 1,
    createdAt: new Date().toISOString(),
    source: { description: sidecar.description, kind: sidecar.kind, size: res.sourceSize, scheme: res.scheme },
    size: res.targetSize,
    mode: res.mode,
    sha256: res.sha256
  })
}

export interface RestoreResult extends CloneResult {
  /** 'ok' when the bytes read from the image hash to the sidecar's sha256. */
  imageCheck: 'ok' | 'mismatch' | 'no-sidecar'
}

/** Copies an image file onto `target` sector by sector, checking it against its sidecar while reading. */
export async function restoreImage(imagePath: string, target: WritableDevice, opts: Omit<CloneOptions, 'mode' | 'hashWhole'>): Promise<RestoreResult> {
  const image = await openDevice(imagePath)
  try {
    return await restoreFrom(image, await readSidecar(imagePath), target, opts)
  } finally {
    await image.close()
  }
}

export async function restoreFrom(
  image: BlockDevice,
  sidecar: ImageSidecar | null,
  target: WritableDevice,
  opts: Omit<CloneOptions, 'mode' | 'hashWhole'>
): Promise<RestoreResult> {
  if (sidecar && sidecar.size !== image.size) throw new Error(`The image is ${image.size} bytes but its description says ${sidecar.size}; it may be truncated`)
  const res = await cloneDevice(image, target, { ...opts, mode: 'sector', hashWhole: sidecar !== null })
  let imageCheck: RestoreResult['imageCheck'] = 'no-sidecar'
  if (sidecar && !res.cancelled) imageCheck = res.sha256 === sidecar.sha256 ? 'ok' : 'mismatch'
  return { ...res, imageCheck }
}
