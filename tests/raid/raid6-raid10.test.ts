import { describe, expect, it } from 'vitest'
import { BufferDevice } from '../../src/engine/device'
import { raid10Copies, RAID5_LAYOUTS, RaidDevice, validateConfig, type RaidConfig } from '../../src/engine/raid/array'
import { detectArrays } from '../../src/engine/raid/detect'
import { gfInv, gfMul, gfPow2 } from '../../src/engine/raid/gf256'
import { md1Superblock, noise, splitRaid0, splitRaid10Near, splitRaid6, withPadding } from './fixtures'

const devs = (bufs: Buffer[]) => bufs.map((b, i) => new BufferDevice(b, `m${i}.img`))

async function readAll(dev: RaidDevice, step = 10007): Promise<Buffer> {
  // Odd step sizes cross chunk boundaries at every possible alignment.
  const parts: Buffer[] = []
  for (let o = 0; o < dev.size; o += step) parts.push(await dev.read(o, step))
  return Buffer.concat(parts)
}

const cfg = (c: Partial<RaidConfig> & Pick<RaidConfig, 'level' | 'order'>): RaidConfig => ({ chunk: 4096, layout: 'left-symmetric', offsets: Array(c.order.length).fill(0), ...c })

function* missingSets(n: number, upTo: number): Generator<number[]> {
  yield []
  for (let a = 0; a < n; a++) {
    yield [a]
    if (upTo > 1) for (let b = a + 1; b < n; b++) yield [a, b]
  }
}

describe('GF(2^8) as md raid6', () => {
  it('uses polynomial 0x11d with generator 2', () => {
    expect(gfMul(0x80, 2)).toBe(0x1d)
    expect(gfPow2(8)).toBe(0x1d)
    expect(gfPow2(255)).toBe(1)
    for (let a = 1; a < 256; a++) expect(gfMul(a, gfInv(a))).toBe(1)
  })
})

describe('RAID 6', () => {
  for (const n of [4, 5]) {
    for (const layout of RAID5_LAYOUTS) {
      it(`${n} disks ${layout}: complete, and rebuilt with every one and two members missing`, async () => {
        const chunk = 4096
        const vol = noise((n - 2) * chunk * n * 3, 31 + n)
        const disks = splitRaid6(vol, chunk, n, layout)
        for (const gone of missingSets(n, 2)) {
          const order = [...Array(n).keys()].map((m) => (gone.includes(m) ? -1 : m))
          const dev = new RaidDevice(devs(disks), cfg({ level: 'raid6', order, layout }))
          expect(dev.size).toBe(vol.length)
          const got = await readAll(dev)
          expect(got.equals(vol), `missing ${gone.join(',') || 'none'}`).toBe(true)
        }
      })
    }
  }

  it('rebuilds with shuffled members and a data offset', async () => {
    const chunk = 16384
    const vol = noise(3 * chunk * 12, 9)
    const disks = withPadding(splitRaid6(vol, chunk, 5, 'left-symmetric'), 8192)
    // Images handed in as disks 3, 0, 4, 1, 2; the slot order maps them back. Disks 1 and 4 are missing.
    const shuffled = [disks[3]!, disks[0]!, disks[4]!, disks[1]!, disks[2]!]
    const dev = new RaidDevice(devs(shuffled), cfg({ level: 'raid6', order: [1, -1, 4, 0, -1], chunk, offsets: Array(5).fill(8192) }))
    expect(dev.size).toBe(vol.length)
    expect((await readAll(dev)).equals(vol)).toBe(true)
  })

  it('refuses three missing members and too few slots', () => {
    const m = devs([Buffer.alloc(65536), Buffer.alloc(65536), Buffer.alloc(65536), Buffer.alloc(65536), Buffer.alloc(65536)])
    expect(() => new RaidDevice(m, cfg({ level: 'raid6', order: [0, -1, -1, -1, 4] }))).toThrow(/at most two missing/)
    expect(() => new RaidDevice(m, cfg({ level: 'raid6', order: [0, 1, 2] }))).toThrow(/at least 4/)
  })
})

describe('RAID 10', () => {
  it('places copies as the mdadm near-layout pictures show', () => {
    // 3 drives, n2:  A1 A1 A2 / A2 A3 A3 / A4 A4 A5 / A5 A6 A6
    const three = [0, 1, 2, 3, 4, 5].map((k) => raid10Copies(k, 3, 2))
    expect(three).toEqual([
      [{ slot: 0, row: 0 }, { slot: 1, row: 0 }],
      [{ slot: 2, row: 0 }, { slot: 0, row: 1 }],
      [{ slot: 1, row: 1 }, { slot: 2, row: 1 }],
      [{ slot: 0, row: 2 }, { slot: 1, row: 2 }],
      [{ slot: 2, row: 2 }, { slot: 0, row: 3 }],
      [{ slot: 1, row: 3 }, { slot: 2, row: 3 }]
    ])
    // 4 drives, n2: A1 A1 A2 A2 / A3 A3 A4 A4
    expect(raid10Copies(3, 4, 2)).toEqual([{ slot: 2, row: 1 }, { slot: 3, row: 1 }])
  })

  for (const [n, copies] of [[4, 2], [3, 2], [5, 2], [5, 3], [6, 3]] as const) {
    it(`near layout, ${n} disks, ${copies} copies: complete and with members missing`, async () => {
      const chunk = 4096
      const vol = noise(chunk * n * 6, 50 + n * copies)
      const disks = splitRaid10Near(vol, chunk, n, copies)
      for (const gone of missingSets(n, copies - 1)) {
        const order = [...Array(n).keys()].map((m) => (gone.includes(m) ? -1 : m))
        const dev = new RaidDevice(devs(disks), cfg({ level: 'raid10', order, copies }))
        expect(dev.size).toBe(vol.length)
        expect((await readAll(dev)).equals(vol), `missing ${gone.join(',') || 'none'}`).toBe(true)
      }
    })
  }

  it('reads plain striped mirrors (RAID 1+0 with adjacent pairs)', async () => {
    const chunk = 65536
    const vol = noise(chunk * 2 * 8, 77)
    const [a, b] = splitRaid0(vol, chunk, 2)
    // Pair 1 = a + its mirror, pair 2 = b + its mirror. One disk of each pair is gone.
    const dev = new RaidDevice(devs([a!, Buffer.from(a!), b!, Buffer.from(b!)]), cfg({ level: 'raid10', order: [-1, 1, 2, -1], chunk, copies: 2 }))
    expect(dev.size).toBe(vol.length)
    expect((await readAll(dev, 65521)).equals(vol)).toBe(true)
  })

  it('refuses arrays that lost every copy of some data, and bad copy counts', () => {
    const m = devs([0, 1, 2, 3].map(() => Buffer.alloc(65536)))
    expect(() => new RaidDevice(m, cfg({ level: 'raid10', order: [-1, -1, 2, 3], copies: 2 }))).toThrow(/positions 1 and 2 are all missing/)
    expect(() => new RaidDevice(m.slice(0, 3), cfg({ level: 'raid10', order: [0, -1, -1], copies: 2 }))).toThrow(/lost every copy/)
    expect(() => new RaidDevice(m, cfg({ level: 'raid10', order: [0, 1, 2, 3] }))).toThrow(/copies/)
    expect(() => new RaidDevice(m, cfg({ level: 'raid10', order: [0, 1, 2, 3], copies: 5 }))).toThrow(/2 to 4 copies/)
  })

  it('validateConfig requires the copy count', () => {
    const sizes = [1 << 20, 1 << 20, 1 << 20, 1 << 20]
    const base = { level: 'raid10', order: [0, 1, 2, 3], chunk: 65536, layout: 'left-symmetric', offsets: [0, 0, 0, 0] }
    expect(validateConfig({ ...base, copies: 2 }, sizes)).toMatchObject({ level: 'raid10', copies: 2 })
    expect(() => validateConfig(base, sizes)).toThrow(/copies/)
    expect(() => validateConfig({ ...base, copies: 1 }, sizes)).toThrow(/copies/)
    expect(validateConfig({ ...base, level: 'raid6', layout: 'right-asymmetric' }, sizes)).toMatchObject({ level: 'raid6', layout: 'right-asymmetric' })
  })
})

describe('md superblocks for RAID 6 and RAID 10', () => {
  const uuid = Buffer.from('0badc0de0badc0de0badc0de0badc0de', 'hex')
  const withMd = (disks: Buffer[], level: number, layout: number, chunk: number) =>
    withPadding(disks, 2048 * 512, 65536).map((m, disk) => {
      md1Superblock(
        {
          uuid,
          name: 'nas:3',
          level,
          layout,
          chunkSectors: chunk / 512,
          raidDisks: disks.length,
          dataOffsetSectors: 2048,
          dataSizeSectors: disks[0]!.length / 512,
          sizeSectors: disks[0]!.length / 512,
          devNumber: disk,
          roles: disks.map((_, i) => i),
          events: 9
        },
        8
      ).copy(m, 4096)
      return m
    })

  it('assembles RAID 6 from the superblocks with two members absent', async () => {
    const chunk = 16384
    const vol = noise(3 * chunk * 10, 13)
    const members = withMd(splitRaid6(vol, chunk, 5, 'left-symmetric'), 6, 2, chunk)
    // Only images of disks 4, 1 and 2 are here.
    const r = await detectArrays(devs([members[4]!, members[1]!, members[2]!]), { levels: [] })
    const top = r.candidates.find((c) => c.source === 'md')!
    expect(top.config).toMatchObject({ level: 'raid6', layout: 'left-symmetric', chunk, order: [-1, 1, 2, -1, 0] })
    const dev = new RaidDevice(devs([members[4]!, members[1]!, members[2]!]), top.config)
    expect((await dev.read(0, vol.length)).equals(vol)).toBe(true)
  })

  it('assembles RAID 10 near n2 from the superblocks', async () => {
    const chunk = 8192
    const vol = noise(chunk * 4 * 6, 14)
    const members = withMd(splitRaid10Near(vol, chunk, 4, 2), 10, 0x102, chunk)
    const r = await detectArrays(devs([members[0]!, members[3]!, members[2]!]), { levels: [] })
    const top = r.candidates.find((c) => c.source === 'md')!
    expect(top.config).toMatchObject({ level: 'raid10', copies: 2, chunk, order: [0, -1, 2, 1] })
    expect(top.description).toMatch(/RAID 10.*near, 2 copies/)
    const dev = new RaidDevice(devs([members[0]!, members[3]!, members[2]!]), top.config)
    expect((await dev.read(0, vol.length)).equals(vol)).toBe(true)
  })

  it('says which RAID 10 layouts it cannot read', async () => {
    const chunk = 8192
    const members = withMd(splitRaid10Near(noise(chunk * 8, 1), chunk, 4, 2), 10, 0x201, chunk)
    const r = await detectArrays(devs(members), { levels: [] })
    expect(r.candidates.filter((c) => c.source === 'md')).toHaveLength(0)
    expect(r.notes.join('\n')).toMatch(/far f2 layout.*Only the near layout/)
  })
})
