import { describe, expect, it } from 'vitest'
import { BufferDevice, type BlockDevice } from '../../src/engine/device'
import { lvmCrc, openLogicalVolumes, openPhysicalVolume, parseLvmText } from '../../src/engine/raid/lvm'
import { identifyVolume, openArrayVolumes } from '../../src/engine/raid/probe'
import { makeExt4, noise } from './fixtures'
import { lvmUuid, pvImage, refCrc, vgText, type LvSpec, type VgSpec } from './lvm-fixtures'

const KIB = 1024

async function readAll(dev: BlockDevice, step = 50021): Promise<Buffer> {
  const parts: Buffer[] = []
  for (let o = 0; o < dev.size; o += step) parts.push(await dev.read(o, step))
  return Buffer.concat(parts)
}

const pv0 = lvmUuid(1)

/**
 * One PV, 64 KiB extents, first extent at 128 KiB, 40 extents. LV "data" holds an ext4 volume in two
 * segments placed backwards on the PV; "hidden" is an internal LV; "thin" uses a thin segment.
 */
function buildPv(edit: (spec: VgSpec) => void = () => {}, textEdit: (t: string) => string = (t) => t, pvOpts: { textOffset?: number } = {}) {
  const ext = makeExt4(7, 3).img
  const extent = 64 * KIB
  const peStart = 128 * KIB
  const lvs: LvSpec[] = [
    { name: 'data', segments: [{ start: 0, count: 16, stripes: [['pv0', 20]] }, { start: 16, count: 16, stripes: [['pv0', 2]] }] },
    { name: 'hidden', visible: false, segments: [{ start: 0, count: 2, stripes: [['pv0', 36]] }] },
    { name: 'thin', segments: [{ start: 0, count: 4, type: 'thin', stripes: [] }] }
  ]
  const spec: VgSpec = { name: 'vg1', seqno: 3, extentSize: extent / 512, pvs: [{ name: 'pv0', uuid: pv0.dashed, peStart: peStart / 512, peCount: 40 }], lvs }
  edit(spec)
  const img = pvImage({ uuid: pv0.raw, size: peStart + 40 * extent, peStart, text: textEdit(vgText(spec)), ...pvOpts })
  ext.copy(img, peStart + 20 * extent, 0, 16 * extent)
  ext.copy(img, peStart + 2 * extent, 16 * extent)
  return { img, ext }
}

describe('LVM checksum', () => {
  it('matches the bitwise reference', () => {
    const b = noise(1000, 4)
    expect(lvmCrc(b)).toBe(refCrc(b))
    expect(lvmCrc(b.subarray(400), lvmCrc(b.subarray(0, 400)))).toBe(refCrc(b))
  })
})

describe('LVM text metadata', () => {
  it('parses sections, lists, strings with escapes and comments', () => {
    const t = parseLvmText('a {\n  b = "x \\"q\\" \\\\ y" # note\n  l = [ "p", 1, -2 ]\n  e = []\n  s { n = 42 }\n}\nversion = 1\n')
    const a = t.get('a') as Map<string, unknown>
    expect(a.get('b')).toBe('x "q" \\ y')
    expect(a.get('l')).toEqual(['p', 1, -2])
    expect(a.get('e')).toEqual([])
    expect((a.get('s') as Map<string, unknown>).get('n')).toBe(42)
    expect(t.get('version')).toBe(1)
  })

  it('reports syntax errors with their line', () => {
    expect(() => parseLvmText('a {\nb = "open\n')).toThrow(/unterminated string/)
    expect(() => parseLvmText('a {\nb = 1\nb = 2\n}')).toThrow(/line 3: "b" appears twice/)
    expect(() => parseLvmText('a {\nb = 1\n')).toThrow(/missing "}"/)
    expect(() => parseLvmText('a = [1 2]')).toThrow(/expected "," or "]"/)
    expect(() => parseLvmText('x = 99999999999999999999')).toThrow(/too large/)
  })
})

describe('LVM physical and logical volumes', () => {
  it('reads a linear LV in two out-of-order segments', async () => {
    const { img, ext } = buildPv()
    const pv = await openPhysicalVolume(new BufferDevice(img, 'pv.img'))
    expect(pv!.label).toMatchObject({ sector: 1, uuid: pv0.raw, dataAreas: [{ offset: 128 * KIB, size: 0 }], metadataAreas: [{ offset: 4096, size: 65536 }] })
    expect(pv!.vg).toMatchObject({ name: 'vg1', seqno: 3, extentSize: 64 * KIB })
    const lvs = openLogicalVolumes([pv!])
    // The hidden LV is internal and not listed.
    expect(lvs.map((l) => l.lv.name)).toEqual(['data', 'thin'])
    const data = lvs[0]!.dev!
    expect(data.size).toBe(ext.length)
    expect((await readAll(data)).equals(ext)).toBe(true)
    expect(lvs[1]!.dev).toBeNull()
    expect(lvs[1]!.problem).toMatch(/segment type "thin" is not supported/)
  })

  it('lists LVs as volumes of the assembled array, browsable when they hold ext', async () => {
    const { img, ext } = buildPv()
    const { summary, devices } = await openArrayVolumes(new BufferDevice(img, 'md0'))
    expect(summary.volumes.map((v) => [v.index, v.kind, v.lv?.name])).toEqual([
      [1, 'lvm', undefined],
      [2, 'ext4', 'data'],
      [3, null, 'thin']
    ])
    expect(summary.volumes[0]!.notes[0]).toMatch(/volume group "vg1"/)
    expect(summary.volumes[1]).toMatchObject({ browsable: true, size: ext.length, lv: { vg: 'vg1', name: 'data' } })
    expect(summary.volumes[2]!.notes.join(' ')).toMatch(/can't be read: .*thin/)
    expect((await readAll(devices.get(2)!)).equals(ext)).toBe(true)
    expect(devices.has(3)).toBe(false)
  })

  it('reads metadata that wraps around the end of the metadata area', async () => {
    const { img, ext } = buildPv(undefined, undefined, { textOffset: 65536 - 300 })
    const [lv] = openLogicalVolumes([(await openPhysicalVolume(new BufferDevice(img)))!])
    expect((await readAll(lv!.dev!)).equals(ext)).toBe(true)
  })

  it('reads a striped LV across two PVs and uses the newest metadata', async () => {
    const extent = 32 * KIB
    const stripe = 8 * KIB
    const peStart = 64 * KIB
    const a = lvmUuid(2)
    const b = lvmUuid(3)
    const pvs = [
      { name: 'pvA', uuid: a.dashed, peStart: peStart / 512, peCount: 12 },
      { name: 'pvB', uuid: b.dashed, peStart: peStart / 512, peCount: 12 }
    ]
    const lv: LvSpec = {
      name: 'striped',
      segments: [
        { start: 0, count: 8, stripes: [['pvA', 1], ['pvB', 3]], stripeSize: stripe / 512 },
        { start: 8, count: 2, stripes: [['pvB', 10]] }
      ]
    }
    const newer = vgText({ name: 'vg2', seqno: 4, extentSize: extent / 512, pvs, lvs: [lv] })
    const older = vgText({ name: 'vg2', seqno: 3, extentSize: extent / 512, pvs, lvs: [] })
    const size = peStart + 12 * extent
    const imgA = pvImage({ uuid: a.raw, size, peStart, text: older, seed: 5 })
    const imgB = pvImage({ uuid: b.raw, size, peStart, text: newer, seed: 6 })
    const vol = noise(10 * extent, 21)
    // dm-stripe: chunk c of the striped segment goes to stripe c % 2, chunk row c / 2.
    for (let c = 0; c < (8 * extent) / stripe; c++) {
      const [img, first] = c % 2 === 0 ? [imgA, 1] : [imgB, 3]
      vol.copy(img, peStart + first * extent + Math.floor(c / 2) * stripe, c * stripe, (c + 1) * stripe)
    }
    vol.copy(imgB, peStart + 10 * extent, 8 * extent)
    const pvA = (await openPhysicalVolume(new BufferDevice(imgA, 'a')))!
    const pvB = (await openPhysicalVolume(new BufferDevice(imgB, 'b')))!
    const [entry] = openLogicalVolumes([pvA, pvB])
    expect(entry!.lv.kind).toBe('striped+linear')
    expect((await readAll(entry!.dev!, 7777)).equals(vol)).toBe(true)
    // With PV B absent the LV is listed, with the reason it can't be read.
    const pvAWithNewer = { ...pvA, vg: pvB.vg }
    const [alone] = openLogicalVolumes([pvAWithNewer])
    expect(alone!.dev).toBeNull()
    expect(alone!.problem).toMatch(/needs physical volume "pvB", which is not among/)
  })
})

describe('damaged LVM metadata fails clearly', () => {
  const open = (img: Buffer) => openPhysicalVolume(new BufferDevice(img))

  it('bad label checksum', async () => {
    const { img } = buildPv()
    img[512 + 40]! ^= 1
    await expect(open(img)).rejects.toThrow(/label in sector 1 has a bad checksum/)
    const v = await identifyVolume(new BufferDevice(img))
    expect(v.kind).toBe('lvm')
    expect(v.notes[0]).toMatch(/can't be read: .*bad checksum/)
  })

  it('bad metadata area header checksum', async () => {
    const { img } = buildPv()
    img[4096 + 30]! ^= 1
    await expect(open(img)).rejects.toThrow(/metadata area header at byte 4096 has a bad checksum/)
  })

  it('bad metadata text checksum', async () => {
    const { img } = buildPv()
    img[4096 + 512 + 10]! ^= 1
    await expect(open(img)).rejects.toThrow(/metadata text at byte 4608 has a bad checksum/)
  })

  it('syntax error in otherwise intact metadata', async () => {
    const { img } = buildPv(undefined, (t) => t.replace('seqno = 3', 'seqno 3'))
    await expect(open(img)).rejects.toThrow(/LVM metadata line 3: expected "=" or "\{" after "seqno"/)
  })

  it('segment on an unknown PV, or past the end of its PV', async () => {
    const unknown = buildPv((s) => (s.lvs[0]!.segments[0]!.stripes = [['pv9', 0]])).img
    await expect(open(unknown)).rejects.toThrow(/unknown physical volume "pv9"/)
    const past = buildPv((s) => (s.lvs[0]!.segments[1]!.stripes = [['pv0', 30]])).img
    await expect(open(past)).rejects.toThrow(/runs past the 40 extents of "pv0"/)
  })

  it('gap between segments', async () => {
    const { img } = buildPv((s) => (s.lvs[0]!.segments[1]!.start = 17))
    await expect(open(img)).rejects.toThrow(/starts at extent 17, expected 16/)
  })

  it('a PV image cut short', async () => {
    const { img } = buildPv()
    const pv = (await openPhysicalVolume(new BufferDevice(img.subarray(0, 128 * KIB + 30 * 64 * KIB))))!
    const [data] = openLogicalVolumes([pv])
    expect(data!.dev).toBeNull()
    expect(data!.problem).toMatch(/needs \d+ bytes of physical volume "pv0", which has only/)
  })
})
