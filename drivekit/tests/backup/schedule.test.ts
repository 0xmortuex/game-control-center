// Only the pure argument builders and parsers are tested, with a fake runner.
// No test ever calls the real schtasks.exe.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildCreateTaskArgs,
  buildDeleteTaskArgs,
  createTask,
  findTaskInQuery,
  queryTask,
  runBackupHeadless,
  saveSets,
  taskCommand,
  type SchtasksRunner
} from '../../src/engine/backup'
import { cleanup, makeSet, put, tempDir } from './helpers'

const ID = '0123456789abcdef'
const packaged = { exePath: 'C:\\Program Files\\DriveKit\\DriveKit.exe', appPath: null }
const dev = { exePath: 'C:\\dk\\node_modules\\electron\\dist\\electron.exe', appPath: 'C:\\dk' }

describe('schtasks arguments', () => {
  it('builds daily, weekly and on-logon tasks for the current user', () => {
    expect(buildCreateTaskArgs(ID, { kind: 'daily', time: '02:30' }, packaged)).toEqual([
      '/Create',
      '/TN',
      `DriveKit Backup ${ID}`,
      '/TR',
      `"C:\\Program Files\\DriveKit\\DriveKit.exe" --drivekit-backup ${ID}`,
      '/SC',
      'DAILY',
      '/ST',
      '02:30',
      '/RL',
      'LIMITED',
      '/F'
    ])
    expect(buildCreateTaskArgs(ID, { kind: 'weekly', days: ['MON', 'FRI'], time: '18:05', mode: 'differential' }, dev)).toEqual([
      '/Create',
      '/TN',
      `DriveKit Backup ${ID}`,
      '/TR',
      `"C:\\dk\\node_modules\\electron\\dist\\electron.exe" "C:\\dk" --drivekit-backup ${ID}`,
      '/SC',
      'WEEKLY',
      '/D',
      'MON,FRI',
      '/ST',
      '18:05',
      '/RL',
      'LIMITED',
      '/F'
    ])
    const logon = buildCreateTaskArgs(ID, { kind: 'onlogon' }, packaged)
    expect(logon.slice(5)).toEqual(['/SC', 'ONLOGON', '/RL', 'LIMITED', '/F'])
    // Never asks for a stored Windows password or the SYSTEM account.
    for (const a of [logon]) expect(a).not.toContain('/RU')
    expect(buildDeleteTaskArgs(ID)).toEqual(['/Delete', '/TN', `DriveKit Backup ${ID}`, '/F'])
  })

  it('refuses bad ids, times, quotes and over-long commands', () => {
    expect(() => buildCreateTaskArgs('x" & calc', { kind: 'onlogon' }, packaged)).toThrow(/Invalid backup set id/)
    expect(() => buildCreateTaskArgs(ID, { kind: 'daily', time: '7:00' }, packaged)).toThrow(/HH:MM/)
    expect(() => taskCommand(ID, { exePath: 'C:\\a"b.exe', appPath: null })).toThrow(/unusable/)
    expect(() => taskCommand(ID, { exePath: `C:\\${'x'.repeat(260)}.exe`, appPath: null })).toThrow(/too long/)
  })

  it('finds the task in schtasks CSV output', () => {
    const out = [
      '"\\Microsoft\\Something","N/A","Ready"',
      `"\\DriveKit Backup ${ID}","11/8/2026 2:30:00 AM","Ready"`,
      '"\\DriveKit Backup ffffffffffffffff","N/A","Disabled"'
    ].join('\r\n')
    expect(findTaskInQuery(out, ID)).toEqual({ exists: true, nextRun: '11/8/2026 2:30:00 AM', status: 'Ready' })
    expect(findTaskInQuery(out, 'aaaaaaaaaaaaaaaa').exists).toBe(false)
  })

  it('passes arguments to the runner and surfaces failures', async () => {
    const calls: string[][] = []
    const ok: SchtasksRunner = async (args) => {
      calls.push(args)
      return { code: 0, stdout: `"\\DriveKit Backup ${ID}","N/A","Ready"`, stderr: '' }
    }
    await createTask(ID, { kind: 'onlogon' }, packaged, ok)
    expect(calls[0]![0]).toBe('/Create')
    expect((await queryTask(ID, ok)).exists).toBe(true)
    const fail: SchtasksRunner = async () => ({ code: 1, stdout: '', stderr: 'ERROR: Access is denied.' })
    await expect(createTask(ID, { kind: 'onlogon' }, packaged, fail)).rejects.toThrow(/Access is denied/)
  })
})

describe('runBackupHeadless', () => {
  const dirs: string[] = []
  afterEach(() => cleanup(dirs))

  it('runs the set, applies the schedule mode, logs and returns exit codes', async () => {
    const base = await tempDir()
    dirs.push(base)
    const docs = join(base, 'docs')
    const dest = join(base, 'dest')
    const dataDir = join(base, 'data')
    await mkdir(dest)
    await put(docs, 'a.txt', 'a', 1_700_000_000)
    const set = makeSet({ sources: [docs], destination: dest, mode: 'full', schedule: { kind: 'daily', time: '03:00', mode: 'incremental' }, retention: 1 })
    await saveSets(dataDir, [set])

    expect(await runBackupHeadless(set.id, dataDir)).toBe(0)
    await put(docs, 'a.txt', 'changed', 1_700_000_100)
    expect(await runBackupHeadless(set.id, dataDir)).toBe(0)
    const log = (await readFile(join(dataDir, 'backup.log'), 'utf8')).trim().split('\n')
    expect(log).toHaveLength(2)
    expect(log[0]).toMatch(/OK run=\S+-full mode=full files=1 stored=1/) // first incremental becomes full
    expect(log[1]).toMatch(/OK run=\S+-incremental mode=incremental files=1 stored=1/)

    expect(await runBackupHeadless('nope', dataDir)).toBe(1)
    expect(await runBackupHeadless('fedcba9876543210', dataDir)).toBe(1)
    const enc = makeSet({ sources: [join(base, 'other')], destination: dest, encryption: true })
    await saveSets(dataDir, [set, enc])
    expect(await runBackupHeadless(enc.id, dataDir)).toBe(1)
    const lines = (await readFile(join(dataDir, 'backup.log'), 'utf8')).trim().split('\n')
    expect(lines[2]).toMatch(/FAILED "Invalid backup set id/)
    expect(lines[3]).toMatch(/FAILED "No backup set with id/)
    expect(lines[4]).toMatch(/no saved key for scheduled runs/)
  })

  it('reports a damaged settings file as a failure', async () => {
    const base = await tempDir()
    dirs.push(base)
    await writeFile(join(base, 'sets.json'), '{not json')
    expect(await runBackupHeadless(ID, base)).toBe(1)
    expect(await readFile(join(base, 'backup.log'), 'utf8')).toMatch(/damaged/)
  })
})
