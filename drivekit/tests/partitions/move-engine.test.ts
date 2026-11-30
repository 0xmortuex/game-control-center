// Partition move engine: data copy, partition table rewrite and crash/resume, on in-memory images.
// No real disk is involved anywhere.

import { crc32 } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { checkGpt } from '../../src/engine/clone/gpt'
import { BufferDevice } from '../../src/engine/device'
import { chunkAt, isBitLockerBoot, MoveError, overlapsItself, prepareMove, resumeMove, startMove, type MoveSpec } from '../../src/engine/partitions-ops/move'
import { journalSize, readStart, summarizeJournal } from '../../src/engine/partitions-ops/move-journal'
import { A, B, cleanMove, DISK, expectMoved, gptImage, imageOf, mbrEntry, mbrImage, MIB, specOf, SS, TOTAL } from './move-fixtures'
import { SimDevice, World, type Survival } from './move-sim'

interface Case {
  name: string
  style: 'GPT' | 'MBR'
  part: number
  to: number
  chunk: number
}

const CASES: Case[] = [
  { name: 'GPT right, overlapping, chunks overlap themselves (saved in the journal)', style: 'GPT', part: 0, to: 2 * MIB, chunk: 1536 * 1024 },
  { name: 'GPT right, overlapping, chunks shorter than the distance', style: 'GPT', part: 0, to: 2 * MIB, chunk: 256 * 1024 },
  { name: 'GPT right, no overlap', style: 'GPT', part: 1, to: 12 * MIB, chunk: 512 * 1024 },
  { name: 'GPT left, overlapping, chunks overlap themselves', style: 'GPT', part: 1, to: 7 * MIB, chunk: 1536 * 1024 },
  { name: 'GPT left, overlapping, chunks shorter than the distance', style: 'GPT', part: 1, to: 7 * MIB, chunk: 256 * 1024 },
  { name: 'GPT left, no overlap', style: 'GPT', part: 1, to: 5 * MIB, chunk: 512 * 1024 },
  { name: 'MBR right, overlapping, chunks overlap themselves', style: 'MBR', part: 0, to: 2 * MIB, chunk: 1536 * 1024 },
  { name: 'MBR right, no overlap', style: 'MBR', part: 1, to: 12 * MIB, chunk: 512 * 1024 },
  { name: 'MBR left, overlapping, chunks overlap themselves', style: 'MBR', part: 1, to: 7 * MIB, chunk: 1536 * 1024 },
  { name: 'MBR left, overlapping, chunks shorter than the distance', style: 'MBR', part: 1, to: 7 * MIB, chunk: 256 * 1024 },
  { name: 'MBR left, no overlap', style: 'MBR', part: 1, to: 5 * MIB, chunk: 512 * 1024 }
]

describe('chunk order', () => {
  const spec = (from: number, to: number, length: number): MoveSpec => ({ style: 'MBR', diskSize: DISK, sectorSize: SS, diskGuid: null, signature: 1, partGuid: null, from, to, length })

  it('copies from the end backwards when moving right, from the start forwards when moving left', () => {
    const right = spec(MIB, 2 * MIB, 5 * 512)
    expect([0, 1, 2].map((i) => chunkAt(right, 1024, i))).toEqual([
      { off: 1536, len: 1024 },
      { off: 512, len: 1024 },
      { off: 0, len: 512 }
    ])
    const left = spec(2 * MIB, MIB, 5 * 512)
    expect([0, 1, 2].map((i) => chunkAt(left, 1024, i))).toEqual([
      { off: 0, len: 1024 },
      { off: 1024, len: 1024 },
      { off: 2048, len: 512 }
    ])
    expect(() => chunkAt(left, 1024, 3)).toThrow(RangeError)
  })

  it('saves a chunk only when its destination overlaps its own source', () => {
    expect(overlapsItself(spec(MIB, 2 * MIB, 8 * MIB), 2 * MIB)).toBe(true)
    expect(overlapsItself(spec(MIB, 2 * MIB, 8 * MIB), MIB)).toBe(false)
    expect(overlapsItself(spec(3 * MIB, 2 * MIB, 8 * MIB), MIB + 512)).toBe(true)
  })
})

describe('move', () => {
  for (const c of CASES) {
    it(c.name, async () => {
      const img = imageOf(c.style)
      const spec = specOf(c.style, img, c.part, c.to)
      const { disk } = await cleanMove(img, spec, c.chunk)
      await expectMoved(img, disk, spec)
    })
  }

  it('records saved chunk bytes only for chunks that overlap themselves', async () => {
    const img = gptImage()
    const spec = specOf('GPT', img, 0, 2 * MIB)
    const w = new World()
    const journal = new SimDevice(w, Buffer.alloc(journalSize(1536 * 1024)))
    const writes: number[] = []
    const orig = journal.write.bind(journal)
    journal.write = async (o, d) => {
      writes.push(d.length)
      return orig(o, d)
    }
    await startMove(new SimDevice(w, img), journal, spec, { chunkSize: 1536 * 1024 })
    // Two start copies, then chunk records: 1.5 MiB (saved), 1.5 MiB (saved), 64 KiB (distance 1 MiB: not saved), table, done.
    const slots = writes.slice(2)
    expect(slots.map((n) => n - 4096)).toEqual([1536 * 1024, 1536 * 1024, 0, 0, 0])
  })
})

/** Starts a move that crashes at op `crashAt`, then reboots and resumes until it finishes. */
async function crashAndResume(img: Buffer, spec: MoveSpec, chunk: number, crashAt: number, torn: boolean, survival: Survival, again?: { at: number; torn: boolean; survival: Survival }): Promise<Buffer> {
  const w = new World(crashAt, torn)
  const disk = new SimDevice(w, img)
  const journal = new SimDevice(w, Buffer.alloc(journalSize(chunk)))
  const err = await startMove(disk, journal, spec, { chunkSize: chunk }).then(
    () => null,
    (e: unknown) => e
  )
  if (!err) return Buffer.from(disk.bytes)
  expect(err).toBeInstanceOf(MoveError)
  expect((err as MoveError).message).toMatch(/simulated crash/)
  return resumeUntilDone(img, disk.reboot(survival), journal.reboot(survival), spec, chunk, again)
}

async function resumeUntilDone(original: Buffer, diskImg: Buffer, journalImg: Buffer, spec: MoveSpec, chunk: number, crash?: { at: number; torn: boolean; survival: Survival }): Promise<Buffer> {
  const w = new World(crash?.at ?? Infinity, crash?.torn ?? false)
  const disk = new SimDevice(w, diskImg)
  const journal = new SimDevice(w, journalImg)
  const sum = await summarizeJournal(journal)
  if (sum.kind === 'not-started') {
    // Stopped while writing the first start record: the disk must be exactly as before.
    expect(diskImg.equals(original)).toBe(true)
    expect(await resumeMove(disk, journal, null)).toEqual({ moved: false, resumed: true })
    // The user can then plan the same move again.
    return (await cleanMove(original, spec, chunk)).disk
  }
  expect(sum.spec).toEqual(spec)
  const err = await resumeMove(disk, journal, spec).then(
    () => null,
    (e: unknown) => e
  )
  if (err) {
    if (!w.crashed) throw err
    return resumeUntilDone(original, disk.reboot(crash!.survival), journal.reboot(crash!.survival), spec, chunk)
  }
  return Buffer.from(disk.bytes)
}

const SURVIVALS: Survival[] = ['drop', 'keep', 'alternate']

describe('crash and resume', () => {
  // Every write and flush of the move is a crash point; each is tried with the unflushed writes
  // lost, kept or half kept, and with the interrupted write itself torn or not.
  const crashCases = [CASES[0]!, CASES[4]!, CASES[2]!, CASES[8]!, CASES[7]!, CASES[9]!]
  for (const c of crashCases) {
    it(`gives a bit-identical disk after a crash at any point: ${c.name}`, async () => {
      const img = imageOf(c.style)
      const spec = specOf(c.style, img, c.part, c.to)
      const ref = await cleanMove(img, spec, c.chunk)
      await expectMoved(img, ref.disk, spec)
      let runs = 0
      for (let at = 1; at <= ref.ops; at++) {
        for (const torn of [false, true]) {
          for (const survival of SURVIVALS) {
            const out = await crashAndResume(img, spec, c.chunk, at, torn, survival)
            if (!out.equals(ref.disk)) throw new Error(`differs after a crash at op ${at} (torn ${torn}, ${survival})`)
            runs++
          }
        }
      }
      expect(runs).toBe(ref.ops * 6)
    }, 120000)
  }

  it('survives a second crash during the resume', async () => {
    const c = CASES[3]!
    const img = imageOf(c.style)
    const spec = specOf(c.style, img, c.part, c.to)
    const ref = await cleanMove(img, spec, c.chunk)
    for (let at = 3; at <= ref.ops; at += 4) {
      // Count the resume's own operations once, then crash it at each of them.
      const w = new World(at)
      const disk = new SimDevice(w, img)
      const journal = new SimDevice(w, Buffer.alloc(journalSize(c.chunk)))
      await startMove(disk, journal, spec, { chunkSize: c.chunk }).catch(() => undefined)
      const dImg = disk.reboot('drop')
      const jImg = journal.reboot('drop')
      const probe = new World()
      if ((await summarizeJournal(new SimDevice(probe, jImg))).kind === 'not-started') continue
      await resumeMove(new SimDevice(probe, dImg), new SimDevice(probe, jImg), spec)
      for (let again = 1; again <= probe.ops; again++) {
        for (const torn of [false, true]) {
          const out = await resumeUntilDone(img, dImg, jImg, spec, c.chunk, { at: again, torn, survival: torn ? 'keep' : 'drop' })
          if (!out.equals(ref.disk)) throw new Error(`differs after crashes at op ${at} and resume op ${again}`)
        }
      }
    }
  }, 120000)

  it('summarizes progress for the Partition Manager', async () => {
    const c = CASES[4]!
    const img = imageOf(c.style)
    const spec = specOf(c.style, img, c.part, c.to)
    // 4 start ops, then 4 per chunk: crash in the middle of chunk 3 (0-based).
    const w = new World(4 + 3 * 4 + 3)
    const disk = new SimDevice(w, img)
    const journal = new SimDevice(w, Buffer.alloc(journalSize(c.chunk)))
    await expect(startMove(disk, journal, spec, { chunkSize: c.chunk })).rejects.toThrow(MoveError)
    const sum = await summarizeJournal(new SimDevice(new World(), journal.reboot('drop')))
    expect(sum).toMatchObject({ kind: 'ok', spec, stage: 'copy', chunksDone: 3, chunks: 8 })
  })
})

describe('refusals (nothing is written)', () => {
  async function refuses(img: Buffer, spec: MoveSpec, pattern: RegExp, chunk = 512 * 1024): Promise<void> {
    const w = new World()
    const disk = new SimDevice(w, img)
    const journal = new SimDevice(w, Buffer.alloc(journalSize(chunk)))
    const err = await startMove(disk, journal, spec, { chunkSize: chunk }).then(
      () => null,
      (e: unknown) => e
    )
    expect(err).toBeInstanceOf(MoveError)
    expect((err as MoveError).message).toMatch(pattern)
    expect((err as MoveError).touched).toBe(false)
    expect(w.ops).toBe(0)
    expect(disk.bytes.equals(img)).toBe(true)
  }

  it('refuses BitLocker volumes (BitLocker and BitLocker To Go headers)', async () => {
    const img = gptImage()
    img.write('-FVE-FS-', B.first * SS + 3, 'latin1')
    await refuses(img, specOf('GPT', img, 1, 5 * MIB), /BitLocker/)
    const togo = mbrImage()
    togo.write('MSWIN4.1', A.first * SS + 3, 'latin1')
    Buffer.from('3bd66749292ed84a8399f6a339e3d001', 'hex').copy(togo, A.first * SS + 424)
    await refuses(togo, specOf('MBR', togo, 0, 2 * MIB), /BitLocker/)
    expect(isBitLockerBoot(Buffer.alloc(512))).toBe(false)
  })

  it('refuses dynamic disks and Storage Spaces', async () => {
    // LDM metadata, LDM data, Storage Spaces: as stored on disk. Entry 2 gets the type; entry 1 moves.
    for (const type of ['aac808588f7ee04285d2e1e90434cfb3', 'a0609baf3114624fbc683311714a69ad', '8faf5ce780f6ee4cafa3b001e56efc2d']) {
      const typed = gptWithType(1, Buffer.from(type, 'hex'))
      expect((await checkGpt(new BufferDevice(typed))).problems).toEqual([])
      await refuses(typed, specOf('GPT', typed, 0, 2 * MIB), /dynamic disk|Storage Spaces/)
    }
    const mbr = mbrImage()
    mbr[446 + 16 + 4] = 0x42
    await refuses(mbr, specOf('MBR', mbr, 0, 2 * MIB), /dynamic disk/)
  })

  it('refuses MBR disks with an extended partition, or a protective MBR', async () => {
    const ext = mbrImage()
    mbrEntry(ext, 2, 0x0f, 24576, 2048)
    await refuses(ext, specOf('MBR', ext, 0, 2 * MIB), /extended partition/)
    const prot = mbrImage()
    prot[446 + 16 * 2 + 4] = 0xee
    prot.writeUInt32LE(30000, 446 + 16 * 2 + 8)
    prot.writeUInt32LE(10, 446 + 16 * 2 + 12)
    await refuses(prot, specOf('MBR', prot, 0, 2 * MIB), /protective MBR/)
  })

  it('validates alignment, overlap and the disk bounds', async () => {
    const img = gptImage()
    await refuses(img, specOf('GPT', img, 1, 5 * MIB + 4096), /1 MB boundary/)
    await refuses(img, specOf('GPT', img, 0, 7 * MIB), /overlaps partition entry 2/)
    await refuses(img, specOf('GPT', img, 1, 15 * MIB), /does not fit on the disk/)
    await refuses(img, specOf('GPT', img, 1, 14 * MIB), /outside the usable area/)
    await refuses(img, specOf('GPT', img, 1, 8 * MIB), /already starts there/)
    await refuses(img, { ...specOf('GPT', img, 1, 5 * MIB), length: 4096 * SS + 512 }, /not where it was planned/)
    const mbr = mbrImage()
    await refuses(mbr, specOf('MBR', mbr, 1, 2 * MIB), /overlaps MBR partition 1/)
    await refuses(mbr, { ...specOf('MBR', mbr, 1, 5 * MIB), sectorSize: 4096 }, /not a multiple|512-byte sectors/)
  })

  it('checks the disk and partition identity in the raw table', async () => {
    const img = gptImage()
    await refuses(img, { ...specOf('GPT', img, 1, 5 * MIB), partGuid: '{00000000-0000-4000-8000-000000000001}' }, /different GUID/)
    await refuses(img, { ...specOf('GPT', img, 1, 5 * MIB), diskGuid: '{00000000-0000-4000-8000-000000000002}' }, /disk GUID/)
    await refuses(img, { ...specOf('GPT', img, 1, 5 * MIB), diskSize: DISK + MIB }, /plan expected/)
    const mbr = mbrImage()
    await refuses(mbr, { ...specOf('MBR', mbr, 1, 5 * MIB), signature: 1 }, /signature/)
  })

  it('refuses a damaged GPT', async () => {
    const img = gptImage()
    // One bit of the backup header's first-usable-LBA field: its CRC no longer matches.
    img[(TOTAL - 1) * SS + 40] ^= 0x01
    await refuses(img, specOf('GPT', img, 1, 5 * MIB), /not healthy.*Backup header CRC/)
  })
})

describe('resume refusals', () => {
  async function crashed(c: Case, at: number): Promise<{ img: Buffer; spec: MoveSpec; disk: Buffer; journal: Buffer }> {
    const img = imageOf(c.style)
    const spec = specOf(c.style, img, c.part, c.to)
    const w = new World(at)
    const disk = new SimDevice(w, img)
    const journal = new SimDevice(w, Buffer.alloc(journalSize(c.chunk)))
    await expect(startMove(disk, journal, spec, { chunkSize: c.chunk })).rejects.toThrow(MoveError)
    return { img, spec, disk: disk.reboot('drop'), journal: journal.reboot('drop') }
  }

  it('refuses when the partition table changed since the move started', async () => {
    for (const c of [CASES[4]!, CASES[9]!]) {
      const r = await crashed(c, 12)
      // Someone else rewrote the table (here: one byte of the primary GPT header / the MBR signature).
      r.disk[c.style === 'GPT' ? SS + 60 : 441] ^= 0xff
      const w = new World()
      const err = await resumeMove(new SimDevice(w, r.disk), new SimDevice(w, r.journal), r.spec).then(
        () => null,
        (e: unknown) => e
      )
      expect(err).toBeInstanceOf(MoveError)
      expect((err as MoveError).message).toMatch(/partition table on the disk changed/)
      expect((err as MoveError).touched).toBe(true)
    }
  })

  it('refuses a journal for a different move than the one confirmed', async () => {
    const r = await crashed(CASES[4]!, 12)
    const w = new World()
    await expect(resumeMove(new SimDevice(w, r.disk), new SimDevice(w, r.journal), { ...r.spec, to: 6 * MIB })).rejects.toThrow(/does not describe the move/)
    await expect(resumeMove(new SimDevice(w, r.disk), new SimDevice(w, r.journal), null)).rejects.toThrow(/does not describe the move/)
  })

  it('treats a journal whose first start record never completed as not started', async () => {
    const r = await crashed(CASES[4]!, 1)
    expect((await readStart(new BufferDevice(r.journal))).kind).toBe('not-started')
    expect(r.disk.equals(r.img)).toBe(true)
    const w = new World()
    await expect(resumeMove(new SimDevice(w, r.disk), new SimDevice(w, r.journal), r.spec)).rejects.toThrow(/no complete start record/)
  })

  it('uses the second start record copy when the first is damaged', async () => {
    const r = await crashed(CASES[4]!, 14)
    r.journal[20] ^= 0xff
    const s = await readStart(new BufferDevice(r.journal))
    expect(s.kind).toBe('ok')
    const w = new World()
    const disk = new SimDevice(w, r.disk)
    await resumeMove(disk, new SimDevice(w, r.journal), r.spec)
    const ref = await cleanMove(r.img, r.spec, CASES[4]!.chunk)
    expect(disk.bytes.equals(ref.disk)).toBe(true)
  })

  it('prepareMove does not write', async () => {
    const img = gptImage()
    const w = new World()
    const disk = new SimDevice(w, img)
    const table = await prepareMove(disk, specOf('GPT', img, 1, 5 * MIB))
    expect(table.flat().map((r) => r.role)).toEqual(['gpt-backup-entries', 'gpt-backup-header', 'gpt-primary-entries', 'gpt-primary-header'])
    expect(w.ops).toBe(0)
  })
})

/** The standard GPT image with one entry's type GUID replaced in both arrays, and both headers' CRCs fixed. */
function gptWithType(index: number, type: Buffer): Buffer {
  const img = gptImage()
  for (const lba of [2, TOTAL - 33]) type.copy(img, lba * SS + index * 128)
  const entries = img.subarray(2 * SS, 2 * SS + 128 * 128)
  for (const lba of [1, TOTAL - 1]) {
    const h = img.subarray(lba * SS, lba * SS + 92)
    h.writeUInt32LE(crc32(entries), 88)
    h.writeUInt32LE(0, 16)
    h.writeUInt32LE(crc32(h), 16)
  }
  return img
}
