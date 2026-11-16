// Helper shutdown: requests still running when the app hangs up must not leave devices or
// shadow copies behind.

import { duplexPair } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { BufferDevice } from '../../src/engine/device'
import { serveHelper } from '../../src/helper/core'
import { snapshotMethods } from '../../src/main/helper-entry'
import { HelperClient } from '../../src/shared/client'

const MiB = 1024 * 1024
const SNAP = '{00000000-0000-0000-0000-000000000001}'

function deferred<T = void>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const ticks = (n = 20) => new Promise((r) => setTimeout(r, n))

class TrackedDevice extends BufferDevice {
  closed = false
  override async close(): Promise<void> {
    this.closed = true
  }
}

describe('helper shutdown', () => {
  it('a snapshot created after the app hung up is deleted and its device closed', async () => {
    const log: string[] = []
    const gate = deferred()
    const dev = new TrackedDevice(Buffer.alloc(MiB))
    const methods = snapshotMethods({
      createSnapshot: async (letter) => {
        await gate.promise
        log.push(`create ${letter}`)
        return { id: SNAP, device: '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1' }
      },
      openSnapshot: async () => dev,
      deleteSnapshot: async (id) => void log.push(`delete ${id}`)
    })
    const [a, b] = duplexPair()
    let finished = false
    const served = serveHelper(b, methods).finally(() => (finished = true))
    const client = new HelperClient(a)
    const req = client.request('snapshot-open', { letter: 'C', size: MiB, sectorSize: 512 })
    req.catch(() => undefined)
    await ticks()
    a.destroy()
    await ticks()
    // Shutdown waits for the request still running.
    expect(finished).toBe(false)
    gate.resolve()
    await served
    expect(dev.closed).toBe(true)
    expect(log).toEqual(['create C', `delete ${SNAP}`])
  })

  it('a device registered after the app hung up is closed and the request fails', async () => {
    const gate = deferred()
    const dev = new TrackedDevice(Buffer.alloc(4096))
    let outcome: unknown = 'pending'
    const [a, b] = duplexPair()
    const served = serveHelper(b, {
      methods: {
        async late(_p, api) {
          await gate.promise
          try {
            return api.addDevice(dev)
          } catch (e) {
            outcome = e
            throw e
          }
        }
      }
    })
    const client = new HelperClient(a)
    client.request('late', {}).catch(() => undefined)
    await ticks()
    a.destroy()
    await ticks()
    gate.resolve()
    await served
    expect(dev.closed).toBe(true)
    expect((outcome as Error).message).toMatch(/shutting down/)
  })

  it('keeps tracking a snapshot whose deletion failed after an open failure, and retries on hang-up', async () => {
    const log: string[] = []
    let deleteFails = true
    const methods = snapshotMethods({
      createSnapshot: async () => ({ id: SNAP, device: '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1' }),
      openSnapshot: async () => {
        throw new Error('open failed (test)')
      },
      deleteSnapshot: async (id) => {
        log.push(`delete ${id}`)
        if (deleteFails) throw new Error('delete failed (test)')
      }
    })
    const [a, b] = duplexPair()
    const served = serveHelper(b, methods)
    const client = new HelperClient(a)
    const err = await client.request('snapshot-open', { letter: 'C', size: MiB, sectorSize: 512 }).then(
      () => null,
      (e: Error) => e
    )
    // Both failures are reported.
    expect(err?.message).toMatch(/open failed \(test\)/)
    expect(err?.message).toMatch(/could not delete shadow copy .*delete failed \(test\)/)
    deleteFails = false
    a.destroy()
    await served
    // The hang-up deleted it again, this time successfully.
    expect(log).toEqual([`delete ${SNAP}`, `delete ${SNAP}`])
  })
})
