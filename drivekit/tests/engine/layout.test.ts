import { describe, expect, it } from 'vitest'
import { BufferDevice, HandleDevice, SliceDevice } from '../../src/engine/device'
import { readLogical } from '../../src/engine/extents'
import { quickScan } from '../../src/engine/fs/detect'
import { readLayout } from '../../src/engine/partitions'
import { makeFat } from '../util/images'

function mbrEntry(mbr: Buffer, i: number, type: number, startLba: number, sectors: number) {
  const o = 446 + 16 * i
  mbr[o + 4] = type
  mbr.writeUInt32LE(startLba, o + 8)
  mbr.writeUInt32LE(sectors, o + 12)
}

describe('partition layout', () => {
  it('treats a disk with a boot sector at 0 as a single volume', async () => {
    const f = makeFat(16)
    const l = await readLayout(new BufferDevice(f.img))
    expect(l.scheme).toBe('none')
    expect(l.partitions).toEqual([{ index: 1, scheme: 'none', offset: 0, size: f.img.length, type: '', fs: 'fat16' }])
  })

  it('reads MBR partitions and detects their file systems', async () => {
    const vol = makeFat(16).img
    const start = 2048
    const disk = Buffer.alloc(start * 512 + vol.length + 512 * 100)
    vol.copy(disk, start * 512)
    mbrEntry(disk, 0, 0x06, start, vol.length / 512)
    mbrEntry(disk, 1, 0x07, start + vol.length / 512, 50) // empty NTFS-type partition
    disk[510] = 0x55
    disk[511] = 0xaa
    const dev = new BufferDevice(disk)
    const l = await readLayout(dev)
    expect(l.scheme).toBe('mbr')
    expect(l.partitions.map((p) => [p.offset, p.type, p.fs])).toEqual([
      [start * 512, '06', 'fat16'],
      [(start + vol.length / 512) * 512, '07', null]
    ])
    // Quick scan works through the partition slice.
    const p = l.partitions[0]!
    const res = await quickScan(new SliceDevice(dev, p.offset, p.size), { onFound: () => {} })
    expect(res.fs).toBe('fat16')
  })

  it('reads GPT partitions with names', async () => {
    const disk = Buffer.alloc(512 * 200)
    mbrEntry(disk, 0, 0xee, 1, 199)
    disk[510] = 0x55
    disk[511] = 0xaa
    const h = disk.subarray(512)
    h.write('EFI PART', 0, 'latin1')
    h.writeBigUInt64LE(2n, 72)
    h.writeUInt32LE(4, 80)
    h.writeUInt32LE(128, 84)
    const e = disk.subarray(1024, 1024 + 128)
    Buffer.from('a2a0d0ebe5b9334487c068b6b72699c7', 'hex').copy(e, 0) // Basic data
    e.writeBigUInt64LE(34n, 32)
    e.writeBigUInt64LE(99n, 40)
    e.write('Data', 56, 'utf16le')
    const l = await readLayout(new BufferDevice(disk))
    expect(l.scheme).toBe('gpt')
    expect(l.partitions).toHaveLength(1)
    expect(l.partitions[0]).toMatchObject({ offset: 34 * 512, size: 66 * 512, name: 'Data', type: 'EBD0A0A2-B9E5-4433-87C0-68B6B72699C7' })
  })
})

describe('device reads', () => {
  it('widens unaligned reads to sector boundaries for raw devices', async () => {
    const data = Buffer.from(Buffer.alloc(4096).map((_, i) => i & 0xff))
    const calls: [number, number][] = []
    const fh = {
      read: async (buf: Buffer, off: number, len: number, pos: number) => {
        calls.push([pos, len])
        if (pos % 512 || len % 512) throw new Error('unaligned')
        const n = data.copy(buf, off, pos, pos + len)
        return { bytesRead: n, buffer: buf }
      },
      close: async () => {}
    }
    const dev = new HandleDevice('fake', fh as never, data.length, 512)
    const b = await dev.read(700, 100)
    expect(b.equals(data.subarray(700, 800))).toBe(true)
    expect(calls).toEqual([[512, 512]])
    expect((await dev.read(4000, 500)).length).toBe(96)
  })

  it('reads sparse runs as zeros', async () => {
    const dev = new BufferDevice(Buffer.from('abcdefgh'))
    const out = await readLogical(dev, [{ offset: 0, length: 2 }, { offset: -1, length: 3 }, { offset: 6, length: 2 }], 1, 6)
    expect(out.toString('latin1')).toBe('b\0\0\0gh')
  })

  it('refuses slices that run past the device', () => {
    expect(() => new SliceDevice(new BufferDevice(Buffer.alloc(10)), 5, 6)).toThrow(/exceeds/)
  })
})
