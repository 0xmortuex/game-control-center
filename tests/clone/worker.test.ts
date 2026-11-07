import { randomBytes } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { duplexPair } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkGpt } from '../../src/engine/clone/gpt'
import { readSidecar } from '../../src/engine/clone/image'
import { openWritable } from '../../src/engine/clone/writable'
import { BufferDevice, openDevice } from '../../src/engine/device'
import { readLayout } from '../../src/engine/partitions'
import type { CloneJob } from '../../src/main/modules/clone/protocol'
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
}

/** Disk operations backed by image files; records every call so tests can check the order. */
function fakeDeps(disks: Record<number, FakeDisk>, o: { diskOfPath?: (p: string) => number | null; shadows?: Record<string, string>; failPrepare?: boolean } = {}) {
  const calls: string[] = []
  const deps: JobDeps = {
    async diskInfo(n) {
      const d = disks[n]
      if (!d) throw new Error(`no disk ${n}`)
      const size = d.size ?? (await stat(d.path)).size
      return { number: n, name: `Fake ${n}`, size, sectorSize: SS, isSystem: d.isSystem === true, isBoot: d.isSystem === true, isOffline: false, partitionStyle: 'GPT' }
    },
    diskOfPath: async (p) => o.diskOfPath?.(p) ?? null,
    async prepareTarget(n, { clear }) {
      calls.push(`prepare ${n} clear=${clear}`)
      if (o.failPrepare) throw new Error('Set-Disk failed')
    },
    async releaseTarget(n, { online }) {
      calls.push(`release ${n} online=${online}`)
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

async function runWorker(job: unknown, deps: JobDeps, onEvent?: (m: Msg, send: (x: object) => void) => void) {
  const [app, worker] = duplexPair()
  const code = serveCloneJob(worker, deps)
  const dec = new FrameDecoder()
  const events: Msg[] = []
  const ended = new Promise<void>((r) => app.once('end', () => r()))
  app.on('data', (c: Buffer) => {
    for (const f of dec.push(c)) {
      events.push(f.msg)
      onEvent?.(f.msg, (x) => app.write(encodeFrame(x)))
    }
  })
  app.write(encodeFrame({ job }))
  const exit = await code
  await ended
  app.end()
  const done = events.find((e) => e.event === 'done') as { ok: boolean; result?: Record<string, unknown>; error?: string }
  return { exit, events, done }
}

const disk = (n: number, size: number, extra: object = {}) => ({ type: 'disk', disk: n, size, sectorSize: SS, ...extra })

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

  it('reports a failed prepare and still runs the release step', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks, { failPrepare: true })
    const { done } = await runWorker({ task: 'clone-disk', source: disk(1, 8 * MIB), target: disk(2, 16 * MIB), mode: 'sector', verify: false, confirm: { targetDisk: 2 } }, deps)
    expect(done.error).toMatch(/Set-Disk failed/)
    expect(calls).toEqual(['open 1', 'prepare 2 clear=true', 'release 2 online=true'])
    expect((await readFile(s.tp)).every((x) => x === 0x77)).toBe(true)
  })

  it('creates an image file with a sidecar and ignores a second job', async () => {
    const s = await setup()
    const { deps, calls } = fakeDeps(s.disks)
    const out = tmp.file('new.img')
    const job = { task: 'create-image', source: { type: 'file', path: s.sp }, target: { type: 'file', path: out, create: { overwrite: false } }, mode: 'sector', verify: true, sidecar: { description: 'disk1', kind: 'image' } }
    let second = false
    const { done, events } = await runWorker(job, deps, (m, send) => {
      if (!second && m.event === 'progress') {
        second = true
        send({ job })
      }
    })
    expect(done.ok).toBe(true)
    expect(events.some((e) => e.event === 'log' && /second job/.test(String(e.message)))).toBe(true)
    expect((await readFile(out)).equals(s.src)).toBe(true)
    expect((await readSidecar(out))!.sha256).toBe(done.result!.sha256)
    expect(calls).toEqual([])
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

describe('runCloneWorker', () => {
  it('exits with code 2 on bad arguments', () => {
    const codes: number[] = []
    runCloneWorker(['electron', '--drivekit-clone-worker', 'not-a-pipe', 'zz'], (c) => codes.push(c), fakeDeps({}).deps)
    runCloneWorker(['electron'], (c) => codes.push(c), fakeDeps({}).deps)
    expect(codes).toEqual([2, 2])
  })

  it('connects to the pipe, authenticates first, runs one job and exits 0', async () => {
    const s = await setup()
    const pipe = `\\\\.\\pipe\\drivekit-${randomBytes(12).toString('hex')}`
    const token = randomBytes(32).toString('hex')
    const out = tmp.file('copy.img')
    const server = createServer()
    await new Promise<void>((r) => server.listen(pipe, () => r()))
    const msgs: Msg[] = []
    server.on('connection', (sock) => {
      const dec = new FrameDecoder()
      sock.on('data', (c: Buffer) => {
        for (const f of dec.push(c)) {
          msgs.push(f.msg)
          if (msgs.length === 1) sock.write(encodeFrame({ job: { task: 'create-image', source: { type: 'file', path: s.sp }, target: { type: 'file', path: out, create: { overwrite: false } }, mode: 'sector', verify: true } }))
        }
      })
    })
    const code = await new Promise<number>((resolve) => runCloneWorker(['electron', 'app', '--drivekit-clone-worker', pipe, token], resolve, fakeDeps({}).deps))
    server.close()
    expect(code).toBe(0)
    expect(msgs[0]).toEqual({ auth: token })
    expect(msgs.find((m) => m.event === 'done')).toMatchObject({ ok: true })
    expect((await readFile(out)).equals(s.src)).toBe(true)
  })
})

// Keeps CloneJob in sync with what the tests send.
const _typecheck: CloneJob = { task: 'clone-disk', source: { type: 'disk', disk: 1, size: 1, sectorSize: 512 }, target: { type: 'file', path: 'C:\\x.img' }, mode: 'sector', verify: false, fixGpt: true }
void _typecheck
