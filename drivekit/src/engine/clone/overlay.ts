// A device whose reads come from `base` except inside overlay windows, which are served by other
// devices. Used to read a live Windows volume from a shadow copy (a frozen, consistent view)
// while the rest of the disk (boot areas, other partitions) comes from the physical disk.

import { checkRange, type BlockDevice } from '../device'

export interface Overlay {
  offset: number
  dev: BlockDevice
}

export class OverlayDevice implements BlockDevice {
  readonly path: string
  readonly size: number
  private base: BlockDevice
  private overlays: Overlay[]

  constructor(base: BlockDevice, overlays: Overlay[]) {
    const sorted = [...overlays].sort((a, b) => a.offset - b.offset)
    for (let i = 0; i < sorted.length; i++) {
      const o = sorted[i]!
      checkRange(o.offset, o.dev.size)
      if (o.offset + o.dev.size > base.size) throw new RangeError(`Overlay at ${o.offset} runs past the end of ${base.path}`)
      const next = sorted[i + 1]
      if (next && o.offset + o.dev.size > next.offset) throw new RangeError(`Overlays at ${o.offset} and ${next.offset} overlap`)
    }
    this.base = base
    this.overlays = sorted
    this.path = base.path
    this.size = base.size
  }

  async read(offset: number, length: number): Promise<Buffer> {
    checkRange(offset, length)
    const end = Math.min(offset + length, this.size)
    if (end <= offset) return Buffer.alloc(0)
    const parts: Buffer[] = []
    let pos = offset
    while (pos < end) {
      const inside = this.overlays.find((o) => pos >= o.offset && pos < o.offset + o.dev.size)
      if (inside) {
        const stop = Math.min(end, inside.offset + inside.dev.size)
        const b = await inside.dev.read(pos - inside.offset, stop - pos)
        if (b.length !== stop - pos) throw new Error(`Short read from ${inside.dev.path} at ${pos - inside.offset}`)
        parts.push(b)
        pos = stop
        continue
      }
      const nextStart = this.overlays.find((o) => o.offset > pos)?.offset ?? end
      const stop = Math.min(end, nextStart)
      const b = await this.base.read(pos, stop - pos)
      parts.push(b)
      if (b.length !== stop - pos) break
      pos = stop
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts)
  }

  async close(): Promise<void> {
    for (const o of this.overlays) await o.dev.close()
  }
}
