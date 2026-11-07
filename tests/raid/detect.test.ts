import { describe, expect, it } from 'vitest'
import { BufferDevice } from '../../src/engine/device'
import { RaidDevice } from '../../src/engine/raid/array'
import { detectArrays } from '../../src/engine/raid/detect'
import { ExtVolume } from '../../src/engine/raid/ext'
import { readMdSuperblocks } from '../../src/engine/raid/md'
import { makeExt4, md090Superblock, md1Superblock, noise, splitRaid0, splitRaid5x4, withPadding } from './fixtures'

const devs = (bufs: Buffer[]) => bufs.map((b, i) => new BufferDevice(b, `member${i}.img`))

/** Members handed over in a shuffled order: `shuffle[i]` is the true disk at position i. */
const shuffle = [2, 0, 3, 1]
const trueOrder = [0, 1, 2, 3].map((disk) => shuffle.indexOf(disk))

describe('parameter detection by search', () => {
  it('finds RAID 0 member order and chunk size', async () => {
    const vol = makeExt4(7, 10).img
    const disks = splitRaid0(vol, 16384, 4)
    const members = devs(shuffle.map((d) => disks[d]!))
    const r = await detectArrays(members)
    const top = r.candidates[0]!
    expect(top.config).toMatchObject({ level: 'raid0', chunk: 16384, order: trueOrder })
    expect(top.score).toBeGreaterThan(r.candidates[1]!.score)
    const vol2 = await ExtVolume.open(new RaidDevice(members, top.config))
    expect((await vol2.listDir('/')).entries.length).toBe(16)
  })

  for (const layout of ['left-symmetric', 'right-asymmetric']) {
    it(`finds RAID 5 ${layout} with shuffled members`, async () => {
      const ext = makeExt4(7, 10).img
      const chunk = 16384
      const vol = Buffer.concat([ext, noise(3 * chunk * 43 - ext.length, 3)])
      const disks = splitRaid5x4(vol, chunk, layout)
      const r = await detectArrays(devs(shuffle.map((d) => disks[d]!)))
      const top = r.candidates[0]!
      expect(top.config).toMatchObject({ level: 'raid5', chunk, layout, order: trueOrder })
      expect(top.evidence.join('\n')).toMatch(/parity is consistent/)
      expect(top.score).toBeGreaterThan(r.candidates[1]!.score)
    })
  }

  it('finds RAID 5 with one member missing', async () => {
    const ext = makeExt4(7, 10).img
    const chunk = 16384
    const vol = Buffer.concat([ext, noise(3 * chunk * 43 - ext.length, 3)])
    const disks = splitRaid5x4(vol, chunk, 'left-symmetric')
    // Disk 2 is lost; the others arrive as [3, 0, 1].
    const r = await detectArrays(devs([disks[3]!, disks[0]!, disks[1]!]), { missing: 1, levels: ['raid5'] })
    const top = r.candidates[0]!
    expect(top.config).toMatchObject({ level: 'raid5', chunk, layout: 'left-symmetric', order: [1, 2, -1, 0] })
    const assembled = new RaidDevice(devs([disks[3]!, disks[0]!, disks[1]!]), top.config)
    expect((await assembled.read(0, ext.length)).equals(ext)).toBe(true)
  })
})

describe('md superblocks', () => {
  const uuid = Buffer.from('a1b2c3d4e5f60718293a4b5c6d7e8f90', 'hex')

  it('reads md v1.2 and assembles from it, ranking it first', async () => {
    const ext = makeExt4(7, 10).img
    const chunk = 65536
    const vol = Buffer.concat([ext, noise(3 * chunk * 11 - ext.length, 4)])
    const disks = splitRaid5x4(vol, chunk, 'left-symmetric')
    const dataOffset = 2048 // sectors = 1 MiB, the mdadm default for small disks
    const members = withPadding(disks, dataOffset * 512, 65536).map((m, disk) => {
      // dev_number differs from role on purpose: roles map dev_number -> slot.
      const roles = [3, 2, 1, 0]
      md1Superblock(
        {
          uuid,
          name: 'nas:2',
          level: 5,
          layout: 2,
          chunkSectors: chunk / 512,
          raidDisks: 4,
          dataOffsetSectors: dataOffset,
          dataSizeSectors: disks[0]!.length / 512 + 128,
          sizeSectors: disks[0]!.length / 512,
          devNumber: 3 - disk,
          roles,
          events: 42
        },
        8
      ).copy(m, 4096)
      return m
    })
    const shuffled = devs(shuffle.map((d) => members[d]!))
    const sbs = await readMdSuperblocks(shuffled[0]!)
    expect(sbs).toHaveLength(1)
    expect(sbs[0]).toMatchObject({ version: '1.2', level: 5, layout: 2, chunk, raidDisks: 4, role: 2, dataOffset: 1 << 20, name: 'nas:2', checksumOk: true, events: 42 })
    const r = await detectArrays(shuffled, { levels: ['raid5'], chunks: [chunk] })
    const top = r.candidates[0]!
    expect(top.source).toBe('md')
    expect(top.config).toMatchObject({ level: 'raid5', chunk, layout: 'left-symmetric', order: trueOrder, offsets: [1 << 20, 1 << 20, 1 << 20, 1 << 20] })
    const dev = new RaidDevice(shuffled, top.config)
    expect(dev.size).toBe(vol.length)
    expect((await dev.read(0, ext.length)).equals(ext)).toBe(true)
  })

  it('flags a corrupted superblock checksum', async () => {
    const m = Buffer.alloc(1 << 20)
    const sb = md1Superblock({ uuid, name: 'x', level: 1, layout: 0, chunkSectors: 0, raidDisks: 2, dataOffsetSectors: 16, dataSizeSectors: 100, sizeSectors: 100, devNumber: 0, roles: [0, 1], events: 1 }, 8)
    sb[40] ^= 1
    sb.copy(m, 4096)
    expect((await readMdSuperblocks(new BufferDevice(m)))[0]!.checksumOk).toBe(false)
  })

  it('reads md v0.90 at the end of the member', async () => {
    const size = 1 << 20
    const m = Buffer.alloc(size + 12345)
    md090Superblock({ level: 1, raidDisks: 2, chunk: 65536, layout: 0, sizeKb: 960, raidDisk: 1, uuid: [1, 2, 3, 4] }).copy(m, size - 65536)
    const [sb] = await readMdSuperblocks(new BufferDevice(m))
    expect(sb).toMatchObject({ version: '0.90', level: 1, raidDisks: 2, role: 1, dataOffset: 0, dataSize: 960 * 1024, at: size - 65536, events: 5 })
  })
})
