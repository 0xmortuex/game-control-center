// NAS & RAID module: assembles RAID arrays from member disk images, browses ext volumes on them,
// copies files out and exports the assembled array as a raw image. Member images are only read.

import { dialog, shell } from 'electron'
import { resolve } from 'node:path'
import { CachedReader, isRawDevicePath, openDevice, type BlockDevice } from '../../../engine/device'
import { readLogical } from '../../../engine/extents'
import { RaidDevice, validateConfig, type RaidConfig } from '../../../engine/raid/array'
import { detectArrays, probeMember, type MemberProbe } from '../../../engine/raid/detect'
import { collectFiles, ExtVolume } from '../../../engine/raid/ext'
import { exportImage } from '../../../engine/raid/export'
import { openArrayVolumes, type ArraySummary } from '../../../engine/raid/probe'
import { categoryOf, extOf, type FoundFile } from '../../../shared/types'
import { PickedPaths } from '../../picked'
import { recoverFiles } from '../../recover'
import type { ModuleContext } from '../types'

interface Member {
  path: string
  dev: BlockDevice
  probe: MemberProbe
}

interface Assembled {
  dev: RaidDevice
  config: RaidConfig
  summary: ArraySummary
  /** Volume index -> partition slice or LVM logical volume. */
  devices: Map<number, BlockDevice>
  ext: Map<number, { slice: BlockDevice; vol: ExtVolume }>
}

const MAX_MEMBERS = 16

function int(v: unknown, name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`)
  return v
}

function str(v: unknown, name: string, max = 4096): string {
  if (typeof v !== 'string' || v === '' || v.length > max) throw new Error(`Invalid ${name}`)
  return v
}

export function register(ctx: ModuleContext): void {
  const members: Member[] = []
  let assembled: Assembled | null = null
  let job: AbortController | null = null
  const savedFolders = new Set<string>()
  // Output folders and export files must come from this module's own dialogs, never from window strings.
  const pickedFolders = new PickedPaths()
  const pickedExports = new PickedPaths()

  const memberView = () =>
    members.map((m, index) => ({
      index,
      path: m.path,
      size: m.dev.size,
      md: m.probe.md.map((s) => ({ version: s.version, name: s.name, uuid: s.uuid, level: s.level, role: s.role, raidDisks: s.raidDisks, partition: s.partition, dataOffset: s.dataOffset, checksumOk: s.checksumOk }))
    }))

  const progress = (op: string) => {
    let last = 0
    return (done: number, total: number, extra?: Record<string, unknown>) => {
      const now = Date.now()
      // Throttled: an export of a large array would otherwise send millions of events.
      if (done < total && now - last < 200) return
      last = now
      ctx.send('raid-progress', { op, done, total, ...extra })
    }
  }

  /** Runs one long job at a time so cancel always means the job the user sees. */
  const runJob = async <T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (job) throw new Error('Another RAID task is still running. Wait for it or cancel it first.')
    const ac = new AbortController()
    job = ac
    try {
      return await fn(ac.signal)
    } finally {
      job = null
    }
  }

  const needArray = (): Assembled => {
    if (!assembled) throw new Error('Assemble the array first')
    return assembled
  }

  const extVolume = async (index: unknown) => {
    const a = needArray()
    const i = int(index, 'volume number', 1, 1024)
    const cached = a.ext.get(i)
    if (cached) return cached
    const v = a.summary.volumes.find((x) => x.index === i)
    if (!v) throw new Error(`Volume ${i} does not exist`)
    if (!v.browsable) throw new Error(v.notes[0] ?? 'This volume cannot be browsed')
    const slice = a.devices.get(i)
    if (!slice) throw new Error(`Volume ${i} cannot be read`)
    const entry = { slice, vol: await ExtVolume.open(new CachedReader(slice, 256 * 1024, 64)) }
    a.ext.set(i, entry)
    return entry
  }

  const dropArray = () => {
    assembled = null
  }

  ctx.handle('raid:members', () => memberView())

  ctx.handle('raid:add-members', async () => {
    const win = ctx.window()
    const opts = {
      title: 'Add RAID member images',
      properties: ['openFile', 'multiSelections'] as ('openFile' | 'multiSelections')[],
      filters: [
        { name: 'Disk images', extensions: ['img', 'dd', 'raw', 'bin', '001', 'ima'] },
        { name: 'All files', extensions: ['*'] }
      ]
    }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled) return memberView()
    for (const p of r.filePaths) {
      // Images only: raw member drives should be imaged first (Clone module), so nothing touches them twice.
      if (isRawDevicePath(p)) throw new Error('Add disk image files. Image each member drive first with Clone & Migrate.')
      if (members.some((m) => resolve(m.path).toLowerCase() === resolve(p).toLowerCase())) throw new Error(`${p} is already added`)
      if (members.length >= MAX_MEMBERS) throw new Error(`At most ${MAX_MEMBERS} members are supported`)
      const dev = await openDevice(p)
      try {
        members.push({ path: p, dev, probe: await probeMember(dev, members.length) })
      } catch (e) {
        await dev.close()
        throw e
      }
    }
    dropArray()
    return memberView()
  })

  ctx.handle('raid:remove-member', async (index) => {
    if (job) throw new Error('Wait for the running task to finish first')
    const i = int(index, 'member number', 0, members.length - 1)
    const [m] = members.splice(i, 1)
    await m!.dev.close()
    // Member numbers shift, so re-probe to keep each probe's index right.
    for (let j = 0; j < members.length; j++) members[j]!.probe = { ...members[j]!.probe, index: j }
    dropArray()
    return memberView()
  })

  ctx.handle('raid:detect', (raw) =>
    runJob(async (signal) => {
      if (!members.length) throw new Error('Add the member images first')
      const o = (raw ?? {}) as { missing?: unknown; extraOffset?: unknown }
      const missing = o.missing === undefined ? 0 : int(o.missing, 'missing members', 0, 1)
      const extraOffsets = o.extraOffset === undefined || o.extraOffset === null ? [] : [int(o.extraOffset, 'data offset', 0)]
      if (extraOffsets.some((x) => x % 512 !== 0)) throw new Error('The data offset must be a multiple of 512 bytes')
      const report = progress('detect')
      return detectArrays(
        members.map((m) => m.dev),
        { missing, extraOffsets, signal, onProgress: (d, t) => report(d, t) }
      )
    })
  )

  ctx.handle('raid:assemble', async (raw) => {
    if (job) throw new Error('Wait for the running task to finish first')
    if (!members.length) throw new Error('Add the member images first')
    const config = validateConfig(raw, members.map((m) => m.dev.size))
    const dev = new RaidDevice(
      members.map((m) => m.dev),
      config
    )
    if (dev.size === 0) throw new Error('These parameters give an empty array (members smaller than one chunk?)')
    const { summary, devices } = await openArrayVolumes(dev)
    assembled = { dev, config, summary, devices, ext: new Map() }
    return summary
  })

  ctx.handle('raid:list-dir', async (index, path) => {
    const { vol } = await extVolume(index)
    return vol.listDir(str(path, 'folder path'))
  })

  ctx.handle('raid:pick-folder', async () => {
    const win = ctx.window()
    const opts = { title: 'Choose where to save the files', properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[] }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    const dir = r.canceled ? null : (r.filePaths[0] ?? null)
    if (dir) pickedFolders.add(dir)
    return dir
  })

  ctx.handle('raid:recover', (index, rawPaths, rawDir) =>
    runJob(async (signal) => {
      const dir = pickedFolders.assert(rawDir, 'output folder')
      if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > 100000) throw new Error('Select files or folders to recover')
      const paths = rawPaths.map((p) => str(p, 'file path'))
      const { slice, vol } = await extVolume(index)
      const { files, skipped } = await collectFiles(vol, paths, 200000, signal)
      const found: FoundFile[] = files.map((f, id) => {
        const ext = extOf(f.name)
        return {
          id,
          // FoundFile has no 'ext' origin in the shared types; recoverFiles does not look at origin.
          origin: 'ext',
          status: 'existing',
          name: f.name,
          dir: f.dir,
          ext,
          category: categoryOf(ext),
          size: f.size,
          mtime: f.mtime,
          quality: 'good',
          extents: f.extents,
          inline: f.inline?.toString('base64')
        }
      })
      const report = progress('recover')
      const res = await recoverFiles(found, dir, (f, off, len) => readLogical(slice, f.extents, off, len), (d, t, bytes) => report(d, t, { bytes }), signal)
      if (res.recovered > 0) savedFolders.add(resolve(res.folder))
      return { ...res, skipped, cancelled: signal.aborted }
    })
  )

  ctx.handle('raid:pick-export', async () => {
    const win = ctx.window()
    const opts = { title: 'Save the assembled array as an image', defaultPath: 'raid-array.img', filters: [{ name: 'Disk image', extensions: ['img'] }] }
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    const out = r.canceled ? null : (r.filePath ?? null)
    if (out) pickedExports.add(out)
    return out
  })

  ctx.handle('raid:export', (rawPath, rawVolume) =>
    runJob(async (signal) => {
      const a = needArray()
      // Exact match only: PickedPaths.add records files, not folders.
      const out = pickedExports.assert(rawPath, 'image file')
      // No volume: the whole array. A volume: one partition or LVM logical volume of it.
      let source: BlockDevice = a.dev
      if (rawVolume !== undefined && rawVolume !== null) {
        const i = int(rawVolume, 'volume number', 1, 1024)
        const dev = a.devices.get(i)
        if (!dev) throw new Error(`Volume ${i} cannot be exported: ${a.summary.volumes.find((v) => v.index === i)?.notes.join(' ') ?? 'it does not exist'}`)
        source = dev
      }
      const report = progress('export')
      const res = await exportImage(
        source,
        out,
        members.map((m) => m.path),
        (d, t) => report(d, t),
        signal
      )
      return res
    })
  )

  ctx.handle('raid:cancel', () => {
    job?.abort()
  })

  ctx.handle('raid:open-folder', async (dir) => {
    // Only folders this module just saved into can be opened.
    if (typeof dir !== 'string' || !savedFolders.has(resolve(dir))) throw new Error('Not a folder DriveKit saved into')
    const err = await shell.openPath(dir)
    if (err) throw new Error(err)
  })
}
