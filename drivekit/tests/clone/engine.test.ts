import { createHash } from 'node:crypto'
import { closeSync, openSync, writeSync } from 'node:fs'
import { open, readFile, rm, writeFile } from 'node:fs/promises'
import { crc32 } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { alignmentReport } from '../../src/engine/clone/align'
import { cloneDevice, verifyClone } from '../../src/engine/clone/clone'
import { checkGpt, findPrimaryGpt, readGptHeader, relocateBackupGpt } from '../../src/engine/clone/gpt'
import { createImage, readSidecar, restoreImage, sidecarPath } from '../../src/engine/clone/image'
import { OverlayDevice } from '../../src/engine/clone/overlay'
import { planClone } from '../../src/engine/clone/plan'
import { resizePartitionCommand } from '../../src/engine/clone/resize'
import { HandleWritable, openWritable, WritableSlice } from '../../src/engine/clone/writable'
import { BufferDevice, openDevice } from '../../src/engine/device'
import { readLayout } from '../../src/engine/partitions'
import { makeGpt, makeMbrWithLogical, MIB, noise, SS, standardGpt, tempDir } from './fixtures'

let tmp: Awaited<ReturnType<typeof tempDir>>
beforeEach(async () => {
  tmp = await tempDir()
})
afterEach(async () => {
  await tmp.cleanup()
})

async function cloneFiles(src: Buffer, targetInit: Buffer, opts: Parameters<typeof cloneDevice>[2]) {
  const sp = tmp.file('src.img')
  const tp = tmp.file('dst.img')
  await writeFile(sp, src)
  await writeFile(tp, targetInit)
  const s = await openDevice(sp)
  const t = await openWritable(tp)
  try {
    const res = await cloneDevice(s, t, opts)
    return { res, out: await readFile(tp), tp }
  } finally {
    await s.close()
    await t.close()
  }
}

describe('cloneDevice', () => {
  it('sector mode makes a byte-identical copy and verifies it', async () => {
    const src = standardGpt()
    const { res, out } = await cloneFiles(src, Buffer.alloc(src.length), { mode: 'sector', verify: true, chunkSize: 1024 * 1024 })
    expect(out.equals(src)).toBe(true)
    expect(res.bytesCopied).toBe(src.length)
    expect(res.bytesSkipped).toBe(0)
    expect(res.verify!.mismatches).toEqual([])
    expect(res.verify!.bytes).toBe(src.length)
    expect(res.gpt).toBeNull()
  })

  it('used mode copies tables and partitions but skips the gaps', async () => {
    const src = standardGpt()
    const fill = Buffer.alloc(src.length, 0xaa)
    const { res, out } = await cloneFiles(src, fill, { mode: 'used', verify: true })
    // Primary GPT area (LBA 0..33), both partitions and the backup GPT are identical.
    expect(out.subarray(0, 34 * SS).equals(src.subarray(0, 34 * SS))).toBe(true)
    expect(out.subarray(2048 * SS, 6144 * SS).equals(src.subarray(2048 * SS, 6144 * SS))).toBe(true)
    expect(out.subarray(8192 * SS, 12288 * SS).equals(src.subarray(8192 * SS, 12288 * SS))).toBe(true)
    const total = src.length / SS
    expect(out.subarray((total - 33) * SS).equals(src.subarray((total - 33) * SS))).toBe(true)
    // Gaps were not written: they still hold the target's old bytes.
    expect(out.subarray(34 * SS, 2048 * SS).every((b) => b === 0xaa)).toBe(true)
    expect(out.subarray(6144 * SS, 8192 * SS).every((b) => b === 0xaa)).toBe(true)
    expect(out.subarray(12288 * SS, (total - 33) * SS).every((b) => b === 0xaa)).toBe(true)
    const copied = 34 * SS + 4096 * SS * 2 + 33 * SS
    expect(res.bytesCopied).toBe(copied)
    expect(res.bytesSkipped).toBe(src.length - copied)
    expect(res.verify!.mismatches).toEqual([])
    const layout = await readLayout(new BufferDevice(out))
    expect(layout.partitions.map((p) => [p.offset, p.size, p.name])).toEqual([
      [2048 * SS, 4096 * SS, 'one'],
      [8192 * SS, 4096 * SS, 'two']
    ])
    expect((await checkGpt(new BufferDevice(out))).problems).toEqual([])
  })

  it('used mode copies MBR, boot gap, extended boot records and logical partitions', async () => {
    const { img, ebrLba, logical } = makeMbrWithLogical()
    const { res, out } = await cloneFiles(img, Buffer.alloc(img.length, 0x55), { mode: 'used' })
    expect(out.subarray(0, MIB).equals(img.subarray(0, MIB))).toBe(true)
    expect(out.subarray(ebrLba * SS, ebrLba * SS + SS).equals(img.subarray(ebrLba * SS, ebrLba * SS + SS))).toBe(true)
    expect(out.subarray(logical.offset, logical.offset + logical.size).equals(img.subarray(logical.offset, logical.offset + logical.size))).toBe(true)
    // Between the EBR and the logical partition is a gap that stays untouched.
    expect(out.subarray(ebrLba * SS + SS, logical.offset).every((b) => b === 0x55)).toBe(true)
    expect(res.bytesSkipped).toBeGreaterThan(0)
    const a = await readLayout(new BufferDevice(img))
    const b = await readLayout(new BufferDevice(out))
    expect(b.partitions.map((p) => [p.offset, p.size])).toEqual(a.partitions.map((p) => [p.offset, p.size]))
    expect(b.partitions).toHaveLength(2)
  })

  it('verify detects a byte flipped on the target after the copy', async () => {
    const src = standardGpt()
    const sp = tmp.file('src.img')
    const tp = tmp.file('dst.img')
    await writeFile(sp, src)
    await writeFile(tp, Buffer.alloc(src.length))
    const s = await openDevice(sp)
    const t = await openWritable(tp)
    const flipAt = 5 * MIB + 123
    let flipped = false
    const res = await cloneDevice(s, t, {
      mode: 'sector',
      verify: true,
      chunkSize: MIB,
      onProgress: (p) => {
        if (p.phase === 'verify' && !flipped) {
          flipped = true
          // Simulates a bad write: corrupt the target between copy and verify (separate handle).
          const fd = openSync(tp, 'r+')
          writeSync(fd, Buffer.from([src[flipAt]! ^ 0xff]), 0, 1, flipAt)
          closeSync(fd)
        }
      }
    })
    expect(res.verify!.mismatches).toEqual([{ offset: 5 * MIB, length: MIB }])
    // verifyClone on its own finds the same chunk.
    const again = await verifyClone(t, res.chunks)
    expect(again.mismatches).toEqual([{ offset: 5 * MIB, length: MIB }])
    await s.close()
    await t.close()
  })

  it('abort stops cleanly part-way and leaves no open handles', async () => {
    const src = standardGpt()
    const ctrl = new AbortController()
    const { res, out, tp } = await cloneFiles(src, Buffer.alloc(src.length), {
      mode: 'sector',
      chunkSize: MIB,
      signal: ctrl.signal,
      onProgress: (p) => {
        if (p.phase === 'copy' && p.done >= 2 * MIB) ctrl.abort()
      }
    })
    expect(res.cancelled).toBe(true)
    expect(res.bytesCopied).toBe(2 * MIB)
    expect(out.subarray(0, 2 * MIB).equals(src.subarray(0, 2 * MIB))).toBe(true)
    expect(out.subarray(2 * MIB).every((b) => b === 0)).toBe(true)
    // Handles are closed: the file can be removed (Windows refuses while a handle is open).
    await rm(tp)
  })

  it('refuses a target that is too small before writing anything', async () => {
    const src = standardGpt()
    const small = Buffer.alloc(4 * MIB, 0x11)
    await expect(cloneFiles(src, small, { mode: 'sector' })).rejects.toThrow(/too small/)
    expect((await readFile(tmp.file('dst.img'))).every((b) => b === 0x11)).toBe(true)
    // Used mode needs at least the end of the last partition plus the backup GPT.
    await expect(cloneFiles(src, Buffer.alloc(6 * MIB), { mode: 'used' })).rejects.toThrow(/too small/)
  })

  it('used mode clones onto a smaller disk when the partitions fit and rebuilds the backup GPT', async () => {
    const src = standardGpt(16 * MIB)
    const { res, out } = await cloneFiles(src, Buffer.alloc(8 * MIB), { mode: 'used', verify: true })
    expect(res.gpt).not.toBeNull()
    expect(res.verify!.mismatches).toEqual([])
    const check = await checkGpt(new BufferDevice(out))
    expect(check.problems).toEqual([])
    expect(check.backup.header!.myLba).toBe(8 * MIB / SS - 1)
    const layout = await readLayout(new BufferDevice(out))
    expect(layout.partitions.map((p) => p.name)).toEqual(['one', 'two'])
  })
})

describe('GPT relocation', () => {
  it('moves the backup GPT to the end of a bigger image with valid CRCs', async () => {
    const src = standardGpt(8 * MIB)
    const big = 16 * MIB
    const { res, out } = await cloneFiles(src, Buffer.alloc(big), { mode: 'sector', verify: true })
    const lastLba = big / SS - 1
    expect(res.gpt!.relocation.newBackupLba).toBe(lastLba)
    expect(res.gpt!.relocation.staleBackupWiped).toBe(true)
    expect(res.gpt!.relocation.protectiveMbrUpdated).toBe(true)
    const dev = new BufferDevice(out)

    // Check the CRCs by hand, independent of the engine's checker.
    const p = out.subarray(SS, SS + 92)
    const b = out.subarray(lastLba * SS, lastLba * SS + 92)
    for (const h of [p, b]) {
      const z = Buffer.from(h)
      z.writeUInt32LE(0, 16)
      expect(crc32(z)).toBe(h.readUInt32LE(16))
    }
    expect(Number(p.readBigUInt64LE(24))).toBe(1)
    expect(Number(p.readBigUInt64LE(32))).toBe(lastLba)
    expect(Number(b.readBigUInt64LE(24))).toBe(lastLba)
    expect(Number(b.readBigUInt64LE(32))).toBe(1)
    expect(Number(p.readBigUInt64LE(48))).toBe(lastLba - 33)
    const bEntriesLba = Number(b.readBigUInt64LE(72))
    expect(bEntriesLba).toBe(lastLba - 32)
    const pEntries = out.subarray(2 * SS, 2 * SS + 128 * 128)
    const bEntries = out.subarray(bEntriesLba * SS, bEntriesLba * SS + 128 * 128)
    expect(crc32(pEntries)).toBe(p.readUInt32LE(88))
    expect(crc32(bEntries)).toBe(b.readUInt32LE(88))
    // Partition entries preserved exactly.
    expect(pEntries.equals(src.subarray(2 * SS, 2 * SS + 128 * 128))).toBe(true)
    expect(bEntries.equals(pEntries)).toBe(true)
    // Old backup header in the middle is gone; protective MBR covers the whole disk.
    expect(out.toString('latin1', (8 * MIB / SS - 1) * SS, (8 * MIB / SS - 1) * SS + 8)).not.toBe('EFI PART')
    expect(out.readUInt32LE(446 + 12)).toBe(lastLba)

    const check = await checkGpt(dev)
    expect(check.problems).toEqual([])
    const layout = await readLayout(dev)
    expect(layout.scheme).toBe('gpt')
    expect(layout.partitions.map((x) => [x.offset, x.size, x.name])).toEqual([
      [2048 * SS, 4096 * SS, 'one'],
      [8192 * SS, 4096 * SS, 'two']
    ])
    // Partition data itself is untouched.
    expect(out.subarray(2048 * SS, 12288 * SS).equals(src.subarray(2048 * SS, 12288 * SS))).toBe(true)
  })

  it('refuses to relocate when the primary header CRC is wrong or partitions do not fit', async () => {
    const img = standardGpt(8 * MIB)
    img[SS + 60] ^= 1 // corrupt the disk GUID: header CRC no longer matches
    const p = tmp.file('bad.img')
    await writeFile(p, img)
    const w = await openWritable(p)
    await expect(relocateBackupGpt(w)).rejects.toThrow(/CRC/)
    await w.close()

    const big = makeGpt(8 * MIB, [{ first: 2048, last: 16000, name: 'big' }])
    const p2 = tmp.file('fit.img')
    await writeFile(p2, big.subarray(0, 6 * MIB))
    const w2 = await openWritable(p2)
    await expect(relocateBackupGpt(w2)).rejects.toThrow(/past the last usable/)
    await w2.close()
  })

  it('reports problems on a stranded backup header', async () => {
    const img = Buffer.concat([standardGpt(8 * MIB), Buffer.alloc(8 * MIB)])
    const check = await checkGpt(new BufferDevice(img))
    expect(check.problems.some((x) => /backup LBA/.test(x))).toBe(true)
    expect(await readGptHeader(new BufferDevice(img), 16 * MIB / SS - 1, SS)).toBeNull()
    expect((await findPrimaryGpt(new BufferDevice(img)))!.alternateLba).toBe(8 * MIB / SS - 1)
  })
})

describe('plan', () => {
  it('lists exactly what a used-space copy covers', async () => {
    const plan = await planClone(new BufferDevice(standardGpt()), 'used', 8 * MIB)
    expect(plan.ranges.map((r) => [r.offset / SS, r.length / SS, r.what])).toEqual([
      [0, 34, 'Protective MBR + GPT header + entries'],
      [2048, 4096, 'Partition 1'],
      [8192, 4096, 'Partition 2'],
      [16384 - 33, 33, 'Backup GPT']
    ])
    expect(plan.requiredSize).toBe(12288 * SS + 33 * SS)
  })

  it('copies everything when there is no partition table', async () => {
    const plan = await planClone(new BufferDevice(noise(MIB, 3)), 'used', MIB)
    expect(plan.ranges).toEqual([{ offset: 0, length: MIB, what: 'Whole device' }])
  })
})

describe('alignment report', () => {
  it('flags partitions that do not start on 1 MiB', () => {
    const r = alignmentReport([
      { index: 1, offset: MIB, size: MIB },
      { index: 2, offset: 63 * 512, size: MIB },
      { index: 3, offset: 100 * MIB + 4096, size: MIB }
    ])
    expect(r.allAligned).toBe(false)
    expect(r.misaligned.map((x) => x.index)).toEqual([2, 3])
    expect(r.items[1]!.aligned4k).toBe(false)
    expect(r.items[2]!.aligned4k).toBe(true)
    expect(r.items[2]!.remainder).toBe(4096)
    expect(alignmentReport([{ index: 1, offset: 2 * MIB, size: 1 }]).allAligned).toBe(true)
  })
})

describe('images', () => {
  it('creates a used-space image with a sidecar and restores it to a bigger disk image', async () => {
    const src = standardGpt()
    const imgPath = tmp.file('disk.img')
    const res = await createImage(new BufferDevice(src, 'memdisk'), imgPath, { mode: 'used', overwrite: false, verify: true, sidecar: { description: 'Test disk', kind: 'disk' } })
    expect(res.verify!.mismatches).toEqual([])
    const img = await readFile(imgPath)
    expect(img.length).toBe(src.length)
    // Gaps are zero in the image; everything that was copied is identical.
    expect(img.subarray(34 * SS, 2048 * SS).every((b) => b === 0)).toBe(true)
    const parts = (b: Buffer) => [b.subarray(2048 * SS, 6144 * SS), b.subarray(8192 * SS, 12288 * SS)]
    expect(parts(img).every((x, i) => x.equals(parts(src)[i]!))).toBe(true)
    const sc = (await readSidecar(imgPath))!
    expect(res.sidecarPath).toBe(sidecarPath(imgPath))
    expect(sc.sha256).toBe(createHash('sha256').update(img).digest('hex'))
    expect(sc.size).toBe(src.length)
    expect(sc.source.description).toBe('Test disk')

    // Refuses to replace an existing file unless asked.
    await expect(createImage(new BufferDevice(src), imgPath, { mode: 'sector', overwrite: false })).rejects.toThrow(/EEXIST|exists/)

    const tp = tmp.file('restored.img')
    await writeFile(tp, Buffer.alloc(16 * MIB))
    const t = await openWritable(tp)
    const r = await restoreImage(imgPath, t, { verify: true })
    await t.close()
    expect(r.imageCheck).toBe('ok')
    expect(r.gpt!.check.problems).toEqual([])
    const out = await readFile(tp)
    expect(parts(out).every((x, i) => x.equals(parts(src)[i]!))).toBe(true)

    // A changed image no longer matches its sidecar.
    const fh = await open(imgPath, 'r+')
    await fh.write(Buffer.from([0x42]), 0, 1, 3000 * SS)
    await fh.close()
    const t2 = await openWritable(tp)
    const r2 = await restoreImage(imgPath, t2, {})
    await t2.close()
    expect(r2.imageCheck).toBe('mismatch')
  })
})

describe('writable devices', () => {
  it('turns unaligned writes into read-modify-write on raw-style handles', async () => {
    const p = tmp.file('raw.img')
    const base = noise(8 * SS, 1)
    await writeFile(p, base)
    const fh = await open(p, 'r+')
    const writes: [number, number][] = []
    const spy = {
      read: fh.read.bind(fh),
      write: ((buf: Buffer, off: number, len: number, pos: number) => {
        writes.push([pos, len])
        return fh.write(buf, off, len, pos)
      }) as typeof fh.write,
      sync: fh.sync.bind(fh),
      close: fh.close.bind(fh)
    }
    const w = new HandleWritable(p, spy, base.length, SS, true)
    await w.write(SS + 10, Buffer.from('hello'))
    await w.close()
    expect(writes).toEqual([[SS, SS]])
    const out = await readFile(p)
    const want = Buffer.from(base)
    Buffer.from('hello').copy(want, SS + 10)
    expect(out.equals(want)).toBe(true)
  })

  it('never writes past the end, also through a slice', async () => {
    const p = tmp.file('x.img')
    await writeFile(p, Buffer.alloc(4 * SS))
    const w = await openWritable(p)
    await expect(w.write(3 * SS, Buffer.alloc(2 * SS))).rejects.toThrow(/past the end/)
    const s = new WritableSlice(w, SS, 2 * SS)
    await expect(s.write(SS, Buffer.alloc(2 * SS))).rejects.toThrow(/past the end/)
    await s.write(0, Buffer.alloc(SS, 7))
    await w.close()
    const out = await readFile(p)
    expect(out.subarray(SS, 2 * SS).every((b) => b === 7)).toBe(true)
    expect(out.length).toBe(4 * SS)
  })
})

describe('overlay device and resize command', () => {
  it('serves overlay windows from their own device', async () => {
    const base = new BufferDevice(Buffer.alloc(100, 1))
    const ov = new OverlayDevice(base, [{ offset: 10, dev: new BufferDevice(Buffer.alloc(20, 2)) }])
    const b = await ov.read(5, 30)
    expect([...b]).toEqual([...Array(5).fill(1), ...Array(20).fill(2), ...Array(5).fill(1)])
    expect(() => new OverlayDevice(base, [{ offset: 90, dev: new BufferDevice(Buffer.alloc(20)) }])).toThrow(/past the end/)
  })

  it('builds Resize-Partition commands from validated values only', () => {
    expect(resizePartitionCommand({ diskNumber: 2, partitionNumber: 3 })).toBe(
      'Resize-Partition -DiskNumber 2 -PartitionNumber 3 -Size (Get-PartitionSupportedSize -DiskNumber 2 -PartitionNumber 3).SizeMax'
    )
    expect(resizePartitionCommand({ driveLetter: 'c' })).toBe('Resize-Partition -DriveLetter C -Size (Get-PartitionSupportedSize -DriveLetter C).SizeMax')
    expect(() => resizePartitionCommand({ driveLetter: "C'; rm" })).toThrow()
    expect(() => resizePartitionCommand({ diskNumber: -1, partitionNumber: 1 })).toThrow()
  })
})
