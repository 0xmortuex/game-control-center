import { describe, expect, it } from 'vitest'
import { BufferDevice } from '../../src/engine/device'
import { raid5Map, RAID5_LAYOUTS, RaidDevice, validateConfig, type Raid5Layout, type RaidConfig } from '../../src/engine/raid/array'
import { summarizeArray } from '../../src/engine/raid/probe'
import { makeFat } from '../util/images'
import { noise, splitRaid0, splitRaid5x4, withPadding } from './fixtures'

const devs = (bufs: Buffer[]) => bufs.map((b, i) => new BufferDevice(b, `m${i}.img`))

async function readAll(dev: RaidDevice, step = 100003): Promise<Buffer> {
  // Odd step sizes cross chunk boundaries at every possible alignment.
  const parts: Buffer[] = []
  for (let o = 0; o < dev.size; o += step) parts.push(await dev.read(o, step))
  return Buffer.concat(parts)
}

const cfg = (c: Partial<RaidConfig> & Pick<RaidConfig, 'level' | 'order'>, n: number): RaidConfig => ({ chunk: 65536, layout: 'left-symmetric', offsets: Array(n).fill(0), ...c })

describe('RAID 5 placement', () => {
  it('matches the md diagrams for 4 disks', () => {
    // First chunk of stripe 1 (chunk 3): left-symmetric puts it on disk 3, left-asymmetric on 0,
    // right-symmetric on 2, right-asymmetric on 0.
    const at = (layout: Raid5Layout) => raid5Map(3 * 4096, 4, 4096, layout)
    expect(at('left-symmetric')).toMatchObject({ slot: 3, parity: 2, at: 4096 })
    expect(at('left-asymmetric')).toMatchObject({ slot: 0, parity: 2 })
    expect(at('right-symmetric')).toMatchObject({ slot: 2, parity: 1 })
    expect(at('right-asymmetric')).toMatchObject({ slot: 0, parity: 1 })
  })
})

describe('virtual arrays reassemble byte for byte', () => {
  const vol = noise(3 * 64 * 1024 * 7, 5) // whole stripes for 3 and 4 data disks with 16K/64K chunks

  it('RAID 0 with shuffled member order and a data offset', async () => {
    const chunk = 16384
    const disks = withPadding(splitRaid0(vol, chunk, 3), 8192, 4096)
    const members = devs([disks[2]!, disks[0]!, disks[1]!])
    const dev = new RaidDevice(members, cfg({ level: 'raid0', order: [1, 2, 0], chunk, offsets: [8192, 8192, 8192] }, 3))
    expect(dev.size).toBe(vol.length)
    expect((await readAll(dev)).equals(vol)).toBe(true)
  })

  it('RAID 1 from any healthy member', async () => {
    const dev = new RaidDevice(devs([vol, vol]), cfg({ level: 'raid1', order: [-1, 1] }, 2))
    expect((await readAll(dev)).equals(vol)).toBe(true)
  })

  it('JBOD concatenates members of different sizes', async () => {
    const a = vol.subarray(0, 100000)
    const b = vol.subarray(100000, 350000)
    const c = vol.subarray(350000)
    const members = devs([Buffer.concat([noise(512, 1), b]), c, a])
    const dev = new RaidDevice(members, cfg({ level: 'jbod', order: [2, 0, 1], offsets: [512, 0, 0] }, 3))
    expect(dev.size).toBe(vol.length)
    expect((await readAll(dev, 77777)).equals(vol)).toBe(true)
  })

  for (const layout of RAID5_LAYOUTS) {
    it(`RAID 5 ${layout}: complete, and rebuilt with each member missing`, async () => {
      const chunk = 16384
      const disks = splitRaid5x4(vol, chunk, layout)
      const full = new RaidDevice(devs(disks), cfg({ level: 'raid5', order: [0, 1, 2, 3], chunk, layout }, 4))
      expect(full.size).toBe(vol.length)
      expect((await readAll(full)).equals(vol)).toBe(true)
      for (let gone = 0; gone < 4; gone++) {
        const order = [0, 1, 2, 3].map((m) => (m === gone ? -1 : m))
        const degraded = new RaidDevice(devs(disks), cfg({ level: 'raid5', order, chunk, layout }, 4))
        expect((await readAll(degraded)).equals(vol)).toBe(true)
      }
    })
  }

  it('RAID 5 carrying a FAT16 volume is recognised after assembly', async () => {
    const fat = makeFat(16)
    const chunk = 65536
    const padded = Buffer.concat([fat.img, Buffer.alloc(3 * chunk - (fat.img.length % (3 * chunk)))])
    const disks = splitRaid5x4(padded, chunk, 'left-symmetric')
    const dev = new RaidDevice(devs([disks[0]!, disks[1]!, disks[2]!, Buffer.alloc(0)]), cfg({ level: 'raid5', order: [0, 1, 2, -1], chunk }, 4))
    const s = await summarizeArray(dev)
    expect(s.volumes[0]!.kind).toBe('fat16')
  })

  it('refuses impossible arrays', () => {
    const m = devs([vol, vol, vol])
    expect(() => new RaidDevice(m, cfg({ level: 'raid0', order: [0, -1] }, 3))).toThrow(/every member/)
    expect(() => new RaidDevice(m, cfg({ level: 'raid5', order: [0, -1, -1] }, 3))).toThrow(/one missing/)
    expect(() => new RaidDevice(m, cfg({ level: 'raid5', order: [0, 0, 1] }, 3))).toThrow(/twice/)
    expect(() => new RaidDevice(m, cfg({ level: 'raid0', order: [0, 1], chunk: 3000 }, 3))).toThrow(/chunk/)
  })

  it('clamps member lengths to what the image holds', () => {
    const short = new BufferDevice(Buffer.alloc(1000))
    const dev = new RaidDevice([short], { level: 'jbod', order: [0], chunk: 65536, layout: 'left-symmetric', offsets: [0], lengths: [5000] })
    expect(dev.size).toBe(1000)
  })
})

describe('validateConfig', () => {
  const sizes = [1 << 20, 1 << 20, 1 << 20]
  it('accepts a good config', () => {
    expect(validateConfig({ level: 'raid5', order: [2, -1, 0], chunk: 65536, layout: 'right-asymmetric', offsets: [0, 4096, 0] }, sizes)).toMatchObject({ level: 'raid5', order: [2, -1, 0] })
  })
  it('rejects bad numbers', () => {
    const base = { level: 'raid0', order: [0, 1, 2], chunk: 65536, layout: 'left-symmetric', offsets: [0, 0, 0] }
    expect(() => validateConfig({ ...base, level: 'raid6' }, sizes)).toThrow(/level/)
    expect(() => validateConfig({ ...base, chunk: 65535 }, sizes)).toThrow(/power of two/)
    expect(() => validateConfig({ ...base, chunk: '64k' }, sizes)).toThrow(/chunk/)
    expect(() => validateConfig({ ...base, order: [0, 1, 3] }, sizes)).toThrow(/slot 3/)
    expect(() => validateConfig({ ...base, offsets: [0, 100, 0] }, sizes)).toThrow(/multiple of 512/)
    expect(() => validateConfig({ ...base, offsets: [0, -512, 0] }, sizes)).toThrow(/offset/)
    expect(() => validateConfig({ ...base, offsets: [0, 0] }, sizes)).toThrow(/every member/)
    expect(() => validateConfig({ ...base, layout: 'diagonal' }, sizes)).toThrow(/layout/)
  })
})
