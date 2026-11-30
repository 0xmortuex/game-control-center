import { randomBytes } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { duplexPair } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkGpt } from '../../src/engine/clone/gpt'
import { readSidecar } from '../../src/engine/clone/image'
import { gptGuidString } from '../../src/engine/clone/partcheck'
import { openWritable } from '../../src/engine/clone/writable'
import { BufferDevice, openDevice } from '../../src/engine/device'
import { readLayout } from '../../src/engine/partitions'
import { CancelledBeforeStart, driveWorker, JobGate } from '../../src/main/modules/clone/client'
import { judgeResult, runJob, type JobResult } from '../../src/main/modules/clone/job'
import { authProof, type CloneJob } from '../../src/main/modules/clone/protocol'
import type { JobDeps } from '../../src/main/modules/clone/winops'
import { runCloneWorker, serveCloneJob } from '../../src/main/modules/clone/worker'
import { encodeFrame, FrameDecoder } from '../../src/shared/frames'
import { MIB, noise, SS, standardGpt, tempDir } from './fixtures'

let tmp: Awaited<ReturnType<typeof tempDir>>
beforeEach(async () => {
  tmp = await tempDir()
})
afterEach(async () => {
  await tmp.cleanup()
})

interface FakeDisk {
  path: string
  isSystem?: boolean
  /** Size Windows "reports"; defaults to the image file size. */
  size?: number
  /** UniqueId Windows "reports"; defaults to uid-<n>. */
  uniqueId?: string
  readOnly?: boolean
  offline?: boolean
}

const ident = (n: number, uniqueId = `uid-${n}`) => ({ uniqueId, guid: null, signature: null, serial: null })

/** Disk operations backed by image files; records every call so tests can check the order. */
function fakeDeps(disks: Record<number, FakeDisk>, o: { diskOfPath?: (p: string) => number | null; shadows?: Record<string, string>; failPrepare?: boolean } = {}) {
  const calls: string[] = []
  const deps: JobDeps = {
    async diskInfo(n) {
      const d = disks[n]
      if (!d) throw new Error(`no disk ${n}`)
      const size = d.size ?? (await stat(d.path)).size
      return {
        number: n,
        name: `Fake ${n}`,
        size,
        sectorSize: SS,
        isSystem: d.isSystem === true,
        isBoot: d.isSystem === true,
        isOffline: d.offline === true,
        isReadOnly: d.readOnly === true,
        partitionStyle: 'GPT',
        identity: ident(n, d.uniqueId)
      }
    },
    diskOfPath: async (p) => o.diskOfPath?.(p) ?? null,
    async prepareTarget(n, { clear, expect: e }) {
      calls.push(`prepare ${n} clear=${clear}${e.range ? ` range=${e.range.offset}+${e.range.length}` : ''}`)
      if (e.identity.uniqueId !== `uid-${n}`) throw new Error('prepare got the wrong identity')
      if (o.failPrepare) throw new Error('Set-Disk failed')
      return { readOnly: disks[n]!.readOnly === true, offline: disks[n]!.offline === true }
    },
    async releaseTarget(n, { online, readOnly, uniqueId }) {
      calls.push(`release ${n} online=${online}${readOnly ? ' readOnly=true' : ''}`)
      if (uniqueId !== `uid-${n}`) throw new Error('release got the wrong identity')
    },
    openDisk: (n) => {
      calls.push(`open ${n}`)
      return openDevice(disks[n]!.path)
    },
    openDiskWritable: (n) => {
      calls.push(`write ${n}`)
      return openWritable(disks[n]!.path)
    },
    async createSnapshot(letter) {
      calls.push(`snapshot ${letter}`)
      return { id: '{00000000-0000-0000-0000-000000000001}', device: o.shadows![letter]! }
    },
    async deleteSnapshot(id) {
      calls.push(`delete snapshot ${id}`)
    },
    openSnapshot: (snap) => openDevice(snap.device)
  }
  return { deps, calls }
}

type Msg = Record<string, unknown>

/**
 * Plays the app's side of the pipe. `first` replaces the normal opening (authOk, then job) to test
 * the handshake; the default is a correct proof followed by the job.
 */
async function runWorker(job: unknown, deps: JobDeps, onEvent?: (m: Msg, send: (x: object) => void) => void, first?: (proof: string) => Buffer) {
  const token = randomBytes(32).toString('hex')
  const nonce = randomBytes(32).toString('hex')
  const [app, worker] = duplexPair()
  const code = serveCloneJob(worker, deps, { token, nonce })
  const dec = new FrameDecoder()
  const events: Msg[] = []
  const ended = new Promise<void>((r) => app.once('end', () => r()))
  app.on('data', (c: Buffer) => {
    for (const f of dec.push(c)) {
      events.push(f.msg)
      onEvent?.(f.msg, (x) => app.write(encodeFrame(x)))
    }
  })
  const proof = authProof(token, nonce)
  app.write(first ? first(proof) : Buffer.concat([encodeFrame({ authOk: proof }), encodeFrame({ job })]))
  const exit = await code
  await ended
  app.end()
  const done = events.find((e) => e.event === 'done') as { ok: boolean; result?: Record<string, unknown>; error?: string } | undefined
  return { exit, events, done: done ?? ({ ok: false, error: undefined } as { ok: boolean; result?: Record<string, unknown>; error?: string }), gotDone: done !== undefined }
}

const disk = (n: number, size: number, extra: object = {}) => ({ type: 'disk', disk: n, size, sectorSize: SS, id: ident(n), ...extra })

async function setup(srcSize = 8 * MIB, dstSize = 16 * MIB) {
  const src = standardGpt(srcSize)
  const sys = tmp.file('system.img')
  const sp = tmp.file('disk1.img')
  const tp = tmp.file('disk2.img')
  await writeFile(sys, Buffer.alloc(MIB, 9))
  await writeFile(sp, src)
  await writeFile(tp, Buffer.alloc(dstSize, 0x77))
  return { src, sys, sp, tp, disks: { 0: { path: sys, isSystem: true }, 1: { path: sp }, 2: { path: tp } } as Record<number, FakeDisk> }
}

const ctl = () => ({ signal: new AbortController().signal, progress: () => {}, log: () => {} })

describe('clone writer worker', () => {
  it('clones disk to disk: prepares the target, writes, verifies, relocates GPT and brings the disk back', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks)
    const job = { task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 16 * MIB), mode: 'used', verify: true, confirm: { targetDisk: 2 } }
    const { exit, events, done } = await runWorker(job, deps)
    expect(done.error).toBeUndefined()
    expect(done.ok).toBe(true)
    expect(exit).toBe(0)
    expect(calls).toEqual(['open 1', 'prepare 2 clear=true', 'write 2', 'release 2 online=true'])
    expect(events.some((e) => e.event === 'progress' && e.phase === 'copy')).toBe(true)
    expect(events.some((e) => e.event === 'progress' && e.phase === 'verify')).toBe(true)
    const r = done.result!
    expect((r.verify as { mismatches: unknown[] }).mismatches).toEqual([])
    expect((r.gpt as { problems: string[] }).problems).toEqual([])
    const out = await readFile(s.tp)
    expect((await checkGpt(new BufferDevice(out))).problems).toEqual([])
    const a = await readLayout(new BufferDevice(s.src))
    const b = await readLayout(new BufferDevice(out))
    expect(b.partitions.map((p) => [p.offset, p.size, p.name])).toEqual(a.partitions.map((p) => [p.offset, p.size, p.name]))
  })

  it('refuses the system disk as target without touching it', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks)
    const job = { task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(0, MIB), mode: 'sector', verify: false, confirm: { targetDisk: 0 } }
    const { exit, done } = await runWorker(job, deps)
    expect(done.ok).toBe(false)
    expect(done.error).toMatch(/system or boot disk/)
    expect(exit).toBe(1)
    expect(calls).toEqual([])
    expect((await readFile(s.sys)).every((x) => x === 9)).toBe(true)
  })

  it('refuses when source and target are the same disk', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks)
    const { done } = await runWorker({ task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(1, 8 * MIB), mode: 'sector', verify: false, confirm: { targetDisk: 1 } }, deps)
    expect(done.error).toMatch(/same disk/)
    expect(calls).toEqual([])
  })

  it('refuses without the typed confirmation, or with one for another disk', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks)
    const base = { task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 16 * MIB), mode: 'sector', verify: false }
    expect((await runWorker(base, deps)).done.error).toMatch(/needs explicit confirmation/)
    expect((await runWorker({ ...base, confirm: { targetDisk: 3 } }, deps)).done.error).toMatch(/confirmation names disk 3/)
    expect(calls).toEqual([])
    expect((await readFile(s.tp)).every((x) => x === 0x77)).toBe(true)
  })

  it('refuses when the disk is not the one that was planned (renumbered or swapped)', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks)
    const { done } = await runWorker({ task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 32 * MIB), mode: 'sector', verify: false, confirm: { targetDisk: 2 } }, deps)
    expect(done.error).toMatch(/not the disk that was planned/)
    expect(calls).toEqual([])
  })

  it('refuses a same-size disk with another unique ID under the planned number (finding 1)', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps({ ...s.disks, 2: { ...s.disks[2]!, uniqueId: 'uid-swapped-in' } })
    const { done } = await runWorker({ task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 16 * MIB), mode: 'sector', verify: false, confirm: { targetDisk: 2 } }, deps)
    expect(done.error).toMatch(/Disk 2 is not the disk that was planned/)
    expect(calls).toEqual([])
    expect((await readFile(s.tp)).every((x) => x === 0x77)).toBe(true)
    // ... and a swapped source is refused before it is read.
    const swappedSource = fakeDeps({ ...s.disks, 1: { ...s.disks[1]!, uniqueId: 'uid-other' } })
    const r = await runWorker({ task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 16 * MIB), mode: 'sector', verify: false, confirm: { targetDisk: 2 } }, swappedSource.deps)
    expect(r.done.error).toMatch(/Disk 1 is not the disk that was planned/)
    expect(swappedSource.calls).toEqual([])
  })

  it('refuses to restore an image that is stored on the target disk', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks, { diskOfPath: () => 2 })
    const { done } = await runWorker({ task: 'restore-image', source: { type: 'file', path: s.sp }, target: disk(2, 16 * MIB), mode: 'sector', verify: false, confirm: { targetDisk: 2 } }, deps)
    expect(done.error).toMatch(/stored on disk 2/)
    expect(calls).toEqual([])
  })

  it('stops on cancel and still brings the target disk back', async () => {
    const big = 64 * MIB
    const s = await setup(big, big)
    await writeFile(s.sp, noise(big, 4))
    const { deps, calls } = fakeDeps(s.disks)
    let sent = false
    const job = { task: 'clone-disk', source: disk(1, big), target: disk(2, big), mode: 'sector', verify: false, confirm: { targetDisk: 2 } }
    const { exit, done } = await runWorker(job, deps, (m, send) => {
      if (m.event === 'progress' && !sent) {
        sent = true
        send({ cancel: true })
      }
    })
    expect(done.ok).toBe(true)
    expect(done.result!.cancelled).toBe(true)
    expect(done.result!.bytesCopied as number).toBeLessThan(big)
    expect(exit).toBe(0)
    expect(calls.at(-1)).toBe('release 2 online=true')
  })

  it('a cancel that arrives with the job (cancelled during start-up) never prepares or opens anything (finding 2)', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks)
    const job = { task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 16 * MIB), mode: 'sector', verify: false, confirm: { targetDisk: 2 } }
    const { done, exit } = await runWorker(job, deps, undefined, (proof) => Buffer.concat([encodeFrame({ authOk: proof }), encodeFrame({ job }), encodeFrame({ cancel: true })]))
    expect(done.ok).toBe(true)
    expect(done.result!.cancelled).toBe(true)
    expect(exit).toBe(0)
    expect(calls).toEqual([])
    expect((await readFile(s.tp)).every((x) => x === 0x77)).toBe(true)
  })

  it('a cancel during the source open stops before prepare (finding 2)', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks)
    const ctrl = new AbortController()
    const openDisk = deps.openDisk
    deps.openDisk = async (n, size, ss) => {
      const d = await openDisk(n, size, ss)
      ctrl.abort()
      return d
    }
    const job = { task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 16 * MIB), mode: 'sector', verify: false, confirm: { targetDisk: 2 } }
    const r = await runJob(job, deps, { signal: ctrl.signal, progress: () => {}, log: () => {} }, { worker: true })
    expect(r.cancelled).toBe(true)
    expect(calls).toEqual(['open 1'])
  })

  it('reports a failed prepare and still runs the release step', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks, { failPrepare: true })
    const { done } = await runWorker({ task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 16 * MIB), mode: 'sector', verify: false, confirm: { targetDisk: 2 } }, deps)
    expect(done.error).toMatch(/Set-Disk failed/)
    expect(calls).toEqual(['open 1', 'prepare 2 clear=true', 'release 2 online=true'])
    expect((await readFile(s.tp)).every((x) => x === 0x77)).toBe(true)
  })

  it('puts a disk that was read-only and offline back that way (finding 9)', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps({ ...s.disks, 2: { ...s.disks[2]!, readOnly: true, offline: true } })
    const { done } = await runWorker({ task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 16 * MIB), mode: 'sector', verify: false, confirm: { targetDisk: 2 } }, deps)
    expect(done.ok).toBe(true)
    expect(calls.at(-1)).toBe('release 2 online=false readOnly=true')
  })

  it('refuses a file target: create-image runs only in the app (finding 3)', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks)
    const out = tmp.file('new.img')
    for (const target of [{ type: 'file', path: out, create: { overwrite: true } }, { type: 'file', path: s.tp }]) {
      const { done, exit } = await runWorker({ task: 'create-image', source: { type: 'file', path: s.sp }, target, mode: 'sector', verify: false }, deps)
      expect(done.error).toMatch(/only writes to disks/)
      expect(exit).toBe(1)
    }
    expect(calls).toEqual([])
    await expect(stat(out)).rejects.toThrow()
    expect((await readFile(s.tp)).every((x) => x === 0x77)).toBe(true)
  })

  it('refuses a job sent before the authOk proof, and a wrong proof (finding 3)', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks)
    const job = { task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 16 * MIB), mode: 'sector', verify: false, confirm: { targetDisk: 2 } }
    const early = await runWorker(job, deps, undefined, (proof) => Buffer.concat([encodeFrame({ job }), encodeFrame({ authOk: proof })]))
    expect(early.exit).toBe(1)
    expect(early.gotDone).toBe(false)
    expect(early.events).toEqual([])
    const wrong = await runWorker(job, deps, undefined, () => Buffer.concat([encodeFrame({ authOk: 'a'.repeat(64) }), encodeFrame({ job })]))
    expect(wrong.exit).toBe(1)
    expect(wrong.gotDone).toBe(false)
    const flipped = await runWorker(job, deps, undefined, (proof) => Buffer.concat([encodeFrame({ authOk: (proof[0] === '0' ? '1' : '0') + proof.slice(1) }), encodeFrame({ job })]))
    expect(flipped.exit).toBe(1)
    const notHex = await runWorker(job, deps, undefined, () => Buffer.concat([encodeFrame({ authOk: 12 }), encodeFrame({ job })]))
    expect(notHex.exit).toBe(1)
    expect(calls).toEqual([])
    expect((await readFile(s.tp)).every((x) => x === 0x77)).toBe(true)
  })

  it('ignores a second job', async () => {
    const s = await setup()
    const { deps } = fakeDeps(s.disks)
    const job = { task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 16 * MIB), mode: 'sector', verify: true, confirm: { targetDisk: 2 } }
    let second = false
    const { done, events } = await runWorker(job, deps, (m, send) => {
      if (!second && m.event === 'progress') {
        second = true
        send({ job })
      }
    })
    expect(done.ok).toBe(true)
    expect(events.some((e) => e.event === 'log' && /second job/.test(String(e.message)))).toBe(true)
  })

  it('rejects device paths disguised as image files', async () => {
    const s = await setup()
    const { deps } = fakeDeps(s.disks)
    const { done } = await runWorker({ task: 'create-image', source: { type: 'file', path: s.sp }, target: { type: 'file', path: '\\\\.\\PhysicalDrive0' }, mode: 'sector', verify: false }, deps)
    expect(done.error).toMatch(/not a device path/)
  })

  it('migrates with volumes read from a snapshot and leaves the new disk offline', async () => {
    const s = await setup(8 * MIB, 8 * MIB)
    // The "live" volume on disk 1 is partition 1; its snapshot has the same boot sector but different content.
    const pOff = 2048 * SS
    const pLen = 4096 * SS
    const shadow = noise(pLen, 42)
    s.src.copy(shadow, 0, pOff, pOff + 512)
    const shadowPath = tmp.file('shadow.img')
    await writeFile(shadowPath, shadow)
    const { deps, calls } = fakeDeps(s.disks, { shadows: { C: shadowPath } })
    const job = {
      task: 'migrate-os',
      source: disk(1, 8 * MIB),
      target: disk(2, 8 * MIB),
      mode: 'used',
      verify: true,
      keepOffline: true,
      snapshot: [{ letter: 'C', offset: pOff, size: pLen }],
      confirm: { targetDisk: 2 }
    }
    const { done } = await runWorker(job, deps)
    expect(done.error).toBeUndefined()
    expect(done.result!.targetOffline).toBe(true)
    const out = await readFile(s.tp)
    expect(out.subarray(pOff, pOff + pLen).equals(shadow)).toBe(true)
    expect(out.subarray(8192 * SS, 12288 * SS).equals(s.src.subarray(8192 * SS, 12288 * SS))).toBe(true)
    expect(calls).toEqual(['open 1', 'snapshot C', 'prepare 2 clear=true', 'write 2', 'delete snapshot {00000000-0000-0000-0000-000000000001}', 'release 2 online=false'])
  })

  it('refuses a snapshot that reads differently from the disk (BitLocker) and deletes it', async () => {
    const s = await setup(8 * MIB, 8 * MIB)
    const shadowPath = tmp.file('shadow.img')
    const shadow = noise(4096 * SS, 1)
    shadow.write('NTFS    ', 3, 'latin1')
    await writeFile(shadowPath, shadow)
    const { deps, calls } = fakeDeps(s.disks, { shadows: { C: shadowPath } })
    const job = { task: 'migrate-os', source: disk(1, 8 * MIB), target: disk(2, 8 * MIB), mode: 'used', verify: false, keepOffline: true, snapshot: [{ letter: 'C', offset: 2048 * SS, size: 4096 * SS }], confirm: { targetDisk: 2 } }
    const { done } = await runWorker(job, deps)
    expect(done.error).toMatch(/encrypted/)
    expect(calls).toEqual(['open 1', 'snapshot C', 'delete snapshot {00000000-0000-0000-0000-000000000001}'])
    expect((await readFile(s.tp)).every((x) => x === 0x77)).toBe(true)
  })
})

describe('partition targets are re-checked on the offline disk (finding 6)', () => {
  // Both disks are standardGpt: partition 1 is 1..3 MiB, partition 2 is 4..6 MiB.
  const range = { offset: 2048 * SS, length: 4096 * SS }
  const guid1 = gptGuidString(noise(16, 50))

  async function partSetup() {
    const sp = tmp.file('d1.img')
    const tp = tmp.file('d2.img')
    const src = standardGpt()
    await writeFile(sp, src)
    await writeFile(tp, standardGpt())
    return { src, tp, disks: { 1: { path: sp }, 2: { path: tp } } as Record<number, FakeDisk> }
  }
  const job = (target: object) => ({ task: 'clone-partition', source: disk(1, 8 * MIB, { range }), target: disk(2, 8 * MIB, target), mode: 'sector', verify: true, confirm: { targetDisk: 2 } })

  it('copies into the partition when the live table matches the plan', async () => {
    const s = await partSetup()
    const { deps, calls } = fakeDeps(s.disks)
    const { done } = await runWorker(job({ range, partGuid: guid1 }), deps)
    expect(done.error).toBeUndefined()
    expect(calls).toEqual(['open 1', `prepare 2 clear=false range=${range.offset}+${range.length}`, 'write 2', 'release 2 online=true'])
    const out = await readFile(s.tp)
    expect(out.subarray(range.offset, range.offset + range.length).equals(s.src.subarray(range.offset, range.offset + range.length))).toBe(true)
  })

  it('refuses a range that is no longer exactly one partition, before writing', async () => {
    const s = await partSetup()
    const before = await readFile(s.tp)
    const { deps, calls } = fakeDeps(s.disks)
    const { done } = await runWorker(job({ range: { offset: 3 * MIB, length: 2 * MIB } }), { ...deps, openDisk: async () => new BufferDevice(Buffer.alloc(8 * MIB)) })
    // The source range must have the same size; this is about the target, so it is the target error we expect.
    expect(done.error).toMatch(/not where it was planned/)
    expect(calls.at(-1)).toBe('release 2 online=true')
    expect((await readFile(s.tp)).equals(before)).toBe(true)
  })

  it('refuses a partition whose GPT GUID differs from the planned one', async () => {
    const s = await partSetup()
    const before = await readFile(s.tp)
    const { deps } = fakeDeps(s.disks)
    const { done } = await runWorker(job({ range, partGuid: '{11111111-2222-3333-4444-555555555555}' }), deps)
    expect(done.error).toMatch(/different GUID/)
    expect((await readFile(s.tp)).equals(before)).toBe(true)
  })
})

describe('jobs that write files run in the app', () => {
  it('creates an image file with a sidecar', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks)
    const out = tmp.file('new.img')
    const job = { task: 'create-image', source: { type: 'file', path: s.sp }, target: { type: 'file', path: out, create: { overwrite: false } }, mode: 'sector', verify: true, sidecar: { description: 'disk1', kind: 'image' } }
    const r = await runJob(job, deps, ctl())
    expect((await readFile(out)).equals(s.src)).toBe(true)
    expect((await readSidecar(out))!.sha256).toBe(r.sha256)
    expect(calls).toEqual([])
  })
})

describe('result judgement (finding 8)', () => {
  const ok: JobResult = { task: 'clone-disk', cancelled: false, mode: 'sector', scheme: 'gpt', sourceSize: 1, targetSize: 1, bytesCopied: 1, bytesSkipped: 0, verify: { chunks: 1, bytes: 1, mismatches: [] }, gpt: null, sha256: null, sidecarPath: null, imageCheck: null, targetOffline: false }
  it('a verify mismatch or an image hash mismatch is a failure, not "done"', () => {
    expect(judgeResult(ok)).toEqual({ state: 'done', error: null })
    expect(judgeResult({ ...ok, cancelled: true })).toEqual({ state: 'cancelled', error: null })
    expect(judgeResult({ ...ok, verify: { chunks: 1, bytes: 1, mismatches: [{ offset: 0, length: 1 }] } })).toMatchObject({ state: 'failed', error: expect.stringMatching(/Verification failed/) })
    expect(judgeResult({ ...ok, imageCheck: 'mismatch' })).toMatchObject({ state: 'failed', error: expect.stringMatching(/SHA-256/) })
  })
})

describe('app side of the worker pipe', () => {
  it('never sends the job when the user cancelled while the worker was starting (finding 2)', async () => {
    const [app, worker] = duplexPair()
    const seen: Buffer[] = []
    worker.on('data', (c: Buffer) => seen.push(c))
    const job = { task: 'clone-disk' } as unknown as CloneJob
    const w = driveWorker(app, job, { onProgress: () => {}, onLog: () => {}, isCancelled: () => true })
    await expect(w.done).rejects.toBeInstanceOf(CancelledBeforeStart)
    await new Promise((r) => setImmediate(r))
    expect(seen).toEqual([])
    expect(app.destroyed).toBe(true)
  })

  it('sends the job when not cancelled and resolves with the result', async () => {
    const [app, worker] = duplexPair()
    const dec = new FrameDecoder()
    worker.on('data', (c: Buffer) => {
      for (const f of dec.push(c)) if (f.msg.job) worker.write(encodeFrame({ event: 'done', ok: true, result: { cancelled: false } }))
    })
    const w = driveWorker(app, { task: 'clone-disk' } as unknown as CloneJob, { onProgress: () => {}, onLog: () => {}, isCancelled: () => false })
    await expect(w.done).resolves.toEqual({ cancelled: false })
  })
})

describe('one job at a time (finding 5)', () => {
  it('the gate is taken synchronously, so a second start during planning is refused', async () => {
    const gate = new JobGate()
    const start = async (planMs: number) => {
      const release = gate.enter()
      try {
        await new Promise((r) => setTimeout(r, planMs))
        return 'started'
      } finally {
        release()
      }
    }
    const results = await Promise.allSettled([start(20), start(0)])
    expect(results[0]).toEqual({ status: 'fulfilled', value: 'started' })
    expect(results[1]).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: 'A clone job is already running' }) })
    expect(gate.isBusy).toBe(false)
    const release = gate.enter()
    release()
    release()
    expect(gate.isBusy).toBe(false)
  })
})

describe('runCloneWorker', () => {
  it('exits with code 2 on bad arguments', () => {
    const codes: number[] = []
    runCloneWorker(['electron', '--drivekit-clone-worker', 'not-a-pipe', 'zz'], (c) => codes.push(c), fakeDeps({}).deps)
    runCloneWorker(['electron'], (c) => codes.push(c), fakeDeps({}).deps)
    expect(codes).toEqual([2, 2])
  })

  it('connects to the pipe, authenticates both ways, runs one job and exits 0', async () => {
    const s = await setup()
    const pipe = `\\\\.\\pipe\\drivekit-${randomBytes(12).toString('hex')}`
    const token = randomBytes(32).toString('hex')
    const server = createServer()
    await new Promise<void>((r) => server.listen(pipe, () => r()))
    const msgs: Msg[] = []
    const { deps } = fakeDeps(s.disks)
    server.on('connection', (sock) => {
      const dec = new FrameDecoder()
      sock.on('data', (c: Buffer) => {
        for (const f of dec.push(c)) {
          msgs.push(f.msg)
          if (msgs.length === 1) {
            sock.write(encodeFrame({ authOk: authProof(token, String(f.msg.nonce)) }))
            sock.write(encodeFrame({ job: { task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 16 * MIB), mode: 'sector', verify: true, confirm: { targetDisk: 2 } } }))
          }
        }
      })
    })
    const code = await new Promise<number>((resolve) => runCloneWorker(['electron', 'app', '--drivekit-clone-worker', pipe, token], resolve, deps))
    server.close()
    expect(code).toBe(0)
    expect(msgs[0]).toMatchObject({ auth: token })
    expect(String(msgs[0]!.nonce)).toMatch(/^[0-9a-f]{64}$/)
    expect(msgs.find((m) => m.event === 'done')).toMatchObject({ ok: true })
    expect((await readFile(s.tp)).subarray(MIB, 6 * MIB).equals(s.src.subarray(MIB, 6 * MIB))).toBe(true)
  })
})

// Keeps CloneJob in sync with what the tests send.
const _typecheck: CloneJob = { task: 'clone-disk', source: { type: 'disk', disk: 1, size: 1, sectorSize: 512, id: ident(1) }, target: { type: 'file', path: 'C:\\x.img' }, mode: 'sector', verify: false, fixGpt: true }
void _typecheck
