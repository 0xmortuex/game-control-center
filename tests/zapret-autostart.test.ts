import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HelperHandlers } from '../src/helper/handlers'
import { launchFromArgv, runHelper, type RunHelperDeps } from '../src/helper/main'
import { parseStartBypass } from '../src/helper/standalone'
import { HelperLog } from '../src/main/helper/log'
import { helperCommandSchema, type HelperCommand } from '../src/main/helper/protocol'
import { ExecError } from '../src/main/exec'
import {
  AutostartError,
  BypassAutostart,
  buildBypassTaskArguments,
  buildBypassTaskXml,
  parseAutostartTaskXml,
  readAutostartStatus,
  type AutostartLaunch,
  type BypassAutostartDeps
} from '../src/main/zapret/autostart'
import type { BypassProfile } from '../src/shared/schemas'
import { BYPASS_TASK_NAME } from '../src/shared/zapret'

const SID = 'S-1-5-21-2195970716-2979504007-4125265674-1001'
const launch: AutostartLaunch = {
  exePath: 'C:\\Program Files\\Game Control Center\\Game Control Center.exe',
  appPath: null,
  dataDir: 'C:\\Users\\me\\AppData\\Roaming\\game-control-center',
  zapretDir: 'C:\\Users\\me\\AppData\\Roaming\\game-control-center\\zapret',
  winwsSha256: 'ab'.repeat(32)
}
const ok = (c: unknown): boolean => helperCommandSchema.safeParse(c).success

describe('helper command pair', () => {
  it('accepts exactly the two fixed commands', () => {
    expect(ok({ type: 'bypass.autostart.enable', profileId: 'roblox' })).toBe(true)
    expect(ok({ type: 'bypass.autostart.disable' })).toBe(true)
  })

  it('rejects anything that could smuggle a command line into the task', () => {
    expect(ok({ type: 'bypass.autostart.enable' })).toBe(false)
    expect(ok({ type: 'bypass.autostart.enable', profileId: 'roblox" --evil' })).toBe(false)
    expect(ok({ type: 'bypass.autostart.enable', profileId: '..\\..\\x' })).toBe(false)
    expect(ok({ type: 'bypass.autostart.enable', profileId: 'Roblox' })).toBe(false)
    expect(ok({ type: 'bypass.autostart.enable', profileId: 'roblox', exe: 'C:\\evil.exe' })).toBe(false)
    expect(ok({ type: 'bypass.autostart.enable', profileId: 'roblox', args: ['--x'] })).toBe(false)
    expect(ok({ type: 'bypass.autostart.disable', taskName: 'Other task' })).toBe(false)
  })
})

describe('the logon task', () => {
  it('runs the app exe in helper mode with the fixed --start-bypass argument, at logon, highest level', () => {
    const xml = buildBypassTaskXml(launch, 'roblox', SID)
    expect(xml).toContain('<URI>\\Game Control Center Bypass</URI>')
    expect(xml).toMatch(/<LogonTrigger>[\s\S]*<UserId>S-1-5-21[\d-]+<\/UserId>[\s\S]*<\/LogonTrigger>/)
    expect(xml).toContain('<RunLevel>HighestAvailable</RunLevel>')
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>')
    expect(xml).toContain('<Command>C:\\Program Files\\Game Control Center\\Game Control Center.exe</Command>')
    const parsed = parseAutostartTaskXml(xml)
    expect(parsed.profileId).toBe('roblox')
    expect(parsed.hasLogonTrigger).toBe(true)
    expect(parsed.runLevel).toBe('HighestAvailable')
    expect(parsed.arguments).toBe(
      `--admin-helper --data-dir=${launch.dataDir} --zapret-dir=${launch.zapretDir} --winws-sha256=${launch.winwsSha256} --start-bypass=roblox`
    )
    expect(BYPASS_TASK_NAME).toBe('Game Control Center Bypass')
  })

  it('has one action only and no way to run a different program', () => {
    const xml = buildBypassTaskXml(launch, 'discord', SID)
    expect(xml.match(/<Exec>/g)).toHaveLength(1)
    expect(xml.match(/<Command>/g)).toHaveLength(1)
  })

  it('puts the app folder first in development, and refuses bad ids, SIDs and hashes', () => {
    expect(buildBypassTaskArguments({ ...launch, appPath: 'C:\\dev\\gcc' }, 'roblox').startsWith('C:\\dev\\gcc --admin-helper')).toBe(true)
    expect(() => buildBypassTaskArguments(launch, 'a b')).toThrow(AutostartError)
    expect(() => buildBypassTaskXml(launch, 'roblox', 'S-1-5-18')).toThrow(/unexpected user SID/)
    expect(() => buildBypassTaskXml({ ...launch, winwsSha256: 'xyz' }, 'roblox', SID)).toThrow(/64 hex/)
  })
})

describe('BypassAutostart with a fake command runner', () => {
  interface Call {
    file: string
    args: string[]
  }
  function make(opts: { profiles?: { id: string; args: string[] }[]; taskExists?: boolean; failCreate?: boolean; stillExistsAfterDelete?: boolean; noPin?: boolean } = {}): {
    auto: BypassAutostart
    calls: Call[]
    files: Map<string, Buffer>
    removed: string[]
    logs: string[]
  } {
    const calls: Call[] = []
    const files = new Map<string, Buffer>()
    const removed: string[] = []
    const logs: string[] = []
    let exists = opts.taskExists ?? false
    const deps: BypassAutostartDeps = {
      run: async (file, args) => {
        calls.push({ file, args: [...args] })
        if (file === 'whoami.exe') return { stdout: `"desktop\\me","${SID}"\r\n`, stderr: '' }
        if (args[0] === '/create') {
          if (opts.failCreate) throw new ExecError('schtasks failed', 1, '', 'ERROR: Access is denied.')
          exists = true
          return { stdout: 'SUCCESS', stderr: '' }
        }
        if (args[0] === '/query') {
          if (!exists) throw new ExecError('not found', 1, '', '')
          return { stdout: 'x', stderr: '' }
        }
        if (args[0] === '/delete') {
          exists = opts.stillExistsAfterDelete ?? false
          return { stdout: 'SUCCESS', stderr: '' }
        }
        throw new Error(`unexpected command ${file} ${args.join(' ')}`)
      },
      launch: opts.noPin ? null : launch,
      profiles: () => opts.profiles ?? [{ id: 'roblox', args: ['--wf-tcp=443', '--filter-tcp=443', '--hostlist=list.txt', '--dpi-desync=fake,split2'] }],
      tempDir: 'C:\\Windows\\Temp',
      nonce: () => '0123456789abcdef',
      writeFile: (f, data) => void files.set(f, data),
      removeFile: (f) => void removed.push(f),
      log: (l) => void logs.push(l)
    }
    return { auto: new BypassAutostart(deps), calls, files, removed, logs }
  }

  it('enable: reads the SID, writes the XML (UTF-16 with BOM), registers it, removes the file, verifies', async () => {
    const t = make()
    await expect(t.auto.enable('roblox')).resolves.toEqual({ taskName: 'Game Control Center Bypass', profileId: 'roblox' })
    expect(t.calls.map((c) => `${c.file} ${c.args[0]}`)).toEqual(['whoami.exe /user', 'schtasks.exe /create', 'schtasks.exe /query'])
    const create = t.calls[1] as Call
    expect(create.args).toEqual(['/create', '/tn', 'Game Control Center Bypass', '/xml', 'C:\\Windows\\Temp\\gcc-bypass-task-0123456789abcdef.xml', '/f'])
    const data = t.files.get(create.args[4] as string) as Buffer
    expect([...data.subarray(0, 2)]).toEqual([0xff, 0xfe])
    expect(data.subarray(2).toString('utf16le')).toContain('--start-bypass=roblox')
    expect(t.removed).toEqual([create.args[4]])
    expect(t.logs.join('\n')).toMatch(/autostart registered for profile "roblox"/)
  })

  it('enable refuses a profile that is not stored, and an invalid id, before running anything', async () => {
    const t = make()
    await expect(t.auto.enable('discord')).rejects.toThrow(/no stored bypass profile "discord"/)
    await expect(t.auto.enable('bad id')).rejects.toThrow(/not a valid profile id/)
    expect(t.calls).toEqual([])
  })

  it('enable refuses a stored profile whose arguments are outside the winws allow-list', async () => {
    const t = make({ profiles: [{ id: 'roblox', args: ['--exec=calc.exe'] }] })
    await expect(t.auto.enable('roblox')).rejects.toThrow(/not on the allowed winws option list/)
    expect(t.calls).toEqual([])
  })

  it('enable removes the temporary XML even when schtasks fails, and reports it', async () => {
    const t = make({ failCreate: true })
    await expect(t.auto.enable('roblox')).rejects.toThrow(/schtasks failed/)
    expect(t.removed).toHaveLength(1)
  })

  it('disable removes an existing task and says so', async () => {
    const t = make({ taskExists: true })
    await expect(t.auto.disable()).resolves.toEqual({ removed: true })
    expect(t.calls.map((c) => `${c.file} ${c.args[0]}`)).toEqual(['schtasks.exe /query', 'schtasks.exe /delete', 'schtasks.exe /query'])
    expect(t.calls[1]?.args).toEqual(['/delete', '/tn', 'Game Control Center Bypass', '/f'])
  })

  it('disable on a missing task is not an error and deletes nothing', async () => {
    const t = make({ taskExists: false })
    await expect(t.auto.disable()).resolves.toEqual({ removed: false })
    expect(t.calls.map((c) => c.args[0])).toEqual(['/query'])
  })

  it('a helper set up without Zapret refuses to register a logon task and runs nothing', async () => {
    const t = make({ noPin: true })
    await expect(t.auto.enable('roblox')).rejects.toThrow(/No winws\.exe is pinned/)
    expect(t.calls).toEqual([])
    expect(t.files.size).toBe(0)
  })

  it('a helper set up without Zapret can still remove the logon task', async () => {
    const t = make({ noPin: true, taskExists: true })
    await expect(t.auto.disable()).resolves.toEqual({ removed: true })
  })

  it('disable fails loudly when the task is still there afterwards', async () => {
    const t = make({ taskExists: true, stillExistsAfterDelete: true })
    await expect(t.auto.disable()).rejects.toThrow(/still exists after removal/)
  })
})

describe('the helper handler', () => {
  const ctx = (autostart?: ConstructorParameters<typeof HelperHandlers>[0]['autostart']): ConstructorParameters<typeof HelperHandlers>[0] => ({
    zapretDir: 'C:\\z',
    winwsSha256: 'a'.repeat(64),
    elevated: true,
    emit: () => undefined,
    ...(autostart ? { autostart } : {})
  })

  it('routes the two commands to the autostart port and returns its result', async () => {
    const seen: string[] = []
    const h = new HelperHandlers(
      ctx({
        enable: (id) => {
          seen.push(`enable ${id}`)
          return Promise.resolve({ taskName: BYPASS_TASK_NAME, profileId: id })
        },
        disable: () => {
          seen.push('disable')
          return Promise.resolve({ removed: true })
        }
      })
    )
    await expect(h.handle({ type: 'bypass.autostart.enable', profileId: 'roblox' } satisfies HelperCommand)).resolves.toEqual({ taskName: BYPASS_TASK_NAME, profileId: 'roblox' })
    await expect(h.handle({ type: 'bypass.autostart.disable' })).resolves.toEqual({ removed: true })
    expect(seen).toEqual(['enable roblox', 'disable'])
  })

  it('says so when no autostart port exists', async () => {
    const h = new HelperHandlers(ctx())
    await expect(h.handle({ type: 'bypass.autostart.disable' })).rejects.toThrow(/not available/)
  })
})

describe('autostart status (read only)', () => {
  const xml = buildBypassTaskXml(launch, 'discord', SID)

  it('reads the chosen profile from the task itself', async () => {
    const s = await readAutostartStatus(async () => ({ stdout: xml, stderr: '' }), 'roblox')
    expect(s).toEqual({ registered: true, profileId: 'discord', profileSource: 'task', detail: null })
  })

  it('reads UTF-16 text that arrived as bytes', async () => {
    const wide = xml.split('').join('\u0000')
    const s = await readAutostartStatus(async () => ({ stdout: wide, stderr: '' }), null)
    expect(s.profileId).toBe('discord')
  })

  it('a missing task is "not registered"', async () => {
    const s = await readAutostartStatus(() => Promise.reject(new ExecError('x', 1, '', '')), 'roblox')
    expect(s).toEqual({ registered: false, profileId: null, profileSource: 'none', detail: null })
  })

  it('an unreadable task falls back to what the app recorded and says why', async () => {
    const s = await readAutostartStatus(() => Promise.reject(new ExecError('Access is denied', 5, '', '')), 'roblox')
    expect(s).toMatchObject({ registered: null, profileId: 'roblox', profileSource: 'app-record' })
    expect(s.detail).toMatch(/Access is denied/)
  })
})

describe('--start-bypass mode of the helper (no pipe, no app)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })

  const profile: BypassProfile = {
    id: 'roblox',
    name: 'Roblox (owner preset)',
    builtIn: true,
    args: ['--wf-tcp=443', '--filter-tcp=443', '--hostlist=list.txt', '--dpi-desync=fake,split2']
  }

  function setup(extra: string[] = ['--start-bypass=roblox']): { argv: string[]; dir: string; log: HelperLog; logText: () => string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-standalone-'))
    dirs.push(dir)
    const argv = [process.execPath, '--admin-helper', `--data-dir=${dir}`, `--zapret-dir=${dir}`, `--winws-sha256=${'c'.repeat(64)}`, ...extra]
    const log = new HelperLog(path.join(dir, 'helper.log'), 'helper')
    return { argv, dir, log, logText: () => fs.readFileSync(path.join(dir, 'helper.log'), 'utf8') }
  }

  /** Fake handlers: winws.start succeeds and winws "exits" a moment later through ctx.emit. */
  function fakeActions(started: string[][], exitCode: number | null = 0): NonNullable<RunHelperDeps['createActions']> {
    return (ctx) => ({
      handle: (cmd) => {
        const c = cmd as { type: string; args?: string[] }
        if (c.type !== 'winws.start') return Promise.reject(new Error(`unexpected ${c.type}`))
        started.push(c.args ?? [])
        setTimeout(() => {
          ctx.emit({ type: 'winws.output', stream: 'stdout', line: 'windivert initialized' })
          ctx.emit({ type: 'winws.exit', pid: 4242, code: exitCode })
        }, 10)
        return Promise.resolve({ pid: 4242 })
      },
      stopAll: () => Promise.resolve()
    })
  }

  const run = (argv: string[], log: HelperLog, deps: RunHelperDeps): Promise<number> =>
    new Promise((resolve) => {
      void runHelper(argv, resolve, { log, ...deps })
    })

  it('parses the flag strictly', () => {
    expect(parseStartBypass(['x'])).toBeNull()
    expect(parseStartBypass(['--start-bypass=roblox'])).toBe('roblox')
    expect(() => parseStartBypass(['--start-bypass=roblox', '--start-bypass=discord'])).toThrow(/exactly one/)
    expect(() => parseStartBypass(['--start-bypass=Roblox Evil'])).toThrow(/valid profile id/)
    expect(() => parseStartBypass(['--start-bypass'])).toThrow(/valid profile id/)
  })

  it('starts the stored profile with its validated arguments, logs it, and exits 0 when winws exits cleanly', async () => {
    const { argv, log, logText } = setup()
    const started: string[][] = []
    const code = await run(argv, log, {
      isElevated: async () => true,
      loadProfiles: () => [profile],
      findWinws: async () => [],
      createActions: fakeActions(started)
    })
    expect(code).toBe(0)
    expect(started).toEqual([profile.args])
    const text = logText()
    expect(text).toContain('starting the bypass at sign-in: profile "roblox"')
    expect(text).toContain('winws started with profile "Roblox (owner preset)" (PID 4242)')
    expect(text).toContain('winws stdout: windivert initialized')
    expect(text).toContain('helper exiting with code 0')
  })

  it('does not read a session file or open a pipe', async () => {
    const { argv, log, dir } = setup()
    await run(argv, log, { isElevated: async () => true, loadProfiles: () => [profile], findWinws: async () => [], createActions: fakeActions([]) })
    expect(fs.existsSync(path.join(dir, 'helper-session.json'))).toBe(false)
    expect(fs.readFileSync(path.join(dir, 'helper.log'), 'utf8')).not.toMatch(/pipe/)
  })

  it('does not start a second winws when one is already running', async () => {
    const { argv, log, logText } = setup()
    const started: string[][] = []
    const code = await run(argv, log, {
      isElevated: async () => true,
      loadProfiles: () => [profile],
      findWinws: async () => [777],
      createActions: fakeActions(started)
    })
    expect(code).toBe(0)
    expect(started).toEqual([])
    expect(logText()).toMatch(/already running \(PID 777\); not starting a second one/)
  })

  it('exits 1 for an unknown profile, without starting anything', async () => {
    const { argv, log, logText } = setup(['--start-bypass=ghost'])
    const started: string[][] = []
    const code = await run(argv, log, { isElevated: async () => true, loadProfiles: () => [profile], findWinws: async () => [], createActions: fakeActions(started) })
    expect(code).toBe(1)
    expect(started).toEqual([])
    expect(logText()).toMatch(/no stored bypass profile "ghost"/)
  })

  it('exits 1 when the stored arguments are outside the allow-list (data.json was edited)', async () => {
    const { argv, log, logText } = setup()
    const started: string[][] = []
    const code = await run(argv, log, {
      isElevated: async () => true,
      loadProfiles: () => [{ ...profile, args: ['--wf-tcp=443', '--exec=calc.exe'] }],
      findWinws: async () => [],
      createActions: fakeActions(started)
    })
    expect(code).toBe(1)
    expect(started).toEqual([])
    expect(logText()).toMatch(/not on the allowed winws option list/)
  })

  it('exits 1 when not elevated', async () => {
    const { argv, log, logText } = setup()
    const started: string[][] = []
    const code = await run(argv, log, { isElevated: async () => false, loadProfiles: () => [profile], findWinws: async () => [], createActions: fakeActions(started) })
    expect(code).toBe(1)
    expect(started).toEqual([])
    expect(logText()).toMatch(/not elevated/)
  })

  it('exits 1 and says why when winws cannot start (for example the SHA-256 pin does not match)', async () => {
    const { argv, log, logText } = setup()
    const code = await run(argv, log, {
      isElevated: async () => true,
      loadProfiles: () => [profile],
      findWinws: async () => [],
      createActions: () => ({ handle: () => Promise.reject(new Error('winws.exe differs from the file recorded at setup')), stopAll: () => Promise.resolve() })
    })
    expect(code).toBe(1)
    expect(logText()).toMatch(/winws\.exe differs from the file recorded at setup/)
  })

  it('exits 1 without starting anything when the task carries no winws pin', async () => {
    const { argv, log, logText } = setup()
    const started: string[][] = []
    const unpinned = argv.filter((a) => !a.startsWith('--zapret-dir=') && !a.startsWith('--winws-sha256='))
    const code = await run(unpinned, log, { isElevated: async () => true, loadProfiles: () => [profile], findWinws: async () => [], createActions: fakeActions(started) })
    expect(code).toBe(1)
    expect(started).toEqual([])
    expect(logText()).toMatch(/no winws\.exe is pinned/)
  })

  it('exits 1 when winws dies with a failure code', async () => {
    const { argv, log } = setup()
    const code = await run(argv, log, { isElevated: async () => true, loadProfiles: () => [profile], findWinws: async () => [], createActions: fakeActions([], 3) })
    expect(code).toBe(1)
  })
})

describe('launchFromArgv', () => {
  const args = { dataDir: 'C:\\d', zapretDir: 'C:\\z', winwsSha256: 'a'.repeat(64) }
  it('packaged: exe only', () => {
    expect(launchFromArgv(['C:\\App\\gcc.exe', '--admin-helper'], args)).toMatchObject({ exePath: 'C:\\App\\gcc.exe', appPath: null })
  })
  it('development: electron.exe plus the app folder', () => {
    expect(launchFromArgv(['C:\\e\\electron.exe', 'C:\\dev\\gcc', '--admin-helper'], args)).toMatchObject({ exePath: 'C:\\e\\electron.exe', appPath: 'C:\\dev\\gcc' })
  })
  it('refuses a relative exe or app path', () => {
    expect(() => launchFromArgv(['gcc.exe', '--admin-helper'], args)).toThrow(/full exe path/)
    expect(() => launchFromArgv(['C:\\e\\electron.exe', '.', '--admin-helper'], args)).toThrow(/not a full path/)
  })
})
