import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STAGED_DIR, applyStagedRestore } from '../src/main/doctor/backup'
import { DoctorService, type DoctorReaders, type DoctorServiceDeps } from '../src/main/doctor/service'
import { createDefaultData } from '../src/main/store'
import { defaultMicFile } from '../src/shared/mic'

let base: string
let dataDir: string
let out: string

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-doctor-'))
  dataDir = path.join(base, 'data')
  out = path.join(base, 'out')
  fs.mkdirSync(dataDir)
  fs.mkdirSync(out)
  fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(createDefaultData(), null, 2))
  fs.writeFileSync(path.join(dataDir, 'mic.json'), JSON.stringify(defaultMicFile(), null, 2))
})
afterEach(() => {
  vi.useRealTimers()
  fs.rmSync(base, { recursive: true, force: true })
})

function readers(over: Partial<DoctorReaders> = {}): DoctorReaders {
  return {
    status: () => ({
      helper: { state: 'connected', message: null, elevated: true, presentMon: null },
      hotkeys: { overlay: null, gamma: null, crosshair: null }
    }),
    cableDevices: () => Promise.resolve(['CABLE Input (VB-Audio Virtual Cable)', 'CABLE Output (VB-Audio Virtual Cable)']),
    micEngine: () => Promise.resolve({ path: null, source: null, tried: ['x'], sha256: null }),
    zapret: () => Promise.resolve({ settingsDir: 'C:\\z', pointsAtAppCopy: false, imported: false, missingFiles: [], verify: null, goodbyeDpiPids: [] }),
    legacy: () => Promise.resolve({ at: 'x', items: [], problems: [], duplicateWarning: null, deleteCommands: '' }),
    fpsCapture: () => Promise.resolve({ sourceFile: 'C:\\app\\resources\\presentmon\\PresentMon.exe', exists: false, sha256: null, signatureProblem: null }),
    fpsDiag: () => ({
      diagnosis: { stage: 'no-game', headline: 'FPS: waiting for a game from your list to start.', details: [], todo: null },
      log: [],
      test: { allowed: false, reason: 'No game from your list is running. Start the game, then test.' }
    }),
    fpsTest: () => Promise.reject(new Error('no game')),
    powerPlan: () => Promise.resolve({ guid: '381b4222-f694-41f0-9685-ff5bb260df2e', name: 'Balanced' }),
    gameMode: () => Promise.resolve(1),
    freeSpace: () => Promise.resolve({ drive: 'C:', freeBytes: 100 * 1024 ** 3, totalBytes: 500 * 1024 ** 3 }),
    ...over
  }
}

interface Harness {
  svc: DoctorService
  saveTo: { value: string | null }
  openFrom: { value: string | null }
  restarted: { count: number }
  logs: string[]
}

function harness(over: Partial<DoctorServiceDeps> = {}, r: DoctorReaders = readers()): Harness {
  const saveTo = { value: null as string | null }
  const openFrom = { value: null as string | null }
  const restarted = { count: 0 }
  const logs: string[] = []
  const svc = new DoctorService({
    safeMode: false,
    dataDir,
    appVersion: '9.9.9',
    now: () => new Date('2026-10-13T10:00:00Z'),
    readers: r,
    env: { appName: 'Game Control Center', electron: '44', node: '24', os: 'Windows_NT 10', arch: 'x64' },
    identity: { userName: 'Fadi', homeDir: 'C:\\Users\\Fadi', computerName: 'FADI-PC' },
    logFiles: [path.join(dataDir, 'helper.log'), path.join(dataDir, 'helper.log.1')],
    pickSavePath: () => Promise.resolve(saveTo.value),
    pickOpenPath: () => Promise.resolve(openFrom.value),
    restart: () => void (restarted.count += 1),
    log: (l) => logs.push(l),
    ...over
  })
  return { svc, saveTo, openFrom, restarted, logs }
}

describe('run', () => {
  it('reads every file and reports a row for a reader that failed', async () => {
    const h = harness({}, readers({ cableDevices: () => Promise.reject(new Error('powershell timed out')) }))
    const r = await h.svc.run()
    const cable = r.checks.find((c) => c.id === 'cable')
    expect(cable?.status).toBe('warn')
    expect(cable?.detail).toContain('powershell timed out')
    expect(r.checks.find((c) => c.id === 'file-data.json')?.status).toBe('pass')
    expect(r.checks.find((c) => c.id === 'file-sounds.json')?.detail).toMatch(/Not created yet/)
    expect(r.restoreStaged).toBe(false)
  })

  it('a damaged mic.json is a FAIL row, not an exception', async () => {
    fs.writeFileSync(path.join(dataDir, 'mic.json'), '{ nope')
    const r = await harness().svc.run()
    expect(r.checks.find((c) => c.id === 'file-mic.json')?.status).toBe('fail')
  })

  it('does not write anything into the data folder', async () => {
    const before = fs.readdirSync(dataDir).sort()
    await harness().svc.run()
    expect(fs.readdirSync(dataDir).sort()).toEqual(before)
  })
})

describe('backup export', () => {
  it('writes one hash-protected file with the existing data files and lists the absent ones', async () => {
    const h = harness()
    h.saveTo.value = path.join(out, 'b.gcc-backup.json')
    const r = await h.svc.exportBackup()
    expect(r?.files.sort()).toEqual(['data.json', 'mic.json'])
    expect(r?.absent.sort()).toEqual(['autotune.json', 'battery.json', 'blackbox.json', 'boost-compare.json', 'boost2.json', 'bypass-extra.json', 'coach.json', 'conductor.json', 'diary.json', 'display.json', 'guide.json', 'health.json', 'isp-evidence.json', 'journal.json', 'mixer.json', 'netq.json', 'nlcontrol.json', 'notifications.json', 'quick.json', 'runcards.json', 'saferun.json', 'scenes.json', 'sessions.json', 'sounds.json', 'startup.json', 'storage-history.json', 'tools.json', 'voice.json'])
    const env = JSON.parse(fs.readFileSync(h.saveTo.value, 'utf8')) as { format: string; hash: string; files: { name: string }[] }
    expect(env.format).toBe('gcc-backup')
    expect(env.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(env.files.map((f) => f.name).sort()).toEqual(['data.json', 'mic.json'])
  })

  it('cancelling the dialog writes nothing', async () => {
    const h = harness()
    expect(await h.svc.exportBackup()).toBeNull()
    expect(fs.readdirSync(out)).toEqual([])
  })

  it('refuses to back up a damaged current file and says which', async () => {
    fs.writeFileSync(path.join(dataDir, 'mic.json'), '{ nope')
    const h = harness()
    h.saveTo.value = path.join(out, 'b.json')
    await expect(h.svc.exportBackup()).rejects.toThrow(/mic\.json/)
    expect(fs.existsSync(path.join(out, 'b.json'))).toBe(false)
  })
})

describe('restore', () => {
  async function makeBackup(): Promise<string> {
    const h = harness()
    h.saveTo.value = path.join(out, 'b.gcc-backup.json')
    await h.svc.exportBackup()
    return h.saveTo.value
  }

  it('preview then apply stages the files, changes nothing live, and restarts', async () => {
    const backup = await makeBackup()
    // Settings changed after the backup was made.
    const changed = JSON.stringify({ ...defaultMicFile(), app: { ...defaultMicFile().app, startMinimised: true } }, null, 2)
    fs.writeFileSync(path.join(dataDir, 'mic.json'), changed)

    vi.useFakeTimers()
    const h = harness()
    h.openFrom.value = backup
    const preview = await h.svc.previewRestore()
    expect(preview?.files.find((f) => f.name === 'mic.json')?.change).toBe('replaced')
    expect(preview?.files.find((f) => f.name === 'data.json')?.change).toBe('identical')
    expect(h.restarted.count).toBe(0)

    const res = h.svc.applyRestore(preview?.id ?? '')
    expect(res.files).toEqual(['mic.json'])
    expect(res.restarting).toBe(true)
    expect(fs.readFileSync(path.join(dataDir, 'mic.json'), 'utf8')).toBe(changed)
    expect(fs.existsSync(path.join(dataDir, STAGED_DIR))).toBe(true)
    expect(h.restarted.count).toBe(0)
    vi.advanceTimersByTime(2000)
    expect(h.restarted.count).toBe(1)

    // The next start applies it, keeping the current file as .bak.
    const applied = applyStagedRestore(dataDir, () => 5)
    expect(applied?.replaced).toEqual([{ name: 'mic.json', backup: path.join(dataDir, 'mic.json.bak') }])
    expect(fs.readFileSync(path.join(dataDir, 'mic.json.bak'), 'utf8')).toBe(changed)
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'mic.json'), 'utf8')).app.startMinimised).toBe(false)
  })

  it('safe mode stages but does not restart', async () => {
    const backup = await makeBackup()
    fs.writeFileSync(path.join(dataDir, 'mic.json'), JSON.stringify({ ...defaultMicFile(), app: { ...defaultMicFile().app, startMinimised: true } }))
    vi.useFakeTimers()
    const h = harness({ safeMode: true })
    h.openFrom.value = backup
    const preview = await h.svc.previewRestore()
    const res = h.svc.applyRestore(preview?.id ?? '')
    expect(res.restarting).toBe(false)
    vi.advanceTimersByTime(5000)
    expect(h.restarted.count).toBe(0)
  })

  it('apply with an unknown or old id is refused', async () => {
    const backup = await makeBackup()
    fs.writeFileSync(path.join(dataDir, 'mic.json'), JSON.stringify({ ...defaultMicFile(), app: { ...defaultMicFile().app, startMinimised: true } }))
    const h = harness()
    h.openFrom.value = backup
    const first = await h.svc.previewRestore()
    await h.svc.previewRestore()
    expect(() => h.svc.applyRestore(first?.id ?? '')).toThrow(/out of date/)
    expect(() => h.svc.applyRestore('restore-999')).toThrow(/out of date/)
  })

  it('a newer-version backup is refused at the preview', async () => {
    const backup = await makeBackup()
    const env = JSON.parse(fs.readFileSync(backup, 'utf8')) as { version: number }
    env.version = 99
    fs.writeFileSync(backup, JSON.stringify(env))
    const h = harness()
    h.openFrom.value = backup
    await expect(h.svc.previewRestore()).rejects.toThrow(/newer/)
  })

  it('a backup identical to the live files cannot be staged', async () => {
    const backup = await makeBackup()
    const h = harness()
    h.openFrom.value = backup
    const p = await h.svc.previewRestore()
    expect(p?.nothingToDo).toBe(true)
    expect(() => h.svc.applyRestore(p?.id ?? '')).toThrow(/nothing to restore/i)
  })

  it('cancelling the file dialog gives no preview', async () => {
    expect(await harness().svc.previewRestore()).toBeNull()
  })

  it('cancelRestore removes a staged restore', async () => {
    const backup = await makeBackup()
    fs.writeFileSync(path.join(dataDir, 'mic.json'), JSON.stringify({ ...defaultMicFile(), app: { ...defaultMicFile().app, startMinimised: true } }))
    vi.useFakeTimers()
    const h = harness({ safeMode: true })
    h.openFrom.value = backup
    const p = await h.svc.previewRestore()
    h.svc.applyRestore(p?.id ?? '')
    expect((await h.svc.run()).restoreStaged).toBe(true)
    h.svc.cancelRestore()
    expect((await h.svc.run()).restoreStaged).toBe(false)
  })
})

describe('diagnostics', () => {
  it('writes a masked report with the log tail', async () => {
    fs.writeFileSync(path.join(dataDir, 'helper.log'), ['12:00 helper started', 'C:\\Users\\Fadi\\x opened', `token=${'ab12'.repeat(10)}`].join('\n'))
    const h = harness()
    h.saveTo.value = path.join(out, 'diag.txt')
    const r = await h.svc.writeDiagnostics()
    expect(r?.path).toBe(h.saveTo.value)
    const text = fs.readFileSync(h.saveTo.value, 'utf8')
    expect(text).toContain('App version: 9.9.9')
    expect(text).toContain('helper started')
    expect(text).toContain('%USERPROFILE%\\x opened')
    expect(text).not.toMatch(/Fadi/)
    expect(text).not.toContain('ab12ab12ab12')
    expect(r?.masked).toContain('your profile folder')
  })

  it('cancelling the dialog writes nothing; a missing log is reported as empty', async () => {
    const h = harness()
    expect(await h.svc.writeDiagnostics()).toBeNull()
    h.saveTo.value = path.join(out, 'd.txt')
    await h.svc.writeDiagnostics()
    expect(fs.readFileSync(h.saveTo.value, 'utf8')).toContain('(empty or not written yet)')
  })
})
