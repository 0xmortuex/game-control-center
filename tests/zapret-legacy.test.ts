/**
 * "Other bypass starters": parsers and matching against FIXTURES only. These
 * strings reproduce the shape of the owner's real task file
 * (Zapret-Roblox.task-backup.xml) and roblox.bat; nothing here reads this PC.
 */
import { describe, expect, it } from 'vitest'
import {
  deleteCommandFor,
  detectLegacy,
  parseRegQuery,
  parseTasksXml,
  parseWinwsProcessesJson,
  type LegacyProbe,
  type StartupItem
} from '../src/main/zapret/legacy'

/** The owner's real task, same element structure as C:\zapret-v72.10\Zapret-Roblox.task-backup.xml. */
const OWNER_TASK = `<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>DPI bypass for Roblox</Description>
    <URI>\\Zapret-Roblox</URI>
  </RegistrationInfo>
  <Principals>
    <Principal id="Author">
      <UserId>S-1-5-21-2195970716-2979504007-4125265674-1001</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
  </Settings>
  <Triggers>
    <LogonTrigger />
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>C:\\zapret-v72.10\\roblox.bat</Command>
      <WorkingDirectory>C:\\zapret-v72.10</WorkingDirectory>
    </Exec>
  </Actions>
</Task>`

/** The second duplicate the owner has: "Zapret Roblox Bypass", running winws through cmd. */
const OWNER_TASK_2 = `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><URI>\\Zapret Roblox Bypass</URI></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
  <Actions Context="Author">
    <Exec>
      <Command>cmd.exe</Command>
      <Arguments>/c &quot;C:\\zapret-v72.10\\roblox.bat&quot;</Arguments>
    </Exec>
  </Actions>
</Task>`

const OTHER_TASKS = `
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><URI>\\Microsoft\\Windows\\Defrag\\ScheduledDefrag</URI></RegistrationInfo>
  <Actions Context="System"><Exec><Command>%windir%\\system32\\defrag.exe</Command><Arguments>-c -h -o -$</Arguments></Exec></Actions>
</Task>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><URI>\\Direct winws</URI></RegistrationInfo>
  <Triggers><BootTrigger><Enabled>true</Enabled></BootTrigger></Triggers>
  <Actions Context="Author"><Exec><Command>C:\\zapret-v72.10\\binaries\\windows-x86_64\\winws.exe</Command><Arguments>--wf-tcp=443 --filter-tcp=443</Arguments></Exec></Actions>
</Task>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><URI>\\Roblox &amp; friends</URI></RegistrationInfo>
  <Actions Context="Author"><Exec><Command>D:\\autostart\\roblox-start.bat</Command></Exec></Actions>
</Task>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><URI>\\Backup notes</URI></RegistrationInfo>
  <Actions Context="Author"><Exec><Command>D:\\autostart\\notes.bat</Command></Exec></Actions>
</Task>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><URI>\\Game Control Center Helper</URI></RegistrationInfo>
  <Actions Context="Author"><Exec><Command>C:\\Program Files\\Game Control Center\\Game Control Center.exe</Command><Arguments>--admin-helper --data-dir=C:\\Users\\me\\AppData\\Roaming\\game-control-center --zapret-dir=C:\\zapret-v72.10 --winws-sha256=${'a'.repeat(64)}</Arguments></Exec></Actions>
</Task>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><URI>\\Game Control Center Bypass</URI></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>
  <Actions Context="Author"><Exec><Command>C:\\Program Files\\Game Control Center\\Game Control Center.exe</Command><Arguments>--admin-helper --data-dir=C:\\d --zapret-dir=C:\\zapret-v72.10 --winws-sha256=${'a'.repeat(64)} --start-bypass=roblox</Arguments></Exec></Actions>
</Task>`

/** The owner's roblox.bat with its duplicate-run guard. */
const ROBLOX_BAT = `@echo off
title Zapret Roblox - Superonline
rem Already running (started at sign-in or from the Start menu): do nothing,
rem a second winws.exe would fight the first.
tasklist /FI "IMAGENAME eq winws.exe" 2>nul | find /I "winws.exe" >nul && exit /b 0
cd /d "C:\\zapret-v72.10\\binaries\\windows-x86_64"

start "" /min winws.exe ^
  --wf-tcp=443 ^
  --filter-tcp=443 ^
  --hostlist="%CD%\\list.txt" ^
  --dpi-desync=fake,split2`

const emptyProbe: LegacyProbe = {
  tasksXml: async () => '',
  readTextFile: async () => null,
  startupItems: async () => [],
  runKeys: async () => [],
  winwsProcesses: async () => []
}
const now = (): Date => new Date('2026-10-12T10:00:00Z')

describe('scheduled task parsing', () => {
  it('reads the owner\'s real task shape (single task, empty LogonTrigger)', () => {
    const [t] = parseTasksXml(OWNER_TASK)
    expect(t).toMatchObject({
      uri: '\\Zapret-Roblox',
      description: 'DPI bypass for Roblox',
      triggers: ['LogonTrigger'],
      runLevel: 'HighestAvailable',
      actions: [{ command: 'C:\\zapret-v72.10\\roblox.bat', arguments: null, workingDirectory: 'C:\\zapret-v72.10' }]
    })
  })

  it('reads many tasks from a <Tasks> wrapper, UTF-16 text and XML entities', () => {
    const wrapped = `<?xml version="1.0" encoding="UTF-16"?>\n<Tasks>${OWNER_TASK_2}${OTHER_TASKS}</Tasks>`
    const wide = wrapped.split('').join('\u0000')
    const tasks = parseTasksXml(wide)
    expect(tasks.map((t) => t.uri)).toContain('\\Zapret Roblox Bypass')
    expect(tasks.find((t) => t.uri === '\\Zapret Roblox Bypass')?.actions[0]?.arguments).toBe('/c "C:\\zapret-v72.10\\roblox.bat"')
    expect(tasks.find((t) => t.uri === '\\Roblox & friends')).toBeDefined()
  })
})

describe('registry and process parsing', () => {
  it('reads reg query output', () => {
    const out = [
      '',
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      '    OneDrive    REG_SZ    "C:\\Users\\me\\AppData\\Local\\Microsoft\\OneDrive\\OneDrive.exe" /background',
      '    ZapretStart    REG_SZ    "C:\\zapret-v72.10\\roblox.bat"',
      ''
    ].join('\r\n')
    expect(parseRegQuery(out, 'HKCU')).toEqual([
      { hive: 'HKCU', key: 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', name: 'OneDrive', value: '"C:\\Users\\me\\AppData\\Local\\Microsoft\\OneDrive\\OneDrive.exe" /background' },
      { hive: 'HKCU', key: 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', name: 'ZapretStart', value: '"C:\\zapret-v72.10\\roblox.bat"' }
    ])
  })

  it('reads nothing, one object or an array of processes', () => {
    expect(parseWinwsProcessesJson('')).toEqual([])
    const one = parseWinwsProcessesJson('{"ProcessId":10,"ParentProcessId":4,"ExecutablePath":"C:\\\\z\\\\winws.exe","CommandLine":"winws.exe --wf-tcp=443","ParentName":"cmd.exe","ParentCommandLine":"cmd.exe /c roblox.bat"}')
    expect(one).toEqual([{ pid: 10, parentPid: 4, parentName: 'cmd.exe', parentCommandLine: 'cmd.exe /c roblox.bat', commandLine: 'winws.exe --wf-tcp=443', path: 'C:\\z\\winws.exe' }])
    expect(parseWinwsProcessesJson('[{"ProcessId":1},{"ProcessId":2}]').map((p) => p.pid)).toEqual([1, 2])
    expect(() => parseWinwsProcessesJson('{"Name":"x"}')).toThrow(/no ProcessId/)
  })
})

describe('delete commands (for the owner to run, never run by the app)', () => {
  it('builds the exact schtasks command for ordinary names', () => {
    expect(deleteCommandFor('Zapret-Roblox')).toBe('schtasks /delete /tn "Zapret-Roblox" /f')
    expect(deleteCommandFor('Zapret Roblox Bypass')).toBe('schtasks /delete /tn "Zapret Roblox Bypass" /f')
    expect(deleteCommandFor('Folder\\Zapret (old)')).toBe('schtasks /delete /tn "Folder\\Zapret (old)" /f')
  })

  it('builds nothing for names with characters a shell could act on', () => {
    expect(deleteCommandFor('Roblox & friends')).toBeNull()
    expect(deleteCommandFor('x" & calc & "')).toBeNull()
    expect(deleteCommandFor('%COMSPEC%')).toBeNull()
    expect(deleteCommandFor('a|b')).toBeNull()
    expect(deleteCommandFor('a^b')).toBeNull()
  })
})

describe('detectLegacy with fixtures', () => {
  const probe: LegacyProbe = {
    tasksXml: async () => `<Tasks>${OWNER_TASK}${OWNER_TASK_2}${OTHER_TASKS}</Tasks>`,
    readTextFile: async (f) => (f === 'D:\\autostart\\roblox-start.bat' ? ROBLOX_BAT : f === 'D:\\autostart\\notes.bat' ? '@echo off\necho hello' : null),
    startupItems: async (): Promise<StartupItem[]> => [
      { file: 'Zapret Roblox.lnk', dir: 'C:\\Users\\me\\Startup', content: null },
      { file: 'bypass.bat', dir: 'C:\\Users\\me\\Startup', content: ROBLOX_BAT },
      { file: 'notes.txt', dir: 'C:\\Users\\me\\Startup', content: 'shopping list' },
      { file: 'Discord.lnk', dir: 'C:\\Users\\me\\Startup', content: null }
    ],
    runKeys: async () => parseRegQuery(['HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '    OneDrive    REG_SZ    C:\\od.exe', '    ZapretStart    REG_SZ    "C:\\zapret-v72.10\\roblox.bat"'].join('\r\n'), 'HKCU'),
    winwsProcesses: async () => [
      { pid: 5120, parentPid: 900, parentName: 'cmd.exe', parentCommandLine: 'cmd.exe /c "C:\\zapret-v72.10\\roblox.bat"', commandLine: 'winws.exe --wf-tcp=443 --filter-tcp=443', path: 'C:\\zapret-v72.10\\binaries\\windows-x86_64\\winws.exe' },
      { pid: 6000, parentPid: 800, parentName: 'Game Control Center.exe', parentCommandLine: '"C:\\Program Files\\Game Control Center\\Game Control Center.exe" --admin-helper --data-dir=C:\\d', commandLine: 'winws.exe --wf-tcp=443', path: null }
    ]
  }

  it('finds the owner\'s two tasks, the direct winws task, a .bat that starts winws, startup items, a Run key and both processes', async () => {
    const r = await detectLegacy(probe, { autostartRegistered: false, now })
    expect(r.problems).toEqual([])
    const byKindName = r.items.map((i) => `${i.kind}:${i.name}`)
    expect(byKindName).toEqual([
      'scheduled-task:Zapret-Roblox',
      'scheduled-task:Zapret Roblox Bypass',
      'scheduled-task:Direct winws',
      'scheduled-task:Roblox & friends',
      'startup-item:Zapret Roblox.lnk',
      'startup-item:bypass.bat',
      'run-key:ZapretStart',
      'process:winws.exe (PID 5120)',
      'process:winws.exe (PID 6000)'
    ])
  })

  it('does not list unrelated tasks, plain scripts, or the app\'s own tasks', async () => {
    const r = await detectLegacy(probe, { autostartRegistered: false, now })
    const names = r.items.map((i) => i.name)
    expect(names).not.toContain('Microsoft\\Windows\\Defrag\\ScheduledDefrag')
    expect(names).not.toContain('Backup notes')
    expect(names).not.toContain('Game Control Center Helper')
    expect(names).not.toContain('Game Control Center Bypass')
    expect(names).not.toContain('notes.txt')
    expect(names).not.toContain('Discord.lnk')
    expect(names).not.toContain('OneDrive')
  })

  it('explains why each was listed and gives the exact delete command only for tasks with a safe name', async () => {
    const r = await detectLegacy(probe, { autostartRegistered: false, now })
    const get = (name: string) => r.items.find((i) => i.name === name)
    expect(get('Zapret-Roblox')).toMatchObject({
      deleteCommand: 'schtasks /delete /tn "Zapret-Roblox" /f',
      reason: 'its action runs a .bat file in a Zapret folder. Trigger: LogonTrigger.',
      ownedByApp: false
    })
    expect(get('Zapret Roblox Bypass')?.deleteCommand).toBe('schtasks /delete /tn "Zapret Roblox Bypass" /f')
    expect(get('Direct winws')?.reason).toMatch(/runs winws\.exe/)
    expect(get('Direct winws')?.deleteCommand).toBe('schtasks /delete /tn "Direct winws" /f')
    expect(get('Roblox & friends')?.reason).toMatch(/its \.bat file starts winws\.exe/)
    expect(get('Roblox & friends')?.deleteCommand).toBeNull()
    expect(get('Roblox & friends')?.advice).toMatch(/Task Scheduler window/)
    expect(get('Zapret-Roblox')?.advice).toMatch(/remove it in Task Scheduler once the app's autostart is on/)
    expect(r.deleteCommands).toBe(
      ['schtasks /delete /tn "Zapret-Roblox" /f', 'schtasks /delete /tn "Zapret Roblox Bypass" /f', 'schtasks /delete /tn "Direct winws" /f'].join('\r\n')
    )
  })

  it('shows the parent process and marks winws started by the app\'s own helper', async () => {
    const r = await detectLegacy(probe, { autostartRegistered: null, now })
    const external = r.items.find((i) => i.name === 'winws.exe (PID 5120)')
    expect(external?.detail).toContain('started by cmd.exe (PID 900)')
    expect(external?.detail).toContain('roblox.bat')
    expect(external?.ownedByApp).toBe(false)
    expect(r.items.find((i) => i.name === 'winws.exe (PID 6000)')?.ownedByApp).toBe(true)
  })

  it('warns that several starters start the bypass twice', async () => {
    const r = await detectLegacy(probe, { autostartRegistered: true, now })
    expect(r.duplicateWarning).toMatch(/start the same bypass more than once/)
  })

  it('warns about one leftover starter when the app\'s autostart is on, and not when it is off', async () => {
    const one: LegacyProbe = { ...emptyProbe, tasksXml: async () => OWNER_TASK }
    expect((await detectLegacy(one, { autostartRegistered: true, now })).duplicateWarning).toMatch(/twice/)
    expect((await detectLegacy(one, { autostartRegistered: false, now })).duplicateWarning).toBeNull()
  })

  it('reports a part that could not be read instead of hiding it', async () => {
    const broken: LegacyProbe = { ...probe, tasksXml: () => Promise.reject(new Error('Access is denied.')), runKeys: () => Promise.reject(new Error('reg failed')) }
    const r = await detectLegacy(broken, { autostartRegistered: false, now })
    expect(r.problems).toEqual(['Scheduled tasks could not be read: Access is denied.', 'Run keys could not be read: reg failed'])
    expect(r.items.some((i) => i.kind === 'startup-item')).toBe(true) // the other parts still run
  })

  it('marks the app\'s own task as its own and offers no delete command for it', async () => {
    const own = `<Task><RegistrationInfo><URI>\\Game Control Center Bypass</URI></RegistrationInfo>
      <Actions><Exec><Command>C:\\App\\gcc.exe</Command><Arguments>--run C:\\zapret\\binaries\\windows-x86_64\\winws.exe</Arguments></Exec></Actions></Task>`
    const r = await detectLegacy({ ...emptyProbe, tasksXml: async () => own }, { autostartRegistered: true, now })
    expect(r.items).toHaveLength(1)
    expect(r.items[0]).toMatchObject({ ownedByApp: true, deleteCommand: null })
    expect(r.deleteCommands).toBe('')
    expect(r.duplicateWarning).toBeNull()
  })

  it('finds nothing on a clean PC', async () => {
    const r = await detectLegacy(emptyProbe, { autostartRegistered: false, now })
    expect(r).toMatchObject({ items: [], problems: [], duplicateWarning: null, deleteCommands: '' })
  })

  it('never calls anything that changes the PC: the probe has read methods only', () => {
    expect(Object.keys(emptyProbe).sort()).toEqual(['readTextFile', 'runKeys', 'startupItems', 'tasksXml', 'winwsProcesses'])
  })
})
