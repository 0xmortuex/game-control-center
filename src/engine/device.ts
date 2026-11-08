import { open, type FileHandle } from 'node:fs/promises'

/** Read-only random access to a disk, partition or image. Nothing in the engine can write. */
export interface BlockDevice {
  readonly path: string
  readonly size: number
  /** Returns up to `length` bytes; shorter only at the end of the device. */
  read(offset: number, length: number): Promise<Buffer>
  close(): Promise<void>
}

const RAW_DEVICE = /^\\\\\.\\(?:PhysicalDrive\d{1,3}|[A-Za-z]:)$/

export function isRawDevicePath(p: string): boolean {
  return RAW_DEVICE.test(p)
}

/**
 * The value to pass to fs.open for `p`. Device-namespace paths (\\.\PhysicalDrive2, \\.\E:,
 * \\?\GLOBALROOT\...) go in as a Buffer: Node 20 (inside Electron 33) "resolves" a string like
 * \\.\PhysicalDrive2 to \\.\PhysicalDrive2\ before opening it, and Windows then opens the device's
 * root folder instead of the raw device, failing with EIO. Buffer paths are passed through as-is.
 */
export function fsPath(p: string): string | Buffer {
  return /^\\\\[.?]\\/.test(p) ? Buffer.from(p, 'utf8') : p
}

const MAX_SINGLE_READ = 16 * 1024 * 1024

export function checkRange(offset: number, length: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError(`Invalid read offset ${offset}`)
  if (!Number.isSafeInteger(length) || length < 0) throw new RangeError(`Invalid read length ${length}`)
}

/** Reads from an open handle; widens every read to `align` so raw Windows devices accept it. */
export class HandleDevice implements BlockDevice {
  readonly path: string
  readonly size: number
  private fh: Pick<FileHandle, 'read' | 'close'>
  private align: number

  constructor(path: string, fh: Pick<FileHandle, 'read' | 'close'>, size: number, align: number) {
    this.path = path
    this.fh = fh
    this.size = size
    this.align = align
  }

  async read(offset: number, length: number): Promise<Buffer> {
    checkRange(offset, length)
    const end = Math.min(offset + length, this.size)
    if (end <= offset) return Buffer.alloc(0)
    const a = this.align
    const aStart = Math.floor(offset / a) * a
    const aEnd = Math.min(Math.ceil(end / a) * a, Math.ceil(this.size / a) * a)
    const out = Buffer.allocUnsafe(aEnd - aStart)
    let done = 0
    while (done < out.length) {
      const want = Math.min(out.length - done, MAX_SINGLE_READ)
      const { bytesRead } = await this.fh.read(out, done, want, aStart + done)
      if (bytesRead === 0) break
      done += bytesRead
    }
    return out.subarray(offset - aStart, Math.min(done, end - aStart))
  }

  close(): Promise<void> {
    return this.fh.close()
  }
}

export interface OpenOptions {
  /** Required for raw devices: Windows reports size 0 for them. */
  size?: number
  sectorSize?: number
}

/** Opens a disk image file, or a raw device such as \\.\PhysicalDrive1 (needs administrator rights). Always read-only. */
export async function openDevice(path: string, opts: OpenOptions = {}): Promise<BlockDevice> {
  const raw = isRawDevicePath(path)
  const sector = opts.sectorSize ?? 512
  if (raw && (sector < 512 || (sector & (sector - 1)) !== 0)) throw new Error(`Invalid sector size ${sector}`)
  const fh = await open(fsPath(path), 'r')
  try {
    let size: number
    if (raw) {
      if (!opts.size || !Number.isSafeInteger(opts.size) || opts.size <= 0) {
        throw new Error(`A size is required to open raw device ${path}`)
      }
      size = opts.size
    } else {
      const st = await fh.stat()
      if (!st.isFile()) throw new Error(`${path} is not a regular file`)
      size = st.size
    }
    return new HandleDevice(path, fh, size, raw ? sector : 1)
  } catch (e) {
    await fh.close()
    throw e
  }
}

/** A window onto part of another device (a partition). Closing it does not close the parent. */
export class SliceDevice implements BlockDevice {
  readonly size: number
  readonly start: number
  private base: BlockDevice

  constructor(base: BlockDevice, start: number, size: number) {
    checkRange(start, size)
    if (start + size > base.size) throw new RangeError(`Slice ${start}+${size} exceeds device size ${base.size}`)
    this.base = base
    this.start = start
    this.size = size
  }

  get path(): string {
    return `${this.base.path}@${this.start}`
  }

  async read(offset: number, length: number): Promise<Buffer> {
    checkRange(offset, length)
    if (offset >= this.size) return Buffer.alloc(0)
    return this.base.read(this.start + offset, Math.min(length, this.size - offset))
  }

  async close(): Promise<void> {}
}

/** In-memory device, used by tests. */
export class BufferDevice implements BlockDevice {
  readonly path: string
  private buf: Buffer

  constructor(buf: Buffer, path = 'memory') {
    this.buf = buf
    this.path = path
  }

  get size(): number {
    return this.buf.length
  }

  async read(offset: number, length: number): Promise<Buffer> {
    checkRange(offset, length)
    return this.buf.subarray(Math.min(offset, this.buf.length), Math.min(offset + length, this.buf.length))
  }

  async close(): Promise<void> {}
}

export interface Reader {
  readonly size: number
  read(offset: number, length: number): Promise<Buffer>
}

/** LRU block cache in front of a device, for parsers that make many small reads. */
export class CachedReader implements Reader {
  private blocks = new Map<number, Buffer>()
  private dev: BlockDevice
  private bs: number
  private max: number

  constructor(dev: BlockDevice, blockSize = 1 << 20, maxBlocks = 32) {
    this.dev = dev
    this.bs = blockSize
    this.max = maxBlocks
  }

  get size(): number {
    return this.dev.size
  }

  async read(offset: number, length: number): Promise<Buffer> {
    checkRange(offset, length)
    const end = Math.min(offset + length, this.dev.size)
    if (end <= offset) return Buffer.alloc(0)
    if (end - offset > 4 * this.bs) return this.dev.read(offset, end - offset)
    const first = Math.floor(offset / this.bs)
    const last = Math.floor((end - 1) / this.bs)
    if (first === last) {
      const b = await this.block(first)
      return b.subarray(offset - first * this.bs, end - first * this.bs)
    }
    const parts: Buffer[] = []
    for (let i = first; i <= last; i++) parts.push(await this.block(i))
    return Buffer.concat(parts).subarray(offset - first * this.bs, end - first * this.bs)
  }

  private async block(i: number): Promise<Buffer> {
    const hit = this.blocks.get(i)
    if (hit) {
      this.blocks.delete(i)
      this.blocks.set(i, hit)
      return hit
    }
    const b = await this.dev.read(i * this.bs, this.bs)
    this.blocks.set(i, b)
    if (this.blocks.size > this.max) {
      const oldest = this.blocks.keys().next().value as number
      this.blocks.delete(oldest)
    }
    return b
  }
}
