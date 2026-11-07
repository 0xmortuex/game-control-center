import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { BufferDevice } from '../../src/engine/device'
import { RaidDevice } from '../../src/engine/raid/array'
import { exportImage } from '../../src/engine/raid/export'
import { noise, splitRaid0 } from './fixtures'

describe('export image', () => {
  const dirP = mkdtemp(join(tmpdir(), 'drivekit-raid-'))
  afterAll(async () => rm(await dirP, { recursive: true, force: true }))
  const vol = noise(9 * 1024 * 1024 + 3 * 65536, 8)
  const members = splitRaid0(vol, 65536, 3).map((b, i) => new BufferDevice(b, `m${i}`))
  const dev = new RaidDevice(members, { level: 'raid0', order: [0, 1, 2], chunk: 65536, layout: 'left-symmetric', offsets: [0, 0, 0] })

  it('writes the assembled array with progress', async () => {
    const out = join(await dirP, 'array.img')
    const seen: number[] = []
    const r = await exportImage(dev, out, [], (done) => seen.push(done))
    expect(r).toMatchObject({ bytes: vol.length, cancelled: false })
    expect((await readFile(out)).equals(vol)).toBe(true)
    expect(seen[seen.length - 1]).toBe(vol.length)
    expect(seen.length).toBeGreaterThan(1)
  })

  it('deletes the partial file when cancelled', async () => {
    const out = join(await dirP, 'cancelled.img')
    const ac = new AbortController()
    const r = await exportImage(dev, out, [], () => ac.abort(), ac.signal)
    expect(r.cancelled).toBe(true)
    await expect(stat(out)).rejects.toThrow()
  })

  it('refuses to overwrite a member image', async () => {
    const out = join(await dirP, 'member.img')
    await expect(exportImage(dev, out, [out.toUpperCase()])).rejects.toThrow(/member images/)
  })
})
