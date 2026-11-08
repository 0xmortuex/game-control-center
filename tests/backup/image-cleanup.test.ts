// Image backups: reads started ahead are finished before the run returns, and cleanup failures
// are reported instead of discarded.

import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { exportImageRun, findSetDir, runImageBackup, type BackupSetConfig, type ImageSource } from '../../src/engine/backup'
import type { BlockDevice } from '../../src/engine/device'
import { cleanup, makeSet, tempDir } from './helpers'

const fault = vi.hoisted(() => ({ packClose: false, targetClose: false }))

// Pack files are opened 'wx' by the image writer; when asked, their close() fails (after really closing).
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const fh = await real.open(...args)
      if (fault.packClose && args[1] === 'wx' && String(args[0]).includes('blobs')) {
        const close = fh.close.bind(fh)
        fh.close = async () => {
          await close()
          throw new Error('pack close failed (test)')
        }
      }
      return fh
    }
  }
})

// The export target's close() fails when asked (after really closing).
vi.mock('../../src/engine/clone/writable', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/engine/clone/writable')>()
  return {
    ...real,
    openWritable: async (...args: Parameters<typeof real.openWritable>) => {
      const dev = await real.openWritable(...args)
      if (fault.targetClose) {
        const close = dev.close.bind(dev)
        dev.close = async () => {
          await close()
          throw new Error('target close failed (test)')
        }
      }
      return dev
    }
  }
})

const dirs: string[] = []
afterEach(async () => {
  fault.packClose = false
  fault.targetClose = false
  await cleanup(dirs)
})

const BS = 64 * 1024

async function setup() {
  const base = await tempDir()
  dirs.push(base)
  const dest = join(base, 'dest')
  await mkdir(dest, { recursive: true })
  const cfg: BackupSetConfig = makeSet({
    sources: [],
    destination: dest,
    kind: 'image',
    image: { disk: 3, partition: null, uniqueId: 'TEST-DISK-1', description: 'Test disk' }
  })
  return { base, cfg }
}

function info(): ImageSource['info'] {
  return { description: 'Test disk', kind: 'disk', disk: 3, partition: null, offset: 0, sectorSize: 512, uniqueId: 'TEST-DISK-1', snapshots: [] }
}

/** A random disk whose reads take a while and are counted; `fail` makes the read at that block reject, `short` return too few bytes. */
function slowDisk(blocks: number, opts: { fail?: number; short?: number } = {}) {
  const buf = randomBytes(blocks * BS)
  const state = { started: 0, active: 0 }
  const dev: BlockDevice = {
    path: 'slow-disk',
    size: buf.length,
    async read(offset, length) {
      state.started++
      state.active++
      try {
        await new Promise((r) => setTimeout(r, 30))
        if (opts.fail !== undefined && offset === opts.fail * BS) throw new Error('read failed (test)')
        if (opts.short !== undefined && offset === opts.short * BS) return buf.subarray(offset, offset + length - 1)
        return buf.subarray(offset, offset + length)
      } finally {
        state.active--
      }
    },
    async close() {}
  }
  return { source: { dev, info: info() }, state }
}

describe('image backup reads ahead safely', () => {
  it('starts no read when the run is already cancelled', async () => {
    const { cfg } = await setup()
    const { source, state } = slowDisk(4)
    const ac = new AbortController()
    ac.abort()
    await expect(runImageBackup(cfg, source, { mode: 'full', blockSize: BS, signal: ac.signal })).rejects.toThrow()
    expect(state.started).toBe(0)
    expect(state.active).toBe(0)
  })

  it('a cancelled run returns only after the read it started ahead has finished', async () => {
    const { cfg } = await setup()
    const { source, state } = slowDisk(6)
    const ac = new AbortController()
    await expect(
      runImageBackup(cfg, source, {
        mode: 'full',
        blockSize: BS,
        signal: ac.signal,
        onProgress: (p) => {
          if (p.done >= BS) ac.abort()
        }
      })
    ).rejects.toThrow()
    // Block 1 was being read ahead when the abort was seen; it must be done, so the caller may close the disk.
    expect(state.started).toBe(2)
    expect(state.active).toBe(0)
  })

  it('a failed run returns only after the read it started ahead has finished', async () => {
    const { cfg } = await setup()
    // Block 1 comes back short; block 2 is being read ahead when that is noticed.
    const { source, state } = slowDisk(6, { short: 1 })
    await expect(runImageBackup(cfg, source, { mode: 'full', blockSize: BS })).rejects.toThrow(/Short read/)
    expect(state.started).toBe(3)
    expect(state.active).toBe(0)
  })
})

describe('image backup cleanup failures are reported', () => {
  it('keeps the run error and adds the pack close failure', async () => {
    const { cfg } = await setup()
    // Block 0 is stored (a pack is open) before block 2 fails to read.
    const { source } = slowDisk(4, { fail: 2 })
    fault.packClose = true
    const err = await runImageBackup(cfg, source, { mode: 'full', blockSize: BS }).then(
      () => null,
      (e: Error) => e
    )
    expect(err?.message).toMatch(/read failed \(test\)/)
    expect(err?.message).toMatch(/could not close the unfinished pack: pack close failed \(test\)/)
  })

  it('keeps the export error and adds the target close failure', async () => {
    const { base, cfg } = await setup()
    const { source } = slowDisk(6)
    const r = await runImageBackup(cfg, source, { mode: 'full', blockSize: BS })
    const setDir = (await findSetDir(cfg.destination, cfg.id))!
    const ac = new AbortController()
    fault.targetClose = true
    const err = await exportImageRun(setDir, r.runId, join(base, 'x.img'), {
      expectEncrypted: false,
      overwrite: false,
      signal: ac.signal,
      onProgress: (p) => {
        if (p.done >= 2 * BS) ac.abort()
      }
    }).then(
      () => null,
      (e: Error) => e
    )
    expect(err?.message).toMatch(/aborted/i)
    expect(err?.message).toMatch(/could not close .*x\.img: target close failed \(test\)/)
  })

  it('an export whose only failure is closing the target throws that failure', async () => {
    const { base, cfg } = await setup()
    const { source } = slowDisk(2)
    const r = await runImageBackup(cfg, source, { mode: 'full', blockSize: BS })
    const setDir = (await findSetDir(cfg.destination, cfg.id))!
    fault.targetClose = true
    await expect(exportImageRun(setDir, r.runId, join(base, 'y.img'), { expectEncrypted: false, overwrite: false })).rejects.toThrow(/target close failed \(test\)/)
  })
})
