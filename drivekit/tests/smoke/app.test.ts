import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import electronPath from 'electron'
import { afterAll, describe, expect, it } from 'vitest'
import { dirent, makeFat, pattern, samplePng } from '../util/images'

const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true })
})

async function endToEnd(exe: string, args: string[]): Promise<void> {
  {
    const dir = await mkdtemp(join(tmpdir(), 'drivekit-smoke-'))
    dirs.push(dir)
    const f = makeFat(32)
    const doc = pattern(5000, 8)
    doc.copy(f.img, f.clusterOffset(10))
    samplePng().copy(f.img, f.clusterOffset(40))
    f.writeRoot([...dirent('REPORT~1.DOC', { deleted: true, cluster: 10, size: doc.length, longName: 'Quarterly report.doc' })])
    const image = join(dir, 'usb.img')
    await writeFile(image, f.img)
    const out = join(dir, 'recovered')
    const reportPath = join(dir, 'report.json')

    const code = await new Promise<number | null>((res, rej) => {
      const child = spawn(exe, [...args, '--drivekit-smoke', image, out, reportPath], { stdio: 'inherit' })
      child.once('error', rej)
      child.once('exit', res)
    })
    expect(code).toBe(0)
    const report = JSON.parse(await readFile(reportPath, 'utf8'))
    expect(report.error).toBeUndefined()
    expect(report.ui).toBe(true)
    expect(report.done).toMatchObject({ cancelled: false, errors: [] })
    expect(report.files).toContainEqual({ name: 'Quarterly report.doc', status: 'deleted', ext: 'doc', dir: '' })
    expect(report.files.some((x: { status: string; ext: string }) => x.status === 'carved' && x.ext === 'png')).toBe(true)
    expect(report.recovered.failed).toEqual([])
    expect((await readFile(join(out, 'Quarterly report.doc'))).equals(doc)).toBe(true)
    // Every module page renders its real view (not a placeholder), with controls, and nothing logs errors.
    const ids = ['recovery', 'repair', 'backup', 'partitions', 'clone', 'bootable', 'transfer', 'raid']
    expect(Object.keys(report.modules).sort()).toEqual([...ids].sort())
    for (const id of ids) {
      expect(report.modules[id].planned, `${id} still shows a placeholder`).toBe(false)
      expect(report.modules[id].buttons, `${id} has no controls`).toBeGreaterThan(0)
    }
    expect(report.consoleErrors).toEqual([])
    // File Repair's worker thread loaded and fixed the broken PNG checksum.
    expect(report.repair).toHaveLength(1)
    expect(report.repair[0]).toMatchObject({ status: 'repaired', error: null })
    expect(report.repair[0].actions.join(' ')).toMatch(/CRC|checksum/i)
    // Electron 33's Node turned \\.\PhysicalDrive2 into \\.\PhysicalDrive2\ (EIO on real disks).
    // The probe opens a disk that doesn't exist; the path in its error must be exactly what was asked.
    expect(report.rawProbe).toBe('\\\\.\\PhysicalDrive999')
  }
}

const PACKAGED = resolve('release/win-unpacked/DriveKit.exe')

describe('end to end: scan, recover and open every module', () => {
  it('works in the built app run by Electron', () => endToEnd(electronPath as unknown as string, [resolve('.')]))
  // Packaged apps start helpers without an app path argument and load code from app.asar.
  // In CI the packaged app must exist (ci.yml builds it); locally it is optional.
  it.runIf(!!process.env.CI || existsSync(PACKAGED))('works in the packaged app (release/win-unpacked)', () => endToEnd(PACKAGED, []))
})
