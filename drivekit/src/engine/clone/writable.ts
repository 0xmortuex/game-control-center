// Writable access to a disk, partition or image file. Kept apart from the read-only engine
// (src/engine/device.ts) so that nothing else in DriveKit can write by accident.

import { open, type FileHandle } from 'node:fs/promises'
import { checkRange, fsPath, isRawDevicePath, type BlockDevice } from '../device'

export interface WritableDevice extends BlockDevice {
  /** Logical sector size. Raw Windows devices only accept I/O aligned to it. */
  readonly sectorSize: number
  /** Writes `data` at `offset`. Never grows the device. */
  write(offset: number, data: Buffer): Promise<void>
  /** Forces written data to the device (FlushFileBuffers). */
  flush(): Promise<void>
}

const MAX_SINGLE_IO = 16 * 1024 * 1024

type Handle = Pick<FileHandle, 'read' | 'write' | 'sync' | 'close'>

/** File or raw device opened for writing. Unaligned writes on raw devices become read-modify-write. */
export class HandleWritable implements WritableDevice {
  readonly path: string
  readonly size: number
  readonly sectorSize: number
  private fh: Handle
  private align: number

  constructor(path: string, fh: Handle, size: number, sectorSize: number, raw: boolean) {
    this.path = path
    this.fh = fh
    this.size = size
    this.sectorSize = sectorSize
    this.align = raw ? sectorSize : 1
  }

  private async readExact(buf: Buffer, pos: number): Promise<number> {
    let done = 0
    while (done < buf.length) {
      const want = Math.min(buf.length - done, MAX_SINGLE_IO)
      const { bytesRead } = await this.fh.read(buf, done, want, pos + done)
      if (bytesRead === 0) break
      done += bytesRead
    }
    return done
  }

  private async writeExact(buf: Buffer, pos: number): Promise<void> {
    let done = 0
    while (done < buf.length) {
      const want = Math.min(buf.length - done, MAX_SINGLE_IO)
      const { bytesWritten } = await this.fh.write(buf, done, want, pos + done)
      // A raw disk that stops accepting data is an error, not a short success.
      if (bytesWritten <= 0) throw new Error(`Write to ${this.path} stopped at byte ${pos + done}`)
      done += bytesWritten
    }
  }

  async read(offset: number, length: number): Promise<Buffer> {
    checkRange(offset, length)
    const end = Math.min(offset + length, this.size)
    if (end <= offset) return Buffer.alloc(0)
    const a = this.align
    const aStart = Math.floor(offset / a) * a
    const aEnd = Math.ceil(end / a) * a
    const out = Buffer.alloc(aEnd - aStart)
    const got = await this.readExact(out, aStart)
    return out.subarray(offset - aStart, Math.min(got, end - aStart))
  }

  async write(offset: number, data: Buffer): Promise<void> {
    checkRange(offset, data.length)
    if (offset + data.length > this.size) {
      throw new RangeError(`Write ${offset}+${data.length} goes past the end of ${this.path} (${this.size} bytes)`)
    }
    if (!data.length) return
    const a = this.align
    if (offset % a === 0 && data.length % a === 0) return this.writeExact(data, offset)
    // Raw devices reject partial sectors: read the surrounding sectors, patch, write back.
    const aStart = Math.floor(offset / a) * a
    const aEnd = Math.ceil((offset + data.length) / a) * a
    const buf = Buffer.alloc(aEnd - aStart)
    const got = await this.readExact(buf, aStart)
    if (got < buf.length) throw new Error(`Could not read sectors ${aStart}..${aEnd} of ${this.path} for a partial write`)
    data.copy(buf, offset - aStart)
    await this.writeExact(buf, aStart)
  }

  flush(): Promise<void> {
    return this.fh.sync()
  }

  close(): Promise<void> {
    return this.fh.close()
  }
}

export interface OpenWritableOptions {
  /** Required for raw devices: Windows reports size 0 for them. */
  size?: number
  sectorSize?: number
  /** Create a new image file of this size (zero-filled). */
  create?: { size: number; overwrite: boolean }
}

/** Opens an image file or raw device (\.\PhysicalDriveN, needs administrator) for writing. */
export async function openWritable(path: string, opts: OpenWritableOptions = {}): Promise<WritableDevice> {
  const raw = isRawDevicePath(path)
  const sector = opts.sectorSize ?? 512
  if (sector < 512 || (sector & (sector - 1)) !== 0) throw new Error(`Invalid sector size ${sector}`)
  if (raw && opts.create) throw new Error('A raw device cannot be created')
  if (opts.create) {
    const { size, overwrite } = opts.create
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error(`Invalid image size ${size}`)
    // 'wx' refuses to replace an existing file unless the user agreed to overwrite it.
    const fh = await open(path, overwrite ? 'w+' : 'wx+')
    try {
      await fh.truncate(size)
      return new HandleWritable(path, fh, size, sector, false)
    } catch (e) {
      await fh.close()
      throw e
    }
  }
  const fh = await open(fsPath(path), 'r+')
  try {
    let size: number
    if (raw) {
      if (!opts.size || !Number.isSafeInteger(opts.size) || opts.size <= 0) throw new Error(`A size is required to open raw device ${path}`)
      size = opts.size
    } else {
      const st = await fh.stat()
      if (!st.isFile()) throw new Error(`${path} is not a regular file`)
      size = st.size
    }
    return new HandleWritable(path, fh, size, sector, raw)
  } catch (e) {
    await fh.close()
    throw e
  }
}

/** A writable window onto part of another device (a partition). Closing it does not close the parent. */
export class WritableSlice implements WritableDevice {
  readonly size: number
  readonly start: number
  private base: WritableDevice

  constructor(base: WritableDevice, start: number, size: number) {
    checkRange(start, size)
    if (start + size > base.size) throw new RangeError(`Slice ${start}+${size} exceeds device size ${base.size}`)
    this.base = base
    this.start = start
    this.size = size
  }

  get path(): string {
    return `${this.base.path}@${this.start}`
  }

  get sectorSize(): number {
    return this.base.sectorSize
  }

  async read(offset: number, length: number): Promise<Buffer> {
    checkRange(offset, length)
    if (offset >= this.size) return Buffer.alloc(0)
    return this.base.read(this.start + offset, Math.min(length, this.size - offset))
  }

  async write(offset: number, data: Buffer): Promise<void> {
    checkRange(offset, data.length)
    if (offset + data.length > this.size) throw new RangeError(`Write ${offset}+${data.length} goes past the end of the partition (${this.size} bytes)`)
    return this.base.write(this.start + offset, data)
  }

  flush(): Promise<void> {
    return this.base.flush()
  }

  async close(): Promise<void> {}
}
