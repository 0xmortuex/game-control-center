// The elevated partition mover (src/main/modules/partitions/mover.ts), run on disk IMAGE FILES in a
// temp folder. No real disk is involved: openDisk is replaced by a function that opens an image.

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openWritable } from '../../src/engine/clone/writable'
import { MoveError, startMove } from '../../src/engine/partitions-ops/move'
import { journalSize } from '../../src/engine/partitions-ops/move-journal'
import {
  attachInterruptedMoves,
  journalKey,
  journalPath,
  MOVE_JOB_RE,
  moveWorkerMain,
  parseMoveJob,
  readInterruptedMoves,
  runMoveJob,
  type MoveJob,
  type MoverDeps
} from '../../src/main/modules/partitions/mover'
import { tempDir } from '../clone/fixtures'
import { fixture, uniqueIdOf } from './fixture'
import { cleanMove, DISK, expectMoved, gptImage, MIB, specOf } from './move-fixtures'
import { SimDevice, World } from './move-sim'

const CHUNK = 256 * 1024
const UID = 'SCSI\\DISK&VEN_IMG&PROD_1\\4&1&0&000100'
const GUID = '01234567-89ab-cdef-0123-456789abcdef'

let tmp: Awaited<ReturnType<typeof tempDir>>
beforeEach(async () => {
  tmp = await tempDir()
})
afterEach(async () => {
  await tmp.cleanup()
})

const exists = (p: string) => stat(p).then(
  () => true,
  (e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return false
    throw e
  }
)

/** deps whose "physical disk 3" is the image file. */
function imageDeps(path: string): MoverDeps & { opened: unknown[][] } {
  const opened: unknown[][] = []
  return {
    opened,
    openDisk: async (n, size, sectorSize) => {
      opened.push([n, size, sectorSize])
      return openWritable(path, { sectorSize })
    }
  }
}

function jobFor(mode: 'start' | 'resume', spec: ReturnType<typeof specOf> | null): MoveJob {
  return { mode, disk: { number: 3, uniqueId: UID, size: DISK, sectorSize: 512 }, spec }
}

/** The JSON Invoke-DkMove writes (Set-Content -Encoding UTF8 adds a BOM). */
function jobJson(mode: 'start' | 'resume', spec: ReturnType<typeof specOf> | null): string {
  return `\ufeff${JSON.stringify({
    version: 1,
    mode,
    disk: { number: 3, uniqueId: UID, size: DISK, sectorSize: 512, guid: spec?.diskGuid ?? '', signature: '' },
    style: 'GPT',
    partGuid: spec?.partGuid ?? '',
    from: spec?.from ?? 0,
    to: spec?.to ?? 0,
    length: spec?.length ?? 0
  })}`
}

describe('job file', () => {
  it('only accepts move-<guid>.json directly in a DriveKit run folder', () => {
    expect(MOVE_JOB_RE.test(`C:\\ProgramData\\DriveKit\\run-0123456789abcdef\\move-${GUID}.json`)).toBe(true)
    expect(MOVE_JOB_RE.test(`D:\\Data Store\\DriveKit\\run-0123456789abcdef\\move-${GUID}.json`)).toBe(true)
    for (const bad of [
      `C:\\ProgramData\\DriveKit\\run-0123456789abcdef\\move-${GUID}.json.txt`,
      `C:\\ProgramData\\DriveKit\\run-0123\\move-${GUID}.json`,
      `C:\\ProgramData\\DriveKit\\run-0123456789abcdef\\sub\\move-${GUID}.json`,
      `C:\\ProgramData\\DriveKit\\run-0123456789abcdef\\move-x.json`,
      `\\\\server\\share\\DriveKit\\run-0123456789abcdef\\move-${GUID}.json`,
      `C:\\ProgramData\\DriveKit\\run-0123456789abcdef\\..\\move-${GUID}.json`,
      `C:\\Users\\me\\..\\..\\ProgramData\\DriveKit\\run-0123456789abcdef\\move-${GUID}.json`,
      ''
    ])
      expect(MOVE_JOB_RE.test(bad), bad).toBe(false)
  })

  it('parses what Invoke-DkMove writes and refuses anything else', () => {
    const spec = specOf('GPT', gptImage(), 1, 5 * MIB)
    expect(parseMoveJob(jobJson('start', spec).slice(1))).toEqual(jobFor('start', spec))
    expect(parseMoveJob(jobJson('resume', null).slice(1))).toEqual(jobFor('resume', null))
    const base = JSON.parse(jobJson('start', spec).slice(1)) as Record<string, unknown>
    const bad = (patch: Record<string, unknown>, re: RegExp) => {
      const err = (() => {
        try {
          parseMoveJob(JSON.stringify({ ...base, ...patch }))
          return null
        } catch (e) {
          return e
        }
      })()
      expect(err).toBeInstanceOf(MoveError)
      expect((err as MoveError).touched).toBe(false)
      expect((err as Error).message).toMatch(re)
    }
    bad({ version: 2 }, /version/)
    bad({ mode: 'erase' }, /mode/)
    bad({ style: 'APM' }, /style/)
    bad({ from: -1 }, /From/)
    bad({ to: 1.5 }, /To/)
    bad({ partGuid: '{nope}' }, /partition GUID/)
    bad({ disk: { ...(base.disk as object), uniqueId: 'a\nb' } }, /unique id/)
    bad({ disk: { ...(base.disk as object), number: 1000 } }, /disk number/)
    bad({ from: 0, to: 0, length: 0 }, /new move needs offsets/)
    expect(() => parseMoveJob('{')).toThrow(/not JSON/)
  })

  it('keys journals by the disk UniqueId', () => {
    expect(journalKey(UID)).toMatch(/^[0-9a-f]{32}$/)
    expect(journalKey(UID)).toBe(journalKey(UID))
    expect(journalKey(UID)).not.toBe(journalKey(`${UID}x`))
    expect(journalPath('C:\\j', UID)).toBe(`C:\\j\\disk-${journalKey(UID)}.journal`)
  })
})

describe('runMoveJob on image files', () => {
  it('moves the partition and removes the journal', async () => {
    const img = gptImage()
    const disk = tmp.file('disk.img')
    await writeFile(disk, img)
    const spec = specOf('GPT', img, 1, 5 * MIB)
    const deps = imageDeps(disk)
    const progress: string[] = []
    expect(await runMoveJob(jobFor('start', spec), tmp.dir, deps, { chunkSize: CHUNK, onProgress: (p) => progress.push(p.stage) })).toEqual({ moved: true })
    expect(deps.opened).toEqual([[3, DISK, 512]])
    await expectMoved(img, await readFile(disk), spec)
    expect(await exists(journalPath(tmp.dir, UID))).toBe(false)
    expect(progress).toContain('copy')
    expect(progress.at(-1)).toBe('done')
  })

  it('refuses to start while another move on the disk waits to be resumed, and keeps that journal', async () => {
    const img = gptImage()
    const disk = tmp.file('disk.img')
    await writeFile(disk, img)
    await writeFile(journalPath(tmp.dir, UID), Buffer.from('other move'))
    const err = await runMoveJob(jobFor('start', specOf('GPT', img, 1, 5 * MIB)), tmp.dir, imageDeps(disk), { chunkSize: CHUNK }).then(
      () => null,
      (e: unknown) => e
    )
    expect(err).toBeInstanceOf(MoveError)
    expect((err as MoveError).message).toMatch(/already has an interrupted partition move/)
    expect((err as MoveError).touched).toBe(false)
    expect(await readFile(journalPath(tmp.dir, UID), 'utf8')).toBe('other move')
    expect((await readFile(disk)).equals(img)).toBe(true)
  })

  it('removes the unused journal when the move is refused before writing', async () => {
    const img = gptImage()
    img.write('-FVE-FS-', 16384 * 512 + 3, 'latin1')
    const disk = tmp.file('disk.img')
    await writeFile(disk, img)
    const err = await runMoveJob(jobFor('start', specOf('GPT', img, 1, 5 * MIB)), tmp.dir, imageDeps(disk), { chunkSize: CHUNK }).then(
      () => null,
      (e: unknown) => e
    )
    expect((err as MoveError).message).toMatch(/BitLocker/)
    expect((err as MoveError).touched).toBe(false)
    expect(await exists(journalPath(tmp.dir, UID))).toBe(false)
    expect((await readFile(disk)).equals(img)).toBe(true)
  })

  it('resumes after a crash from the files left behind, bit-identical to an uninterrupted move', async () => {
    const img = gptImage()
    const spec = specOf('GPT', img, 1, 7 * MIB)
    const ref = await cleanMove(img, spec, CHUNK)
    for (const at of [6, 17, ref.ops - 3]) {
      const w = new World(at, true)
      const d = new SimDevice(w, img)
      const j = new SimDevice(w, Buffer.alloc(journalSize(CHUNK)))
      await expect(startMove(d, j, spec, { chunkSize: CHUNK })).rejects.toThrow(MoveError)
      const disk = tmp.file(`disk-${at}.img`)
      await writeFile(disk, d.reboot('drop'))
      await writeFile(journalPath(tmp.dir, UID), j.reboot('drop'))
      expect(await runMoveJob(jobFor('resume', spec), tmp.dir, imageDeps(disk))).toEqual({ moved: true })
      expect((await readFile(disk)).equals(ref.disk)).toBe(true)
      expect(await exists(journalPath(tmp.dir, UID))).toBe(false)
    }
  })

  it('clears a journal whose move never started, without writing the disk', async () => {
    const img = gptImage()
    const disk = tmp.file('disk.img')
    await writeFile(disk, img)
    await writeFile(journalPath(tmp.dir, UID), Buffer.alloc(journalSize(CHUNK)))
    expect(await runMoveJob(jobFor('resume', null), tmp.dir, imageDeps(disk))).toEqual({ moved: false })
    expect((await readFile(disk)).equals(img)).toBe(true)
    expect(await exists(journalPath(tmp.dir, UID))).toBe(false)
  })

  it('counts every failed resume as touched', async () => {
    const disk = tmp.file('disk.img')
    await writeFile(disk, gptImage())
    const err = await runMoveJob(jobFor('resume', null), tmp.dir, imageDeps(disk)).then(
      () => null,
      (e: unknown) => e
    )
    expect((err as MoveError).message).toMatch(/Could not open the move journal/)
    expect((err as MoveError).touched).toBe(true)
  })
})

describe('moveWorkerMain', () => {
  it('reads the job, moves, and writes the result and progress files', async () => {
    const img = gptImage()
    const disk = tmp.file('disk.img')
    await writeFile(disk, img)
    const run = join(tmp.dir, 'run-0123456789abcdef')
    await mkdir(run)
    await mkdir(join(tmp.dir, 'moves'))
    const spec = specOf('GPT', img, 1, 5 * MIB)
    const job = join(run, `move-${GUID}.json`)
    await writeFile(job, jobJson('start', spec), 'utf8')
    expect(await moveWorkerMain(job, imageDeps(disk), { chunkSize: CHUNK })).toBe(0)
    expect(JSON.parse(await readFile(join(run, `move-${GUID}.result.json`), 'utf8'))).toEqual({ ok: true, touched: true, moved: true })
    expect(JSON.parse(await readFile(join(run, `move-${GUID}.progress.json`), 'utf8'))).toMatchObject({ stage: 'done' })
    await expectMoved(img, await readFile(disk), spec)
  })

  it('reports a refused job as not touched so the script can bring the disk back online', async () => {
    const run = join(tmp.dir, 'run-0123456789abcdef')
    await mkdir(run)
    const job = join(run, `move-${GUID}.json`)
    await writeFile(job, '{"version":1}', 'utf8')
    expect(await moveWorkerMain(job, imageDeps(tmp.file('none.img')))).toBe(1)
    const r = JSON.parse(await readFile(join(run, `move-${GUID}.result.json`), 'utf8')) as Record<string, unknown>
    expect(r).toMatchObject({ ok: false, touched: false, moved: false })
    expect(r.error).toMatch(/invalid/)
  })
})

describe('interrupted moves in the app', () => {
  it('finds journals, summarizes them and attaches them to the right disk', async () => {
    const img = gptImage()
    const spec = specOf('GPT', img, 1, 7 * MIB)
    // Op 14 is the flush of chunk 2's record: with the unflushed write lost, chunk 1 is the newest record.
    const w = new World(14)
    const j = new SimDevice(w, Buffer.alloc(journalSize(CHUNK)))
    await expect(startMove(new SimDevice(w, img), j, spec, { chunkSize: CHUNK })).rejects.toThrow(MoveError)
    // Disk 1 of the fixture has an interrupted move; another journal belongs to no connected disk.
    await writeFile(journalPath(tmp.dir, uniqueIdOf(1)), j.reboot('drop'))
    await writeFile(join(tmp.dir, `disk-${'f'.repeat(32)}.journal`), Buffer.from('short'))
    await writeFile(join(tmp.dir, 'notes.txt'), 'ignored')
    const moves = await readInterruptedMoves(tmp.dir)
    expect(moves.size).toBe(2)
    expect(moves.get(journalKey(uniqueIdOf(1)))).toMatchObject({ kind: 'started', from: spec.from, to: spec.to, length: spec.length, partGuid: spec.partGuid, stage: 'copy', chunksDone: 1, chunks: 8 })
    expect(moves.get('f'.repeat(32))).toMatchObject({ kind: 'unreadable' })
    const state = fixture()
    const notes = attachInterruptedMoves(state, moves)
    expect(state.disks.find((d) => d.number === 1)!.interruptedMove).toMatchObject({ kind: 'started' })
    expect(state.disks.filter((d) => d.interruptedMove)).toHaveLength(1)
    expect(notes.join('\n')).toMatch(/disk 1 was interrupted/)
    expect(notes.join('\n')).toMatch(/belongs to a disk that is not connected/)
  })

  it('treats a missing journal folder as no interrupted moves', async () => {
    expect((await readInterruptedMoves(join(tmp.dir, 'nope'))).size).toBe(0)
  })
})
