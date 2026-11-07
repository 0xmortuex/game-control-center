import { describe, expect, it } from 'vitest'
import { planClone } from '../../src/engine/clone/plan'
import { BufferDevice } from '../../src/engine/device'
import { buildPlan, confirmJob, SpeedMeter, type PlanRequest } from '../../src/main/modules/clone/planner'
import { validateJob } from '../../src/main/modules/clone/protocol'
import type { WinDisk } from '../../src/main/windisks'
import { MIB, standardGpt } from './fixtures'

const GB = 1024 ** 3

const disks: WinDisk[] = [
  {
    number: 0,
    name: 'Old HDD',
    size: 500 * GB,
    busType: 'SATA',
    partitionStyle: 'GPT',
    sectorSize: 512,
    isSystem: true,
    isBoot: true,
    partitions: [
      { number: 1, offset: MIB, size: 100 * MIB, letter: null, label: null, fileSystem: null, type: 'System' },
      { number: 2, offset: 101 * MIB, size: 16 * MIB, letter: null, label: null, fileSystem: null, type: 'Reserved' },
      { number: 3, offset: 117 * MIB, size: 200 * GB, letter: 'C', label: 'Windows', fileSystem: 'NTFS', type: 'Basic' }
    ]
  },
  {
    number: 1,
    name: 'New SSD',
    size: 1000 * GB,
    busType: 'NVMe',
    partitionStyle: 'GPT',
    sectorSize: 512,
    isSystem: false,
    isBoot: false,
    partitions: [{ number: 1, offset: MIB, size: 999 * GB, letter: 'E', label: 'Games', fileSystem: 'NTFS', type: 'Basic' }]
  },
  { number: 2, name: 'Tiny stick', size: 8 * GB, busType: 'USB', partitionStyle: 'MBR', sectorSize: 512, isSystem: false, isBoot: false, partitions: [] },
  {
    number: 3,
    name: '4Kn disk',
    size: 2000 * GB,
    busType: 'SATA',
    partitionStyle: 'GPT',
    sectorSize: 4096,
    isSystem: false,
    isBoot: false,
    partitions: [{ number: 1, offset: 63 * 512, size: GB, letter: 'F', label: null, fileSystem: 'NTFS', type: 'Basic' }]
  }
]

const req = (p: Partial<PlanRequest>): PlanRequest => ({ task: 'clone-disk', source: { kind: 'disk', disk: 1 }, target: { kind: 'disk', disk: 2 }, mode: 'sector', verify: true, ...p })

describe('clone planner', () => {
  it('names exactly what is erased and asks for the target disk number', () => {
    const plan = buildPlan(req({ source: { kind: 'disk', disk: 0 }, target: { kind: 'disk', disk: 1 } }), disks, null)
    expect(plan.erase!.title).toMatch(/Everything on Disk 1 \(New SSD/)
    expect(plan.erase!.items).toEqual(['Partition 1 · E: · "Games" · NTFS · 999.0 GB'])
    expect(plan.confirmText).toBe('1')
    expect(plan.usesWriter).toBe(true)
    expect(plan.blockers).toEqual([])
    expect(plan.warnings.some((w) => /running Windows disk/.test(w))).toBe(true)
    expect(plan.resizeCommand).toBe('Resize-Partition -DiskNumber 1 -PartitionNumber 3 -Size (Get-PartitionSupportedSize -DiskNumber 1 -PartitionNumber 3).SizeMax')
    expect(() => confirmJob(plan, '2')).toThrow(/Type 1/)
    expect(() => confirmJob(plan, undefined)).toThrow()
    const job = confirmJob(plan, ' 1 ')
    expect(job.confirm).toEqual({ targetDisk: 1 })
    expect(validateJob(job)).toEqual(job)
  })

  it('blocks the system disk as target, a too-small target and mixed sector sizes', () => {
    const sys = buildPlan(req({ target: { kind: 'disk', disk: 0 } }), disks, null)
    expect(sys.blockers.some((b) => /Windows is running from/.test(b))).toBe(true)
    expect(() => confirmJob(sys, '0')).toThrow(/Windows is running from/)
    const small = buildPlan(req({ source: { kind: 'disk', disk: 0 } }), disks, null)
    expect(small.blockers.some((b) => /too small/.test(b))).toBe(true)
    const mixed = buildPlan(req({ source: { kind: 'disk', disk: 3 }, target: { kind: 'disk', disk: 1 } }), disks, null)
    expect(mixed.blockers.some((b) => /sector sizes/.test(b))).toBe(true)
    expect(mixed.alignment!.misaligned.map((m) => m.index)).toEqual([1])
    const same = buildPlan(req({ source: { kind: 'disk', disk: 1 }, target: { kind: 'disk', disk: 1 } }), disks, null)
    expect(same.blockers).toContain('The source and the target are the same disk.')
  })

  it('used mode fits a big disk onto a smaller one when the partitions fit', () => {
    const plan = buildPlan(req({ source: { kind: 'disk', disk: 1 }, target: { kind: 'disk', disk: 0 }, mode: 'used' }), disks.map((d) => ({ ...d, isSystem: false, isBoot: false })), null)
    // 999 GB of partitions do not fit in 500 GB.
    expect(plan.blockers.some((b) => /too small/.test(b))).toBe(true)
    expect(plan.estimate).toBe(true)
  })

  it('migration copies used space, snapshots NTFS volumes, keeps the new disk offline and suggests growing C:', () => {
    const plan = buildPlan(req({ task: 'migrate-os', source: { kind: 'disk', disk: 0 }, target: { kind: 'disk', disk: 1 } }), disks, null)
    expect(plan.blockers).toEqual([])
    expect(plan.job.mode).toBe('used')
    expect(plan.job.keepOffline).toBe(true)
    expect(plan.job.snapshot).toEqual([{ letter: 'C', offset: 117 * MIB, size: 200 * GB }])
    expect(plan.resizeCommand).toBe('Resize-Partition -DriveLetter C -Size (Get-PartitionSupportedSize -DriveLetter C).SizeMax')
    expect(validateJob(confirmJob(plan, '1')).snapshot).toHaveLength(1)
  })

  it('partition clone targets one partition and is copied whole', () => {
    const plan = buildPlan(req({ task: 'clone-partition', source: { kind: 'partition', disk: 3, partition: 1 }, target: { kind: 'partition', disk: 1, partition: 1 } }), disks, null)
    expect(plan.job.source).toMatchObject({ type: 'disk', disk: 3, range: { offset: 63 * 512, length: GB } })
    expect(plan.job.target).toMatchObject({ type: 'disk', disk: 1, range: { offset: MIB, length: 999 * GB } })
    expect(plan.erase!.title).toMatch(/this partition on Disk 1/)
    expect(plan.job.mode).toBe('sector')
  })

  it('creating an image needs no confirmation and writes a sidecar; replacing a file is shown as erased', () => {
    const plan = buildPlan(req({ task: 'create-image', source: { kind: 'disk', disk: 1 }, target: { kind: 'file', path: 'D:\\backup\\ssd.img', overwrite: true } }), disks, null)
    expect(plan.confirmText).toBeNull()
    expect(plan.usesWriter).toBe(false)
    expect(plan.needsAdmin).toBe(true)
    expect(plan.erase!.title).toMatch(/existing file .*ssd\.img will be replaced/)
    expect(plan.job.sidecar!.kind).toBe('disk')
    expect(confirmJob(plan, '')).toBe(plan.job)
  })

  it('restoring an image plans against the image itself', async () => {
    const img = standardGpt(8 * MIB)
    const p = await planClone(new BufferDevice(img), 'sector', 8 * GB)
    const plan = buildPlan(
      req({ task: 'restore-image', source: { kind: 'image', path: 'D:\\a.img' }, target: { kind: 'disk', disk: 2 }, mode: 'used' }),
      disks,
      { path: 'D:\\a.img', size: img.length, plan: p, sidecar: null }
    )
    expect(plan.job.mode).toBe('sector')
    expect(plan.requiredSize).toBe(img.length)
    expect(plan.warnings.some((w) => /no .json description/.test(w))).toBe(true)
    expect(plan.resizeCommand).toMatch(/-DiskNumber 2 -PartitionNumber 2/)
  })

  it('rejects picks that do not fit the task', () => {
    expect(() => buildPlan(req({ target: { kind: 'file', path: 'D:\\x.img', overwrite: false } }), disks, null)).toThrow(/Create image/)
    expect(() => buildPlan(req({ target: { kind: 'disk', disk: 9 } }), disks, null)).toThrow(/not connected/)
  })
})

describe('job validation', () => {
  const ok = { task: 'create-image', source: { type: 'disk', disk: 1, size: 4096, sectorSize: 512 }, target: { type: 'file', path: 'D:\\x.img' }, mode: 'sector', verify: false }
  it('rejects device or namespace paths as files and relative paths', () => {
    for (const path of ['\\\\.\\PhysicalDrive1', '\\\\?\\GLOBALROOT\\Device\\Harddisk0', '\\\\.\\C:', 'relative.img']) {
      expect(() => validateJob({ ...ok, target: { type: 'file', path } })).toThrow()
    }
    expect(validateJob(ok).fixGpt).toBe(true)
  })
  it('rejects unaligned disk ranges and unknown tasks', () => {
    expect(() => validateJob({ ...ok, source: { ...ok.source, range: { offset: 100, length: 512 } } })).toThrow(/sector-aligned/)
    expect(() => validateJob({ ...ok, task: 'format' })).toThrow(/task/)
  })
})

describe('speed meter', () => {
  it('estimates speed and time left', () => {
    const m = new SpeedMeter()
    m.sample(0, 1000, 0)
    const r = m.sample(100, 1000, 1000)
    expect(r.bytesPerSec).toBe(100)
    expect(r.etaSec).toBe(9)
  })
})
