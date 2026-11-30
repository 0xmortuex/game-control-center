import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { serveHelper } from '../../src/helper/core'
import { HelperClient } from '../../src/shared/client'
import { encodeFrame, FrameDecoder } from '../../src/shared/frames'
import type { DeviceLayout, FileEntry } from '../../src/shared/types'
import { dirent, makeFat, pattern, samplePng } from '../util/images'

let dir: string
let imagePath: string
const photo = pattern(3000, 9)

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'drivekit-helper-'))
  const f = makeFat(16)
  // Deleted photo in clusters 3-4 (cluster = 2048 bytes), and a PNG sitting in free space at cluster 10.
  photo.copy(f.img, f.clusterOffset(3))
  samplePng().copy(f.img, f.clusterOffset(10))
  f.writeRoot([...dirent('PHOTO.JPG', { deleted: true, cluster: 3, size: photo.length, longName: 'My photo.jpg' })])
  imagePath = join(dir, 'disk.img')
  await writeFile(imagePath, f.img)
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

function connect() {
  const [a, b] = duplexPair()
  const served = serveHelper(b)
  return { client: new HelperClient(a), served }
}

async function scanAll(client: HelperClient, params: object): Promise<{ files: FileEntry[]; done: Record<string, unknown> }> {
  const files: FileEntry[] = []
  const { result } = await client.request<{ scanId: number }>('scan', params)
  return new Promise((resolve) => {
    client.on('scan-found', (m: { scanId: number; files: FileEntry[] }) => {
      if (m.scanId === result.scanId) files.push(...m.files)
    })
    client.on('scan-done', (m: { scanId: number }) => {
      if (m.scanId === result.scanId) resolve({ files, done: m })
    })
  })
}

describe('scan helper', () => {
  it('opens an image, quick-scans it and reads a deleted file back', async () => {
    const { client, served } = connect()
    const { result } = await client.request<{ deviceId: number; size: number; layout: DeviceLayout }>('open', { path: imagePath })
    expect(result.layout.partitions[0]!.fs).toBe('fat16')
    const { files, done } = await scanAll(client, { deviceId: result.deviceId, mode: 'quick', offset: 0, size: result.size })
    expect(done.error).toBeUndefined()
    const f = files.find((x) => x.name === 'My photo.jpg')!
    const { bin } = await client.request('read', { deviceId: result.deviceId, extents: f.extents, offset: 0, length: f.size })
    expect(bin!.equals(photo)).toBe(true)
    client.close()
    await served
  })

  it('reports device-absolute extents when scanning a partition that starts mid-disk', async () => {
    const f = makeFat(16)
    const data = pattern(1500, 3)
    data.copy(f.img, f.clusterOffset(3))
    f.writeRoot([...dirent('DATA.BIN', { deleted: true, cluster: 3, size: data.length })])
    const START = 1024 * 1024
    const disk = Buffer.alloc(START + f.img.length)
    f.img.copy(disk, START)
    const path = join(dir, 'offset.img')
    await writeFile(path, disk)
    const { client, served } = connect()
    const { result } = await client.request<{ deviceId: number }>('open', { path })
    const { files } = await scanAll(client, { deviceId: result.deviceId, mode: 'quick', offset: START, size: f.img.length })
    const d = files.find((x) => x.name === '_ATA.BIN')!
    expect(d.extents[0]!.offset).toBe(START + f.clusterOffset(3))
    const { bin } = await client.request('read', { deviceId: result.deviceId, extents: d.extents, offset: 0, length: d.size })
    expect(bin!.equals(data)).toBe(true)
    client.close()
    await served
  })

  it('deep-scans and reports carved files that read back intact', async () => {
    const { client } = connect()
    const { result } = await client.request<{ deviceId: number; size: number }>('open', { path: imagePath })
    const { files } = await scanAll(client, { deviceId: result.deviceId, mode: 'deep', offset: 0, size: result.size })
    const png = files.find((x) => x.ext === 'png')!
    expect(png.status).toBe('carved')
    const { bin } = await client.request('read', { deviceId: result.deviceId, extents: png.extents, offset: 0, length: png.size })
    expect(bin!.equals(samplePng())).toBe(true)
    client.close()
  })

  it('rejects reads outside the device and oversized reads', async () => {
    const { client } = connect()
    const { result } = await client.request<{ deviceId: number; size: number }>('open', { path: imagePath })
    await expect(client.request('read', { deviceId: result.deviceId, extents: [{ offset: result.size, length: 10 }], offset: 0, length: 10 })).rejects.toThrow(/outside/)
    await expect(client.request('read', { deviceId: result.deviceId, extents: [{ offset: 0, length: 10 }], offset: 0, length: 64 * 1024 * 1024 })).rejects.toThrow(/at most/)
    await expect(client.request('nope')).rejects.toThrow(/Unknown method/)
    client.close()
  })

  it('fails a quick scan clearly on a volume it cannot read', async () => {
    const { client } = connect()
    const { result } = await client.request<{ deviceId: number; size: number }>('open', { path: imagePath })
    const { done } = await scanAll(client, { deviceId: result.deviceId, mode: 'quick', offset: 512, size: 4096 })
    expect(done.error).toMatch(/Deep Scan/)
    client.close()
  })

  it('refuses paths the allow-list rejects', async () => {
    const [a, b] = duplexPair()
    void serveHelper(b, {
      allowPath: () => {
        throw new Error('not allowed')
      }
    })
    const client = new HelperClient(a)
    await expect(client.request('open', { path: imagePath })).rejects.toThrow(/not allowed/)
    client.close()
  })
})

describe('frames', () => {
  it('round-trips messages split across arbitrary chunk boundaries', () => {
    const wire = Buffer.concat([encodeFrame({ a: 1 }), encodeFrame({ b: 'x' }, Buffer.from([1, 2, 3]))])
    const d = new FrameDecoder()
    const got = []
    for (let i = 0; i < wire.length; i += 3) got.push(...d.push(wire.subarray(i, i + 3)))
    expect(got.map((f) => f.msg)).toEqual([{ a: 1 }, { b: 'x' }])
    expect([...got[1]!.bin!]).toEqual([1, 2, 3])
  })

  it('rejects an oversized length prefix', () => {
    const b = Buffer.alloc(8)
    b.writeUInt32LE(0xffffffff, 0)
    expect(() => new FrameDecoder().push(b)).toThrow(/exceeds/)
  })

  it('decodes big frames that arrive in many small pipe-sized pieces', () => {
    const bin = Buffer.alloc(4 * 1024 * 1024 + 17)
    for (let i = 0; i < bin.length; i++) bin[i] = (i * 31 + 7) & 0xff
    const wire = Buffer.concat([encodeFrame({ id: 1 }, bin), encodeFrame({ id: 2 }), encodeFrame({ id: 3 }, bin.subarray(5, 70_000))])
    const d = new FrameDecoder()
    const got = []
    for (let i = 0; i < wire.length; i += 65_536) got.push(...d.push(wire.subarray(i, i + 65_536)))
    expect(got.map((f) => f.msg)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
    expect(got[0]!.bin!.equals(bin)).toBe(true)
    expect(got[1]!.bin).toBeUndefined()
    expect(got[2]!.bin!.equals(bin.subarray(5, 70_000))).toBe(true)
  })

  it('rejects an oversized binary length as soon as the header is in, before the payload', () => {
    const json = Buffer.from('{"id":1}')
    const head = Buffer.alloc(4)
    head.writeUInt32LE(json.length)
    const binHead = Buffer.alloc(4)
    binHead.writeUInt32LE(64 * 1024 * 1024 + 1)
    const d = new FrameDecoder()
    expect(d.push(head)).toEqual([])
    expect(d.push(json.subarray(0, 3))).toEqual([])
    expect(() => d.push(Buffer.concat([json.subarray(3), binHead]))).toThrow(/binary length .* exceeds/)
  })
})
