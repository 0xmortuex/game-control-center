// The scan helper. It is the only part of DriveKit that touches disks, and it can only read:
// it has no method that writes files or devices. Recovered data goes back to the app over the
// pipe, and the app (running as the normal user) writes it. So when the helper runs elevated
// to read a raw disk, admin rights are never used for writing.

import type { Duplex } from 'node:stream'
import { carve } from '../engine/carve/carver'
import { isRawDevicePath, openDevice, SliceDevice, type BlockDevice } from '../engine/device'
import { readLogical, shiftExtents, extentsLength } from '../engine/extents'
import { quickScan } from '../engine/fs/detect'
import { BootCopyDevice, BootSectorFinder, resolveLostVolumes } from '../engine/fs/lost'
import { readLayout } from '../engine/partitions'
import { categoryOf, type Extent, type FileEntry, type LostVolume } from '../shared/types'
import { encodeFrame, FrameDecoder, type Frame } from '../shared/frames'

export const MAX_READ = 16 * 1024 * 1024

class RequestError extends Error {}

function num(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new RequestError(`${name} must be a non-negative integer`)
  return v
}

function numList(v: unknown, name: string): number[] {
  if (!Array.isArray(v) || v.length > 1024) throw new RequestError(`${name} must be an array of at most 1024 numbers`)
  return v.map((x, i) => num(x, `${name}[${i}]`))
}

function str(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v) throw new RequestError(`${name} must be a non-empty string`)
  return v
}

function extentsParam(v: unknown, dev: BlockDevice): Extent[] {
  if (!Array.isArray(v) || v.length > 1_000_000) throw new RequestError('extents must be an array')
  return v.map((e, i) => {
    const offset = (e as Extent)?.offset
    const length = num((e as Extent)?.length, `extents[${i}].length`)
    if (offset === -1) return { offset, length }
    num(offset, `extents[${i}].offset`)
    if (offset + length > dev.size) throw new RequestError(`extents[${i}] is outside the device`)
    return { offset, length }
  })
}

/** What an extra method may do with the helper's device table. */
export interface HelperApi {
  /** Registers an opened (read-only) device so 'read' and 'close' work on it; returns its deviceId. After the app hung up it closes the device and throws. */
  addDevice(dev: BlockDevice): number
}

export interface HelperOptions {
  /** Called for every device path before opening it. Throw to refuse. */
  allowPath?(path: string): void
  /**
   * Extra request methods. The elevated helper adds Volume Shadow Copy snapshots for disk image
   * backups (see helper-entry.ts); like everything here they read, never write user data.
   */
  methods?: Record<string, (params: Record<string, unknown>, api: HelperApi) => Promise<unknown>>
  /** Runs once after the app hung up, every running request settled and every device was closed (releases snapshots). */
  onClose?(): Promise<void>
}

/** Serves helper requests on `stream` until it closes. */
export function serveHelper(stream: Duplex, opts: HelperOptions = {}): Promise<void> {
  const devices = new Map<number, BlockDevice>()
  const scans = new Map<number, AbortController>()
  let nextDevice = 1
  let nextScan = 1
  const decoder = new FrameDecoder()
  // Requests and scans still running. Shutdown waits for them before closing devices, so one that
  // finishes late cannot leave a device (or the snapshot behind it) open.
  const inflight = new Set<Promise<void>>()
  const track = (p: Promise<void>) => {
    inflight.add(p)
    const done = () => void inflight.delete(p)
    p.then(done, done)
  }
  let shuttingDown = false
  // Devices opened by a request after shutdown began: closed at once, awaited by shutdown.
  const lateCloses: Promise<void>[] = []

  const register = (dev: BlockDevice): number => {
    if (shuttingDown) {
      const closed = dev.close()
      // Marked handled now; shutdown still reports its failure.
      closed.catch(() => undefined)
      lateCloses.push(closed)
      throw new RequestError('The helper is shutting down')
    }
    const deviceId = nextDevice++
    devices.set(deviceId, dev)
    return deviceId
  }

  const send = (msg: object, bin?: Buffer) => {
    if (!stream.destroyed) stream.write(encodeFrame(msg, bin))
  }

  const device = (id: unknown): BlockDevice => {
    const d = devices.get(num(id, 'deviceId'))
    if (!d) throw new RequestError('Unknown device')
    return d
  }

  const runScan = async (scanId: number, dev: BlockDevice, p: Record<string, unknown>, signal: AbortSignal) => {
    const offset = num(p.offset, 'offset')
    const size = num(p.size, 'size')
    const mode = p.mode
    const exclude = p.exclude === undefined ? [] : numList(p.exclude, 'exclude')
    const slice = new SliceDevice(dev, offset, size)
    let batch: FileEntry[] = []
    let lastFlush = Date.now()
    const flush = () => {
      if (batch.length) send({ event: 'scan-found', scanId, files: batch })
      batch = []
      lastFlush = Date.now()
    }
    const found = (f: FileEntry) => {
      batch.push({ ...f, extents: shiftExtents(f.extents, offset) })
      if (batch.length >= 500 || Date.now() - lastFlush > 250) flush()
    }
    let lastProgress = 0
    const progress = (done: number, total: number) => {
      const now = Date.now()
      if (now - lastProgress < 200 && done < total) return
      lastProgress = now
      send({ event: 'scan-progress', scanId, done, total })
    }
    let cancelled = false
    let lost: LostVolume[] | undefined
    if (mode === 'quick') {
      // A lost volume whose primary boot sector is gone is read through its backup copy.
      const vol = p.bootCopy === undefined ? slice : new BootCopyDevice(slice, await slice.read(num(p.bootCopy, 'bootCopy'), 512))
      const res = await quickScan(vol, { includeExisting: p.includeExisting === true, signal, onFound: found, onProgress: progress })
      cancelled = res.cancelled
    } else if (mode === 'deep') {
      // Lost partitions are looked for in the same pass: boot sectors are collected as chunks are read.
      const finder = new BootSectorFinder()
      const res = await carve(slice, {
        signal,
        onProgress: progress,
        onChunk: (pos, buf, lim) => finder.scan(offset + pos, buf, lim),
        onFound: (h) =>
          found({
            origin: 'carved',
            status: 'carved',
            name: `file_${h.offset.toString(16).padStart(10, '0')}.${h.ext}`,
            dir: h.ext,
            ext: h.ext,
            category: categoryOf(h.ext),
            size: h.length,
            quality: h.truncated ? 'partial' : 'unknown',
            extents: [{ offset: h.offset, length: h.length }],
            note: h.truncated ? 'Cut off at the end of the scanned area' : undefined
          })
      })
      cancelled = res.cancelled
      if (!cancelled) lost = await resolveLostVolumes(dev, finder.found, exclude)
    } else {
      throw new RequestError('mode must be "quick" or "deep"')
    }
    flush()
    return { cancelled, lost }
  }

  const handle = async (f: Frame): Promise<void> => {
    const { id, method } = f.msg
    const p = (f.msg.params ?? {}) as Record<string, unknown>
    try {
      switch (method) {
        case 'hello':
          return send({ id, ok: true, result: { pid: process.pid } })
        case 'open': {
          const path = str(p.path, 'path')
          opts.allowPath?.(path)
          const raw = isRawDevicePath(path)
          const dev = await openDevice(path, raw ? { size: num(p.size, 'size'), sectorSize: p.sectorSize === undefined ? 512 : num(p.sectorSize, 'sectorSize') } : {})
          const deviceId = register(dev)
          const layout = await readLayout(dev)
          return send({ id, ok: true, result: { deviceId, size: dev.size, layout } })
        }
        case 'scan': {
          const dev = device(p.deviceId)
          const scanId = nextScan++
          const ctrl = new AbortController()
          scans.set(scanId, ctrl)
          // Validate before replying so bad ranges fail the request rather than the scan.
          new SliceDevice(dev, num(p.offset, 'offset'), num(p.size, 'size'))
          send({ id, ok: true, result: { scanId } })
          track(
            runScan(scanId, dev, p, ctrl.signal)
              .then(({ cancelled, lost }) => send({ event: 'scan-done', scanId, cancelled, lost }))
              .catch((e: unknown) => send({ event: 'scan-done', scanId, cancelled: false, error: (e as Error).message }))
              .finally(() => scans.delete(scanId))
          )
          return
        }
        case 'cancel': {
          scans.get(num(p.scanId, 'scanId'))?.abort()
          return send({ id, ok: true, result: null })
        }
        case 'read': {
          const dev = device(p.deviceId)
          const extents = extentsParam(p.extents, dev)
          const offset = num(p.offset, 'offset')
          const length = num(p.length, 'length')
          if (length > MAX_READ) throw new RequestError(`length must be at most ${MAX_READ}`)
          if (offset > extentsLength(extents)) throw new RequestError('offset is past the end of the file')
          const data = await readLogical(dev, extents, offset, length)
          return send({ id, ok: true, result: { length: data.length } }, data)
        }
        case 'close': {
          const dev = device(p.deviceId)
          devices.delete(num(p.deviceId, 'deviceId'))
          await dev.close()
          return send({ id, ok: true, result: null })
        }
        default: {
          const extra = typeof method === 'string' && opts.methods && Object.hasOwn(opts.methods, method) ? opts.methods[method] : undefined
          if (!extra) throw new RequestError(`Unknown method ${String(method)}`)
          return send({ id, ok: true, result: await extra(p, { addDevice: register }) })
        }
      }
    } catch (e) {
      send({ id, ok: false, error: (e as Error).message })
    }
  }

  return new Promise((resolve, reject) => {
    stream.on('data', (chunk: Buffer) => {
      let frames: Frame[]
      try {
        frames = decoder.push(chunk)
      } catch (e) {
        stream.destroy(e as Error)
        return
      }
      for (const f of frames) track(handle(f))
    })
    let streamError: Error | null = null
    stream.on('error', (e) => (streamError = e))
    // The app hung up: stop scans, let running requests settle, then release every device.
    stream.on('end', () => stream.destroy())
    stream.on('close', () => {
      shuttingDown = true
      for (const c of scans.values()) c.abort()
      void (async () => {
        while (inflight.size) await Promise.allSettled([...inflight])
        const closing = [...[...devices.values()].map((d) => d.close()), ...lateCloses]
        devices.clear()
        const rs = await Promise.allSettled(closing)
        let failure: unknown = rs.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason
        try {
          await opts.onClose?.()
        } catch (e) {
          failure ??= e
        }
        if (failure !== undefined) reject(failure)
        else if (streamError) reject(streamError)
        else resolve()
      })()
    })
  })
}
