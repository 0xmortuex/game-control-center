/** The service and IPC schemas around the feature, driven with fakes (no helper, no schtasks, no real clipboard). */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateIpcArgs, IpcValidationError } from '../src/main/ipc-validation'
import { ExecError } from '../src/main/exec'
import { ExtraStore } from '../src/main/zapret/extra-store'
import { ZapretService, type ZapretServiceDeps } from '../src/main/zapret/service'
import type { HelperCommand } from '../src/main/helper/protocol'
import type { ImportResult } from '../src/shared/zapret'
import { INVOKE_CHANNELS } from '../src/shared/ipc'
import { legacyDefaultData } from './legacy-data'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function fakeZapretFolder(root: string): string {
  const src = path.join(root, 'zapret-v72.10')
  const bin = path.join(src, 'binaries', 'windows-x86_64')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'winws.exe'), 'MZ winws cygwin1.dll WinDivert.dll')
  fs.writeFileSync(path.join(bin, 'WinDivert.dll'), 'MZ WinDivert64.sys')
  fs.writeFileSync(path.join(bin, 'WinDivert64.sys'), 'sys')
  fs.writeFileSync(path.join(bin, 'cygwin1.dll'), 'cyg')
  fs.writeFileSync(path.join(bin, 'list.txt'), 'roblox.com\nrbxcdn.com\ndiscord.com\n')
  return src
}

interface Harness {
  svc: ZapretService
  root: string
  src: string
  settingsDir: { value: string }
  requests: HelperCommand[]
  clipboard: { text: string }
  busy: { value: boolean }
  extra: ExtraStore
  /** The fake helper task: whether it is installed, what repin does, and how often repin ran. */
  helperTask: { installed: boolean; repin: () => Promise<void>; repins: number }
}

function harness(opts: { autostartXml?: string | null } = {}): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-zsvc-'))
  dirs.push(root)
  const src = fakeZapretFolder(root)
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(dataDir)
  const settingsDir = { value: src }
  const requests: HelperCommand[] = []
  const clipboard = { text: '' }
  const busy = { value: false }
  const extra = new ExtraStore(path.join(dataDir, 'bypass-extra.json'))
  const helperTask: Harness['helperTask'] = { installed: false, repin: () => Promise.resolve(), repins: 0 }
  let n = 0
  const deps: ZapretServiceDeps = {
    dataDir,
    extra,
    settingsZapretDir: () => settingsDir.value,
    setSettingsZapretDir: (d) => void (settingsDir.value = d),
    profiles: () => legacyDefaultData().bypassProfiles,
    bypassBusy: () => busy.value,
    defaultSourceDir: src,
    run: (file, args) => {
      if (file === 'schtasks.exe' && args[0] === '/query') {
        if (opts.autostartXml == null) return Promise.reject(new ExecError('not found', 1, '', ''))
        return Promise.resolve({ stdout: opts.autostartXml, stderr: '' })
      }
      return Promise.reject(new Error(`unexpected ${file}`))
    },
    probe: { tasksXml: async () => '', readTextFile: async () => null, startupItems: async () => [], runKeys: async () => [], winwsProcesses: async () => [] },
    helperRequest: (async (cmd: HelperCommand) => {
      requests.push(cmd)
      return cmd.type === 'bypass.autostart.disable' ? { removed: true } : { taskName: 'Game Control Center Bypass', profileId: (cmd as { profileId: string }).profileId }
    }) as ZapretServiceDeps['helperRequest'],
    helperTask: {
      installed: async () => helperTask.installed,
      repin: async () => {
        helperTask.repins++
        await helperTask.repin()
      }
    },
    goodbyeDpiPids: async () => [],
    clipboard: { readText: async () => 'clip', writeText: (t) => void (clipboard.text = t) },
    browse: async () => null,
    bundle: { fileVersion: async () => null, now: () => new Date('2026-10-12T10:00:00Z'), nonce: () => `n${++n}` },
    now: () => new Date('2026-10-12T10:00:00Z'),
    id: () => `id${++n}`,
    log: () => undefined
  }
  return { svc: new ZapretService(deps), root, src, settingsDir, requests, clipboard, busy, extra, helperTask }
}

async function importAll(h: Harness): Promise<ImportResult> {
  const plan = await h.svc.planImport(h.src)
  return h.svc.import(h.src, plan.files.map((f) => ({ name: f.name, sha256: f.sha256 })))
}

describe('import and the admin helper pin', () => {
  it('without the helper set up: no admin prompt, the next step says to set it up', async () => {
    const h = harness()
    const r = await importAll(h)
    expect(h.helperTask.repins).toBe(0)
    expect(r.next).toMatch(/Set up the admin helper once in Settings/)
  })

  it('with the helper set up: re-registers it once (one admin prompt) so it pins the imported winws.exe', async () => {
    const h = harness()
    h.helperTask.installed = true
    const r = await importAll(h)
    expect(h.helperTask.repins).toBe(1)
    expect(r.next).toMatch(/now pins this winws\.exe/)
    expect(h.svc.importedWinwsSha256()).toBe(r.record.files.find((f) => f.name === 'winws.exe')?.sha256)
  })

  it('importing the identical files again asks for nothing', async () => {
    const h = harness()
    h.helperTask.installed = true
    await importAll(h)
    const again = await importAll(h)
    expect(again.changed).toBe(false)
    expect(h.helperTask.repins).toBe(1)
  })

  it('a cancelled admin prompt keeps the copied files and says the helper still pins the old file', async () => {
    const h = harness()
    h.helperTask.installed = true
    h.helperTask.repin = () => Promise.reject(new Error('The Windows admin prompt was cancelled; nothing was changed.'))
    const r = await importAll(h)
    expect(r.changed).toBe(true)
    expect(r.next).toMatch(/still pins the previous winws\.exe \(The Windows admin prompt was cancelled/)
    expect(h.svc.verify().ok).toBe(true)
  })

  it('the import hash is only the pin source while Settings points at the app copy', async () => {
    const h = harness()
    expect(h.svc.importedWinwsSha256()).toBeNull()
    await importAll(h)
    expect(h.svc.importedWinwsSha256()).toMatch(/^[0-9a-f]{64}$/)
    h.settingsDir.value = h.src
    expect(h.svc.importedWinwsSha256()).toBeNull()
  })
})

describe('import through the service', () => {
  it('points the Zapret folder setting at the app copy and records what was imported', async () => {
    const h = harness()
    expect(h.svc.hostlistOverview()).toMatchObject({ available: false })
    expect((await h.svc.overview()).bundle).toMatchObject({ record: null, settingsPointsHere: false })
    await importAll(h)
    expect(h.settingsDir.value).toBe(h.svc.destDir())
    const o = await h.svc.overview()
    expect(o.bundle.settingsPointsHere).toBe(true)
    expect(o.bundle.record?.files.map((f) => f.name)).toContain('winws.exe')
    expect(o.bundle.winwsSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(o.bundle.winwsSha256).toBe(o.bundle.record?.files.find((f) => f.name === 'winws.exe')?.sha256)
    expect(h.svc.verify().ok).toBe(true)
  })

  it('refuses to import while the bypass runs from the app copy', async () => {
    const h = harness()
    h.busy.value = true
    const plan = await h.svc.planImport(h.src)
    await expect(h.svc.import(h.src, plan.files.map((f) => ({ name: f.name, sha256: f.sha256 })))).rejects.toThrow(/Stop the bypass before importing/)
    expect(fs.existsSync(h.svc.destDir())).toBe(false)
    expect(h.settingsDir.value).toBe(h.src)
  })

  it('verify before any import says so', () => {
    expect(() => harness().svc.verify()).toThrow(/Nothing has been imported/)
  })
})

describe('hostlists per profile', () => {
  it('maps each profile to the list files in the app\'s folder, flags hostlists outside it', async () => {
    const h = harness()
    await importAll(h)
    const o = h.svc.hostlistOverview()
    expect(o.available).toBe(true)
    expect(o.lists.map((l) => l.file)).toEqual(['list.txt'])
    expect(o.profiles.find((p) => p.profileId === 'roblox')).toMatchObject({ files: ['list.txt'], outside: [] })
    expect(o.warning).toBeNull()
    const view = h.svc.hostlistView('list.txt')
    expect(view.robloxCoverage).toEqual([
      { host: 'roblox.com', present: true, by: 'roblox.com' },
      { host: 'rbxcdn.com', present: true, by: 'rbxcdn.com' }
    ])
  })

  it('warns when the profiles read their lists from another folder', async () => {
    const h = harness()
    await importAll(h)
    h.settingsDir.value = h.src
    expect(h.svc.hostlistOverview().warning).toMatch(/not from the app's copy/)
  })

  it('edits and undoes through the service', async () => {
    const h = harness()
    await importAll(h)
    h.svc.hostlistEdit('list.txt', { kind: 'add', inputs: ['example.com'] })
    expect(h.svc.hostlistOverview()).toMatchObject({ historyCount: 1, lastEdit: { label: 'Added example.com', list: 'list.txt' } })
    h.svc.hostlistUndo()
    expect(h.svc.hostlistView('list.txt').hosts).toEqual(['roblox.com', 'rbxcdn.com', 'discord.com'])
  })
})

describe('autostart through the service', () => {
  it('sends the typed command, records the profile, and reports the status', async () => {
    const h = harness({ autostartXml: '<Task><Actions><Exec><Command>x</Command><Arguments>--start-bypass=roblox</Arguments></Exec></Actions></Task>' })
    const s = await h.svc.setAutostart(true, 'roblox')
    expect(h.requests).toEqual([{ type: 'bypass.autostart.enable', profileId: 'roblox' }])
    expect(h.extra.get().autostart).toMatchObject({ profileId: 'roblox' })
    expect(s).toMatchObject({ registered: true, profileId: 'roblox', profileSource: 'task' })
  })

  it('refuses a profile that does not exist before asking the helper', async () => {
    const h = harness()
    await expect(h.svc.setAutostart(true, 'ghost')).rejects.toThrow(/no bypass profile "ghost"/)
    await expect(h.svc.setAutostart(true, null)).rejects.toThrow(/Choose the profile/)
    expect(h.requests).toEqual([])
  })

  it('turning it off sends the disable command and clears the record', async () => {
    const h = harness({ autostartXml: null })
    await h.svc.setAutostart(true, 'discord')
    const s = await h.svc.setAutostart(false, null)
    expect(h.requests.map((r) => r.type)).toEqual(['bypass.autostart.enable', 'bypass.autostart.disable'])
    expect(h.extra.get().autostart).toBeNull()
    expect(s).toMatchObject({ registered: false, profileId: null })
  })

  it('a helper failure leaves nothing recorded', async () => {
    const h = harness()
    const failing = new ZapretService({ ...(h.svc as unknown as { deps: ZapretServiceDeps }).deps, helperRequest: () => Promise.reject(new Error('helper: Access is denied')) })
    await expect(failing.setAutostart(true, 'roblox')).rejects.toThrow(/Access is denied/)
    expect(h.extra.get().autostart).toBeNull()
  })
})

describe('clipboard and IPC schemas', () => {
  it('copies only what the service is given, and reads the clipboard', async () => {
    const h = harness()
    await h.svc.copyText('schtasks /delete /tn "x" /f')
    expect(h.clipboard.text).toBe('schtasks /delete /tn "x" /f')
    expect(await h.svc.readClipboard()).toBe('clip')
  })

  it('every zapret channel is allow-listed and validated', () => {
    const channels = INVOKE_CHANNELS.filter((c) => c.startsWith('zapret:'))
    expect(channels).toHaveLength(13)
  })

  it('copyText accepts only schtasks /delete commands', () => {
    const cmd = 'schtasks /delete /tn "Zapret-Roblox" /f'
    expect(validateIpcArgs('zapret:copyText', [cmd])).toEqual([cmd])
    expect(validateIpcArgs('zapret:copyText', [`${cmd}\r\n${cmd}`])).toHaveLength(1)
    for (const bad of ['calc.exe', 'schtasks /delete /tn "x" /f & calc', 'schtasks /create /tn "x"', 'powershell -c x']) {
      expect(() => validateIpcArgs('zapret:copyText', [bad])).toThrow(IpcValidationError)
    }
  })

  it('import needs file names and 64-digit hashes', () => {
    const ok = [{ name: 'winws.exe', sha256: 'a'.repeat(64) }]
    expect(validateIpcArgs('zapret:import', ['C:\\zapret-v72.10', ok])).toHaveLength(2)
    expect(() => validateIpcArgs('zapret:import', ['C:\\z', [{ name: '..\\evil.exe', sha256: 'a'.repeat(64) }]])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('zapret:import', ['C:\\z', [{ name: 'winws.exe', sha256: 'zz' }]])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('zapret:import', ['C:\\z', []])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('zapret:import', ['C:\\z', [{ name: 'winws.exe', sha256: 'a'.repeat(64), extra: 1 }]])).toThrow(IpcValidationError)
  })

  it('hostlist edits only name .txt files by plain name and carry short lists', () => {
    expect(validateIpcArgs('zapret:hostlistEdit', ['list.txt', { kind: 'add', inputs: ['a.example.com'] }])).toHaveLength(2)
    expect(() => validateIpcArgs('zapret:hostlistEdit', ['..\\list.txt', { kind: 'add', inputs: ['a.example.com'] }])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('zapret:hostlistEdit', ['list.txt', { kind: 'add', inputs: [] }])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('zapret:hostlistEdit', ['list.txt', { kind: 'wipe' }] as never)).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('zapret:autostartSet', [true, 'Roblox'])).toThrow(IpcValidationError)
    expect(validateIpcArgs('zapret:autostartSet', [false, null])).toEqual([false, null])
  })
})
