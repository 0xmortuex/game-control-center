import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { memorySnapshot, protectionReason, trimProcesses, type MemoryDeps, type ProtectionContext } from '../src/main/tools/memory'
import type { RawMemoryInfo, RawProcess } from '../src/main/tools/win32-tools'
import { acceptableExe, detectAll, detectLauncher, launchTool, LAUNCHERS, launcherDef, type DetectDeps, type SpawnFn } from '../src/main/tools/launchers'

const GB = 1024 * 1024 * 1024
const ctx: ProtectionContext = {
  systemRoot: 'C:\\Windows',
  ownPids: new Set([500]),
  ownExePath: 'C:\\Apps\\gcc\\Game Control Center.exe',
  gameExes: new Set(['arcraiders.exe']),
  gamePids: new Set([900])
}
const proc = (pid: number, name: string, path: string | null, ws: number | null = 100 * 1024 * 1024): RawProcess => ({ pid, name, path, workingSetBytes: ws, privateBytes: ws })

describe('memory protection deny-list', () => {
  it.each([
    [4, 'System', null],
    [600, 'csrss.exe', 'C:\\Windows\\System32\\csrss.exe'],
    [610, 'winlogon.exe', 'C:\\Windows\\System32\\winlogon.exe'],
    [620, 'services.exe', 'C:\\Windows\\System32\\services.exe'],
    [630, 'lsass.exe', 'C:\\Windows\\System32\\lsass.exe'],
    [640, 'MsMpEng.exe', 'C:\\ProgramData\\Microsoft\\Windows Defender\\Platform\\4.18\\MsMpEng.exe'],
    [650, 'vgc.exe', 'C:\\Program Files\\Riot Vanguard\\vgc.exe'],
    [660, 'EasyAntiCheat_EOS.exe', 'C:\\Program Files (x86)\\EasyAntiCheat_EOS\\EasyAntiCheat_EOS.exe'],
    [661, 'EasyAntiCheat.exe', 'D:\\Games\\X\\EasyAntiCheat.exe'],
    [670, 'BEService_x64.exe', 'C:\\Program Files (x86)\\Common Files\\BattlEye\\BEService_x64.exe'],
    [680, 'winws.exe', 'C:\\zapret\\winws.exe'],
    [500, 'Game Control Center.exe', 'C:\\Apps\\gcc\\Game Control Center.exe'],
    [900, 'SomeGame.exe', 'D:\\Games\\SomeGame.exe'],
    [901, 'ArcRaiders.exe', 'D:\\Games\\ArcRaiders\\ArcRaiders.exe'],
    [700, 'Strange.exe', null],
    [710, 'Something.exe', 'c:\\WINDOWS\\system32\\Something.exe']
  ])('refuses pid %i %s', (pid, name, path) => {
    expect(protectionReason({ pid, name, path }, ctx)).not.toBeNull()
  })

  it('refuses another process of this app by its exe path', () => {
    expect(protectionReason({ pid: 777, name: 'Game Control Center.exe', path: 'c:\\apps\\GCC\\game control center.exe' }, ctx)).toBe('this app')
  })

  it('allows an ordinary user app', () => {
    expect(protectionReason({ pid: 1234, name: 'chrome.exe', path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' }, ctx)).toBeNull()
    expect(protectionReason({ pid: 1235, name: 'Discord.exe', path: 'C:\\Users\\Fadi\\AppData\\Local\\Discord\\app-1\\Discord.exe' }, ctx)).toBeNull()
  })
})

function deps(procs: RawProcess[], over: Partial<MemoryDeps> = {}): MemoryDeps & { trimmed: number[] } {
  const trimmed: number[] = []
  const info: RawMemoryInfo = { totalBytes: 16 * GB, availableBytes: 4 * GB, committedBytes: 12 * GB, commitLimitBytes: 24 * GB, cacheBytes: 3 * GB }
  return {
    trimmed,
    readProcesses: () => procs.map((p) => ({ ...p })),
    readMemoryInfo: () => info,
    emptyWorkingSet: (pid) => {
      trimmed.push(pid)
      const p = procs.find((x) => x.pid === pid)
      if (p) p.workingSetBytes = Math.round((p.workingSetBytes ?? 0) / 10)
    },
    context: () => ctx,
    now: () => 1000,
    ...over
  }
}

describe('memory snapshot', () => {
  it('lists the biggest processes first with their protection reason', () => {
    const d = deps([proc(21, 'small.exe', 'C:\\x\\small.exe', 10), proc(22, 'big.exe', 'C:\\x\\big.exe', 900), proc(600, 'csrss.exe', 'C:\\Windows\\System32\\csrss.exe', 500), proc(7, 'unknown.exe', null, null)])
    const s = memorySnapshot(d)
    expect(s.processes.map((p) => p.name)).toEqual(['big.exe', 'csrss.exe', 'small.exe', 'unknown.exe'])
    expect(s.processes[0]?.protectedReason).toBeNull()
    expect(s.processes[1]?.protectedReason).toMatch(/Windows/)
    expect(s.totalBytes).toBe(16 * GB)
    expect(s.processCount).toBe(4)
  })
})

describe('trim', () => {
  it('trims only the chosen, allowed processes and reports the measured change', () => {
    const procs = [proc(10, 'chrome.exe', 'C:\\Chrome\\chrome.exe', 1000), proc(11, 'discord.exe', 'C:\\D\\discord.exe', 500)]
    const d = deps(procs)
    const r = trimProcesses([{ pid: 10, name: 'chrome.exe' }], d)
    expect(d.trimmed).toEqual([10])
    expect(r.items).toEqual([{ pid: 10, name: 'chrome.exe', ok: true, beforeBytes: 1000, afterBytes: 100, error: null }])
    expect(r.freedBytes).toBe(900)
  })

  it('refuses a protected process even when asked for by PID', () => {
    const d = deps([proc(600, 'csrss.exe', 'C:\\Windows\\System32\\csrss.exe'), proc(901, 'ArcRaiders.exe', 'D:\\G\\ArcRaiders.exe')])
    const r = trimProcesses(
      [
        { pid: 600, name: 'csrss.exe' },
        { pid: 901, name: 'ArcRaiders.exe' }
      ],
      d
    )
    expect(d.trimmed).toEqual([])
    expect(r.items.every((i) => !i.ok && /refused/.test(i.error ?? ''))).toBe(true)
    expect(r.freedBytes).toBe(0)
  })

  it('refuses when the PID now belongs to another program', () => {
    const d = deps([proc(10, 'something-else.exe', 'C:\\x\\a.exe')])
    const r = trimProcesses([{ pid: 10, name: 'chrome.exe' }], d)
    expect(d.trimmed).toEqual([])
    expect(r.items[0]?.error).toMatch(/gone|another program/)
  })

  it('reports a failed trim instead of hiding it, and continues', () => {
    const procs = [proc(10, 'a.exe', 'C:\\a.exe', 100), proc(11, 'b.exe', 'C:\\b.exe', 100)]
    const d = deps(procs, {
      emptyWorkingSet: (pid) => {
        if (pid === 10) throw new Error('Access denied')
      }
    })
    const r = trimProcesses(
      [
        { pid: 10, name: 'a.exe' },
        { pid: 11, name: 'b.exe' }
      ],
      d
    )
    expect(r.items.find((i) => i.pid === 10)).toMatchObject({ ok: false, error: 'Access denied' })
    expect(r.items.find((i) => i.pid === 11)?.ok).toBe(true)
  })

  it('needs at least one process and at most 50', () => {
    expect(() => trimProcesses([], deps([]))).toThrow(/no process/)
    const many = Array.from({ length: 51 }, (_, i) => ({ pid: 100 + i, name: 'a.exe' }))
    expect(() => trimProcesses(many, deps([]))).toThrow(/at most 50/)
  })
})

// ---- launchers -------------------------------------------------------------
function detectDeps(files: string[], over: Partial<DetectDeps> = {}): DetectDeps {
  const set = new Set(files.map((f) => f.toLowerCase()))
  return {
    isFile: (p) => set.has(p.toLowerCase()),
    readUninstallEntries: async () => [],
    listShortcuts: async () => [],
    resolveShortcut: () => null,
    env: { programFiles: null, programFilesX86: null },
    ...over
  }
}

describe('launcher detection', () => {
  it('finds each tool at its fixed path', async () => {
    const all = await detectAll(
      detectDeps([
        'C:\\Program Files (x86)\\Wise\\Wise Disk Cleaner\\WiseDiskCleaner.exe',
        'C:\\Program Files\\WizTree\\WizTree64.exe',
        'C:\\Program Files\\Wise\\Wise Memory Optimizer\\WiseMemoryOptimzer.exe'
      ])
    )
    expect(all.map((a) => [a.id, a.installed, a.source])).toEqual([
      ['wise-disk-cleaner', true, 'fixed-path'],
      ['wiztree', true, 'fixed-path'],
      ['wise-memory-optimizer', true, 'fixed-path']
    ])
  })

  it('reports "not installed" with the vendor when nothing is found', async () => {
    const all = await detectAll(detectDeps([]))
    expect(all.every((a) => !a.installed && a.path === null && a.vendor.length > 0)).toBe(true)
    expect(all.find((a) => a.id === 'wiztree')?.vendor).toBe('Antibody Software')
  })

  it('finds a tool through the uninstall registry entry', async () => {
    const exe = 'D:\\Tools\\WizTree\\WizTree64.exe'
    const d = detectDeps([exe], {
      readUninstallEntries: async () => [
        { displayName: 'Something Else', installLocation: 'D:\\Nope', displayIcon: null },
        { displayName: 'WizTree 4.26', installLocation: 'D:\\Tools\\WizTree\\', displayIcon: null }
      ]
    })
    expect(await detectLauncher(launcherDef('wiztree'), d)).toEqual({ path: exe, source: 'registry' })
  })

  it('reads the exe from DisplayIcon when InstallLocation is empty', async () => {
    const exe = 'E:\\Wise\\Wise Disk Cleaner\\WiseDiskCleaner.exe'
    const d = detectDeps([exe], {
      readUninstallEntries: async () => [{ displayName: 'Wise Disk Cleaner 11.0', installLocation: null, displayIcon: `"${exe}",0` }]
    })
    expect(await detectLauncher(launcherDef('wise-disk-cleaner'), d)).toEqual({ path: exe, source: 'registry' })
  })

  it('finds a tool through a Start menu shortcut', async () => {
    const exe = 'F:\\Apps\\Wise\\WiseMemoryOptimzer.exe'
    const d = detectDeps([exe], {
      listShortcuts: async () => ['C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Wise\\Wise Memory Optimizer.lnk', 'C:\\x\\Other.lnk'],
      resolveShortcut: (l) => (l.includes('Wise Memory') ? exe : 'C:\\Windows\\notepad.exe')
    })
    expect(await detectLauncher(launcherDef('wise-memory-optimizer'), d)).toEqual({ path: exe, source: 'start-menu' })
  })

  it('also looks under this PC\'s real Program Files folder', async () => {
    const exe = 'D:\\PF\\WizTree\\WizTree64.exe'
    const d = detectDeps([exe], { env: { programFiles: 'D:\\PF', programFilesX86: null } })
    expect((await detectLauncher(launcherDef('wiztree'), d))?.path).toBe(exe)
  })
})

describe('launcher refusal', () => {
  const def = launcherDef('wiztree')
  const exists = (): boolean => true
  it.each([
    ['another program in the right folder', 'C:\\Program Files\\WizTree\\evil.exe'],
    ['a similar name', 'C:\\Program Files\\WizTree\\WizTree64.exe.bat'],
    ['another allow-listed tool\'s exe', 'C:\\Program Files\\Wise\\WiseDiskCleaner.exe'],
    ['a relative path', 'WizTree64.exe'],
    ['a UNC path', '\\\\server\\share\\WizTree64.exe'],
    ['a traversal', 'C:\\Program Files\\WizTree\\..\\..\\Windows\\WizTree64.exe'],
    ['a stream name', 'C:\\Program Files\\WizTree\\WizTree64.exe:evil'],
    ['a directory named like the exe', 'C:\\Program Files\\WizTree\\WizTree64.exe\\']
  ])('refuses %s', (_label, p) => {
    expect(acceptableExe(def, p, exists)).toBeNull()
  })

  it('refuses a path that does not exist or is not a file', () => {
    expect(acceptableExe(def, 'C:\\Program Files\\WizTree\\WizTree64.exe', () => false)).toBeNull()
  })

  it('accepts the exact names in any case', () => {
    expect(acceptableExe(def, 'c:\\program files\\wiztree\\WIZTREE64.EXE', exists)).toBe('c:\\program files\\wiztree\\WIZTREE64.EXE')
  })

  it('has only the owner\'s three tools on the list', () => {
    expect(LAUNCHERS.flatMap((l) => l.exeNames).sort()).toEqual(['WiseDiskCleaner.exe', 'WiseMemoryOptimizer.exe', 'WiseMemoryOptimzer.exe', 'WizTree.exe', 'WizTree64.exe'])
    expect(() => launcherDef('cmd')).toThrow(/unknown tool/)
  })
})

function fakeSpawn(behaviour: 'ok' | { error: NodeJS.ErrnoException }): { spawn: SpawnFn; calls: { file: string; args: readonly string[]; options: Record<string, unknown> }[] } {
  const calls: { file: string; args: readonly string[]; options: Record<string, unknown> }[] = []
  const spawn = ((file: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ file, args, options })
    const child = new EventEmitter() as EventEmitter & { unref: () => void }
    child.unref = () => undefined
    queueMicrotask(() => {
      if (behaviour === 'ok') child.emit('spawn')
      else child.emit('error', behaviour.error)
    })
    return child
  }) as unknown as SpawnFn
  return { spawn, calls }
}

describe('launching', () => {
  const exe = 'C:\\Program Files\\WizTree\\WizTree64.exe'
  it('starts the exe detached, without a shell and without arguments', async () => {
    const { spawn, calls } = fakeSpawn('ok')
    const started = await launchTool('wiztree', detectDeps([exe]), spawn)
    expect(started).toBe(exe)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ file: exe, args: [], options: { shell: false, detached: true, stdio: 'ignore' } })
  })

  it('refuses an unknown tool id without starting anything', async () => {
    const { spawn, calls } = fakeSpawn('ok')
    await expect(launchTool('powershell', detectDeps([exe]), spawn)).rejects.toThrow(/unknown tool/)
    expect(calls).toHaveLength(0)
  })

  it('says "not installed" with the vendor and starts nothing', async () => {
    const { spawn, calls } = fakeSpawn('ok')
    await expect(launchTool('wiztree', detectDeps([]), spawn)).rejects.toThrow(/WizTree \(Antibody Software\) is not installed/)
    expect(calls).toHaveLength(0)
  })

  it('explains a start that needs administrator rights', async () => {
    const { spawn } = fakeSpawn({ error: Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' }) })
    await expect(launchTool('wiztree', detectDeps([exe]), spawn)).rejects.toThrow(/administrator rights/)
  })

  it('raises any other start failure', async () => {
    const { spawn } = fakeSpawn({ error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) })
    await expect(launchTool('wiztree', detectDeps([exe]), spawn)).rejects.toThrow(/could not be started: spawn ENOENT/)
  })
})
