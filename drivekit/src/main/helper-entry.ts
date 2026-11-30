// Entry point when this executable is started as the scan helper (no window is created).

import { connect } from 'node:net'
import { isRawDevicePath } from '../engine/device'
import { serveHelper, type HelperOptions } from '../helper/core'
import { encodeFrame } from '../shared/frames'
import { PIPE_RE, TOKEN_RE } from './launcher'
import { windowsDeps, type JobDeps } from './modules/clone/winops'

/**
 * Volume Shadow Copy snapshots for disk image backups, served by the elevated helper only:
 *   snapshot-open   { letter, size, sectorSize } -> { deviceId, snapshotId }  creates a snapshot of
 *                   the volume and opens it read-only (read/close it like any other device)
 *   snapshot-delete { snapshotId }                deletes a snapshot this helper created
 * Snapshots still present when the app hangs up are deleted then. Uses the same VSS calls as
 * Clone's OS migration (winops.ts).
 */
export function snapshotMethods(deps: Pick<JobDeps, 'createSnapshot' | 'openSnapshot' | 'deleteSnapshot'> = windowsDeps()): Pick<HelperOptions, 'methods' | 'onClose'> {
  const created = new Set<string>()
  const positive = (v: unknown, name: string) => {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) throw new Error(`${name} must be a positive integer`)
    return v
  }
  return {
    methods: {
      async 'snapshot-open'(p, api) {
        if (typeof p.letter !== 'string' || !/^[A-Za-z]$/.test(p.letter)) throw new Error('letter must be a drive letter')
        const size = positive(p.size, 'size')
        const sectorSize = positive(p.sectorSize, 'sectorSize')
        if (sectorSize < 512 || sectorSize > 65536 || (sectorSize & (sectorSize - 1)) !== 0) throw new Error('sectorSize must be a power of two from 512 to 65536')
        const snap = await deps.createSnapshot(p.letter.toUpperCase())
        created.add(snap.id)
        let deviceId: number
        try {
          deviceId = api.addDevice(await deps.openSnapshot(snap, size, sectorSize))
        } catch (e) {
          // Stays in `created` until deleted, so onClose tries again if this fails.
          try {
            await deps.deleteSnapshot(snap.id)
          } catch (cleanup) {
            throw new Error(`${(e as Error).message}. Also could not delete shadow copy ${snap.id}: ${(cleanup as Error).message}`)
          }
          created.delete(snap.id)
          throw e
        }
        return { deviceId, snapshotId: snap.id }
      },
      async 'snapshot-delete'(p) {
        if (typeof p.snapshotId !== 'string' || !created.has(p.snapshotId)) throw new Error('Unknown snapshot')
        await deps.deleteSnapshot(p.snapshotId)
        created.delete(p.snapshotId)
        return null
      }
    },
    async onClose() {
      const errors: string[] = []
      for (const id of [...created]) {
        try {
          await deps.deleteSnapshot(id)
          created.delete(id)
        } catch (e) {
          errors.push(`${id}: ${(e as Error).message}`)
        }
      }
      if (errors.length) throw new Error(`Could not delete shadow copies ${errors.join('; ')}`)
    }
  }
}

export function runHelperProcess(argv: string[], exit: (code: number) => void): void {
  const i = argv.indexOf('--drivekit-helper')
  const pipe = argv[i + 1] ?? ''
  const token = argv[i + 2] ?? ''
  const rawOnly = argv.includes('--raw-only')
  if (!PIPE_RE.test(pipe) || !TOKEN_RE.test(token)) {
    process.stderr.write('drivekit helper: invalid pipe or token\n')
    exit(2)
    return
  }
  const sock = connect(pipe)
  sock.once('error', (e) => {
    process.stderr.write(`drivekit helper: ${e.message}\n`)
    exit(1)
  })
  sock.once('connect', () => {
    sock.write(encodeFrame({ auth: token }))
    serveHelper(sock, {
      // The elevated helper only opens raw disks; images are opened by the unelevated one.
      allowPath: (p) => {
        if (rawOnly && !isRawDevicePath(p)) throw new Error('The administrator helper only opens physical disks')
      },
      // Shadow copies need administrator rights, so only the elevated helper offers them.
      ...(rawOnly ? snapshotMethods() : {})
    }).then(
      () => exit(0),
      (e: unknown) => {
        process.stderr.write(`drivekit helper: ${(e as Error).message}\n`)
        exit(1)
      }
    )
  })
}
