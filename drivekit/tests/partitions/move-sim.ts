// In-memory devices that simulate a crash or power loss, for the partition move tests.
//
// Each device has a volatile write cache: writes are visible to reads at once but only become
// durable on flush(). A World counts every write and flush across all its devices and "crashes" at
// a chosen one: that operation and everything after it fail. reboot() then builds the device as it
// could be after power returns, from the durable bytes plus a choice of the unflushed writes.

import type { WritableDevice } from '../../src/engine/clone/writable'

export class CrashError extends Error {
  constructor() {
    super('simulated crash')
    this.name = 'CrashError'
  }
}

/** What survives of the writes that were not flushed yet. */
export type Survival = 'drop' | 'keep' | 'alternate'

export class World {
  ops = 0
  crashed = false
  constructor(
    readonly crashAt = Infinity,
    /** The write at the crash point is half applied (a torn write) instead of not at all. */
    readonly torn = false
  ) {}

  /** Counts one operation; true when this is the one that crashes. */
  tick(): boolean {
    if (this.crashed) throw new CrashError()
    this.ops++
    if (this.ops === this.crashAt) {
      this.crashed = true
      return true
    }
    return false
  }
}

export class SimDevice implements WritableDevice {
  readonly path: string
  readonly sectorSize: number
  private current: Buffer
  private durable: Buffer
  private pending: { offset: number; data: Buffer }[] = []

  constructor(
    private world: World,
    image: Buffer,
    sectorSize = 512,
    path = 'sim'
  ) {
    this.current = Buffer.from(image)
    this.durable = Buffer.from(image)
    this.sectorSize = sectorSize
    this.path = path
  }

  get size(): number {
    return this.current.length
  }

  /** The bytes reads see now (including unflushed writes). */
  get bytes(): Buffer {
    return this.current
  }

  async read(offset: number, length: number): Promise<Buffer> {
    if (this.world.crashed) throw new CrashError()
    return Buffer.from(this.current.subarray(Math.min(offset, this.size), Math.min(offset + length, this.size)))
  }

  async write(offset: number, data: Buffer): Promise<void> {
    if (offset + data.length > this.size) throw new RangeError('write past the end')
    if (this.world.tick()) {
      if (this.world.torn) {
        const half = Buffer.from(data.subarray(0, Math.floor(data.length / 2)))
        half.copy(this.current, offset)
        this.pending.push({ offset, data: half })
      }
      throw new CrashError()
    }
    const copy = Buffer.from(data)
    copy.copy(this.current, offset)
    this.pending.push({ offset, data: copy })
  }

  async flush(): Promise<void> {
    if (this.world.tick()) throw new CrashError()
    for (const p of this.pending) p.data.copy(this.durable, p.offset)
    this.pending = []
  }

  async close(): Promise<void> {}

  /** The device after power returns. */
  reboot(survival: Survival): Buffer {
    const out = Buffer.from(this.durable)
    this.pending.forEach((p, i) => {
      if (survival === 'keep' || (survival === 'alternate' && i % 2 === 1)) p.data.copy(out, p.offset)
    })
    return out
  }
}
