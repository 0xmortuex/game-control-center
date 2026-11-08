// Opens the disk or partition of a disk image set for reading. Raw disks are read the way Clone's
// "Create image" reads them: through the elevated read-only scan helper (or directly when DriveKit
// itself runs as administrator). Nothing here can write to a disk.
//
// Before anything is read the disk must still be the one the set was made for (Get-Disk UniqueId,
// size and sector size) and the partition must still be where it was. On the disk Windows runs
// from, every lettered NTFS/ReFS volume inside the imaged range is read from a Volume Shadow Copy
// snapshot (like Clone's OS migration), so files are consistent; the rest comes from the disk.

import type { BackupSetConfig, ImageSourceInfo, OpenedImageSource } from '../../../engine/backup'
import { OverlayDevice, type Overlay } from '../../../engine/clone/overlay'
import { openDevice, SliceDevice, type BlockDevice } from '../../../engine/device'
import { launchHelper } from '../../launcher'
import { listDisks, type WinDisk } from '../../windisks'
import type { DiskFacts } from '../clone/protocol'
import { openRemoteDisk, RemoteDevice } from '../clone/remote'
import { diskIdentities, physicalDrivePath, windowsDeps } from '../clone/winops'

/** A raw disk opened read-only, able to read volumes from shadow copies. */
export interface DiskReader {
  disk: BlockDevice
  /** Creates a snapshot of a volume and opens it; release() deletes the snapshot (close the device first). */
  snapshot(letter: string, size: number, sectorSize: number): Promise<{ dev: BlockDevice; release(): Promise<void> }>
  close(): Promise<void>
}

export interface SourceDeps {
  listDisks(): Promise<WinDisk[]>
  identities(): Promise<Map<number, DiskFacts>>
  /** Disk number holding a path, or null for a network share (winops diskOfPath). */
  diskOfPath(path: string): Promise<number | null>
  connect(path: string, size: number, sectorSize: number): Promise<DiskReader>
}

const SNAPSHOT_FS = /^(NTFS|ReFS)$/i

/** Runs every step, then throws the first failure with the others appended. */
async function releaseAll(steps: (() => Promise<void>)[], primary?: unknown): Promise<void> {
  const errors: string[] = []
  for (const s of steps) {
    try {
      await s()
    } catch (e) {
      errors.push((e as Error).message)
    }
  }
  if (primary !== undefined) {
    if (errors.length) throw new Error(`${(primary as Error).message} (and while releasing the disk: ${errors.join('; ')})`)
    throw primary
  }
  if (errors.length) throw new Error(`Releasing the disk failed: ${errors.join('; ')}`)
}

export async function openImageSource(cfg: BackupSetConfig, deps: SourceDeps): Promise<OpenedImageSource> {
  const spec = cfg.image
  if (cfg.kind !== 'image' || !spec) throw new Error(`"${cfg.name}" is not a disk image set`)
  const d = (await deps.listDisks()).find((x) => x.number === spec.disk)
  if (!d) throw new Error(`Disk ${spec.disk} is not connected. Connect the disk this set backs up (${spec.description}).`)
  const facts = (await deps.identities()).get(d.number)
  if (!facts || facts.identity.uniqueId !== spec.uniqueId || facts.size !== d.size || facts.sectorSize !== d.sectorSize) {
    throw new Error(`Disk ${d.number} is not the disk this set backs up (${spec.description}): its ID, size or sector size is different. Disk numbers can change when disks are added; make a new set for this disk.`)
  }
  let offset = 0
  let length = d.size
  if (spec.partition !== null) {
    const p = d.partitions.find((x) => x.number === spec.partition)
    const fp = facts.partitions.find((x) => x.number === spec.partition)
    if (!p || !fp || fp.offset !== p.offset || fp.size !== p.size) throw new Error(`Partition ${spec.partition} on disk ${d.number} is missing or changed while it was checked. Try again.`)
    offset = p.offset
    length = p.size
  }
  if ((await deps.diskOfPath(cfg.destination)) === d.number) {
    throw new Error(`The destination ${cfg.destination} is on disk ${d.number}, the disk being imaged. Keep image backups on a different disk.`)
  }
  const volumes =
    d.isSystem || d.isBoot
      ? d.partitions.filter((p) => p.letter && p.fileSystem && SNAPSHOT_FS.test(p.fileSystem) && p.offset >= offset && p.offset + p.size <= offset + length)
      : []

  const reader = await deps.connect(physicalDrivePath(d.number), d.size, d.sectorSize)
  const overlays: Overlay[] = []
  const releases: (() => Promise<void>)[] = []
  const closeSteps = () => [...overlays.map((o) => () => o.dev.close()), ...[...releases].reverse(), () => reader.close()]
  try {
    for (const v of volumes) {
      const s = await reader.snapshot(v.letter!, v.size, d.sectorSize)
      releases.push(s.release)
      overlays.push({ offset: v.offset, dev: s.dev })
      // A BitLocker volume reads decrypted through the snapshot but encrypted on the disk; mixing
      // them would make an image that cannot be used. Same check as Clone's OS migration.
      const raw = await reader.disk.read(v.offset, 512)
      const shadow = await s.dev.read(0, 512)
      if (!raw.subarray(3, 11).equals(shadow.subarray(3, 11))) {
        throw new Error(`Volume ${v.letter}: looks encrypted (BitLocker?). Suspend BitLocker before imaging the Windows disk.`)
      }
    }
  } catch (e) {
    // Throws e (with any release failures appended).
    await releaseAll(closeSteps(), e)
    throw e
  }
  let dev: BlockDevice = overlays.length ? new OverlayDevice(reader.disk, overlays) : reader.disk
  if (spec.partition !== null) dev = new SliceDevice(dev, offset, length)
  const info: ImageSourceInfo = {
    description: spec.description,
    kind: spec.partition === null ? 'disk' : 'partition',
    disk: d.number,
    partition: spec.partition,
    offset,
    sectorSize: d.sectorSize,
    uniqueId: spec.uniqueId,
    snapshots: volumes.map((v) => v.letter!.toUpperCase())
  }
  return { source: { dev, info }, close: () => releaseAll(closeSteps()) }
}

/** The real Windows operations. Not elevated: the disk is read through the elevated scan helper (one UAC prompt). */
export function windowsSourceDeps(opts: { elevated: boolean; launch: { exe: string; baseArgs: string[] } }): SourceDeps {
  const win = windowsDeps()
  return {
    listDisks,
    identities: diskIdentities,
    diskOfPath: (p) => win.diskOfPath(p),
    async connect(path, size, sectorSize) {
      if (opts.elevated) {
        const disk = await openDevice(path, { size, sectorSize })
        return {
          disk,
          async snapshot(letter, vsize, ss) {
            const snap = await win.createSnapshot(letter)
            let dev: BlockDevice
            try {
              dev = await win.openSnapshot(snap, vsize, ss)
            } catch (e) {
              await win.deleteSnapshot(snap.id)
              throw e
            }
            return { dev, release: () => win.deleteSnapshot(snap.id) }
          },
          close: () => disk.close()
        }
      }
      const client = await launchHelper({ ...opts.launch, elevated: true })
      let disk: RemoteDevice
      try {
        disk = await openRemoteDisk(client, path, size, sectorSize, false)
      } catch (e) {
        client.close()
        throw e
      }
      return {
        disk,
        async snapshot(letter, vsize, ss) {
          const { result } = await client.request<{ deviceId: number; snapshotId: string }>('snapshot-open', { letter, size: vsize, sectorSize: ss })
          const dev = new RemoteDevice(client, result.deviceId, `shadow copy of ${letter}:`, vsize, false)
          return { dev, release: async () => void (await client.request('snapshot-delete', { snapshotId: result.snapshotId })) }
        },
        async close() {
          try {
            await disk.close()
          } finally {
            client.close()
          }
        }
      }
    }
  }
}
