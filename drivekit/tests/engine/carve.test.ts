import { describe, expect, it } from 'vitest'
import { carve, type CarvedHit } from '../../src/engine/carve/carver'
import { mpegFrameLength, type Signature } from '../../src/engine/carve/signatures'
import { BufferDevice } from '../../src/engine/device'
import { layout, sampleDocx, sampleGif, sampleJpeg, samplePdf, samplePng, sampleSqlite } from '../util/images'

async function run(img: Buffer): Promise<CarvedHit[]> {
  const hits: CarvedHit[] = []
  const res = await carve(new BufferDevice(img), { onFound: (h) => hits.push(h) })
  expect(res.cancelled).toBe(false)
  return hits
}

describe('Deep Scan carver', () => {
  it('finds each sample file at its offset with its exact length and type', async () => {
    const files: [number, Buffer][] = [
      [0x1000, samplePng()],
      [0x3000, sampleJpeg()],
      [0x5000, sampleDocx()],
      [0x8000, samplePdf()],
      [0xa000, sampleGif()],
      [0xc000, sampleSqlite()]
    ]
    const hits = await run(layout(0x10000, files))
    expect(hits.map((h) => [h.offset, h.length, h.ext])).toEqual([
      [0x1000, files[0]![1].length, 'png'],
      [0x3000, files[1]![1].length, 'jpg'],
      [0x5000, files[2]![1].length, 'docx'],
      [0x8000, files[3]![1].length, 'pdf'],
      [0xa000, files[4]![1].length, 'gif'],
      [0xc000, files[5]![1].length, 'sqlite']
    ])
    expect(hits.every((h) => !h.truncated)).toBe(true)
  })

  it('ignores headers that are not on a sector boundary', async () => {
    const hits = await run(layout(0x4000, [[0x1010, samplePng()]]))
    expect(hits).toEqual([])
  })

  it('does not report a picture stored inside a file it already measured', async () => {
    // A PNG whose IDAT happens to contain a sector-aligned JPEG header.
    const png = samplePng()
    const inner = sampleJpeg()
    const big = Buffer.alloc(0x2000)
    png.copy(big, 0, 0, 33) // signature + IHDR
    const idatLen = 0x2000 - 33 - 12 - 12
    big.writeUInt32BE(idatLen, 33)
    big.write('IDAT', 37, 'latin1')
    inner.copy(big, 0x200) // sector-aligned inside the IDAT data
    const iend = 33 + 12 + idatLen
    big.writeUInt32BE(0, iend)
    big.write('IEND', iend + 4, 'latin1')
    const hits = await run(layout(0x4000, [[0, big]]))
    expect(hits.map((h) => h.ext)).toEqual(['png'])
    expect(hits[0]!.length).toBe(0x2000)
  })

  it('rejects a lookalike header that fails validation', async () => {
    const fake = Buffer.from('89504e470d0a1a0a00000000XXXX', 'hex')
    const hits = await run(layout(0x2000, [[0x200, fake]]))
    expect(hits).toEqual([])
  })

  it('marks a file cut off by the end of the scanned area as truncated', async () => {
    const png = samplePng()
    const img = layout(0x1000 + 600, [[0x1000, png]])
    const hits = await run(img)
    // The PNG chunk walk can't finish, so the file ends at the device end and is marked truncated.
    expect(hits).toEqual([{ offset: 0x1000, length: 600, ext: 'png', truncated: true }])
  })

  it('does not mark an open-ended format as truncated just because it reaches the end', async () => {
    const hits = await run(layout(0x1000 + 0x400, [[0x1000, Buffer.from('%PDF-1.4\nno trailer yet', 'latin1')]]))
    expect(hits).toEqual([{ offset: 0x1000, length: 0x400, ext: 'pdf', truncated: false }])
  })

  it('rejects a PNG whose IEND chunk carries data', async () => {
    const png = samplePng()
    png.writeUInt32BE(5, png.length - 12) // IEND length 5
    const hits = await run(layout(0x2000, [[0x200, png]]))
    expect(hits).toEqual([])
  })

  it('does not trust a ZIP comment length that runs past the end', async () => {
    const zip = sampleDocx()
    zip.writeUInt16LE(60000, zip.length - 2) // comment length far beyond the image
    const hits = await run(layout(0x200 + zip.length + 100, [[0x200, zip]]))
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ offset: 0x200, ext: 'zip', truncated: true })
    expect(hits[0]!.length).toBe(zip.length + 100)
  })

  it('rejects a length beyond the format limit instead of emitting a shortened file', async () => {
    const sig = {
      ext: 'tst',
      magic: Buffer.from('TST!'),
      at: 0,
      maxSize: 4,
      length: async () => ({ kind: 'ok' as const, len: 5 })
    }
    const hits: CarvedHit[] = []
    await carve(new BufferDevice(layout(0x400, [[0x200, Buffer.from('TST!x')]])), { onFound: (h) => hits.push(h), signatures: [sig] })
    expect(hits).toEqual([])
  })

  it('stops at the next candidate when cancelled partway through a chunk', async () => {
    const ctrl = new AbortController()
    const png = samplePng()
    const found: number[] = []
    const res = await carve(new BufferDevice(layout(0x10000, [[0, png], [0x1000, png], [0x2000, png]])), {
      signal: ctrl.signal,
      onFound: (h) => {
        found.push(h.offset)
        ctrl.abort()
      }
    })
    expect(res).toEqual({ cancelled: true, count: 1 })
    expect(found).toEqual([0])
  })

  it('stops when cancelled', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    const res = await carve(new BufferDevice(layout(0x10000, [[0, samplePng()]])), { onFound: () => {}, signal: ctrl.signal })
    expect(res).toEqual({ cancelled: true, count: 0 })
  })

  it('passes chunks inside a measured file to onChunk, and skips reading them only without the hook', async () => {
    const MiB = 1024 * 1024
    // One 20 MiB "file" at 0 covers the whole 8 MiB chunk in the middle of a 24 MiB device.
    const sig: Signature = { ext: 'big', magic: Buffer.from('BIGFILE!', 'latin1'), at: 0, maxSize: 64 * MiB, length: async () => ({ kind: 'ok', len: 20 * MiB }) }
    const img = Buffer.alloc(24 * MiB)
    sig.magic.copy(img, 0)
    const reads: number[] = []
    const dev = new BufferDevice(img)
    const read = dev.read.bind(dev)
    dev.read = async (offset, length) => {
      if (length >= MiB) reads.push(offset)
      return read(offset, length)
    }
    const chunks: [number, number][] = []
    const hits: CarvedHit[] = []
    await carve(dev, { signatures: [sig], onFound: (h) => hits.push(h), onChunk: (pos, _buf, lim) => chunks.push([pos, lim]) })
    expect(chunks).toEqual([
      [0, 8 * MiB],
      [8 * MiB, 8 * MiB],
      [16 * MiB, 8 * MiB]
    ])
    expect(hits.map((h) => [h.offset, h.length])).toEqual([[0, 20 * MiB]])

    // Without the hook the covered chunk is still skipped unread.
    reads.length = 0
    await carve(dev, { signatures: [sig], onFound: () => {} })
    expect(reads).toEqual([0, 16 * MiB])
  })

  it('computes MPEG audio frame lengths', () => {
    // MPEG-1 Layer III, 128 kbps, 44.1 kHz, no padding: 417 bytes.
    expect(mpegFrameLength(Buffer.from([0xff, 0xfb, 0x90, 0x00]))).toBe(417)
    expect(mpegFrameLength(Buffer.from([0xff, 0xfb, 0x92, 0x00]))).toBe(418)
    expect(mpegFrameLength(Buffer.from([0x00, 0x00, 0x00, 0x00]))).toBe(-1)
  })
})
