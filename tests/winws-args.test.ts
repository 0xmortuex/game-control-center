import { describe, expect, it } from 'vitest'
import {
  buildWinwsCommand,
  DISCORD_PRESET_ARGS,
  hostlistsOf,
  parseBatPreset,
  ROBLOX_PRESET_ARGS,
  tokenizeCommandLine,
  validateWinwsArgs,
  WinwsArgError
} from '../src/main/bypass/winws-args'

const ZAPRET = 'C:\\zapret-v72.10'
const BIN = 'C:\\zapret-v72.10\\binaries\\windows-x86_64'

// Copy of the owner's roblox.bat (C:\zapret-v72.10\roblox.bat) as of setup.
const ROBLOX_BAT = [
  '@echo off',
  'title Zapret Roblox - Superonline',
  'rem Already running (started at sign-in or from the Start menu): do nothing,',
  'rem a second winws.exe would fight the first.',
  'tasklist /FI "IMAGENAME eq winws.exe" 2>nul | find /I "winws.exe" >nul && exit /b 0',
  'cd /d "C:\\zapret-v72.10\\binaries\\windows-x86_64"',
  '',
  'start "" /min winws.exe ^',
  '  --wf-tcp=443 ^',
  '  --filter-tcp=443 ^',
  '  --hostlist="%CD%\\list.txt" ^',
  '  --dpi-desync=fake,split2 ^',
  '  --dpi-desync-split-pos=2 ^',
  '  --dpi-desync-split-seqovl=1 ^',
  '  --dpi-desync-fooling=md5sig ^',
  '  --dpi-desync-repeats=6',
  ''
].join('\r\n')

describe('parseBatPreset', () => {
  it("extracts the owner's Roblox preset exactly", () => {
    expect(parseBatPreset(ROBLOX_BAT)).toEqual([...ROBLOX_PRESET_ARGS])
  })

  it('ignores the tasklist guard line and rem lines', () => {
    const args = parseBatPreset(ROBLOX_BAT)
    expect(args.some((a) => a.includes('IMAGENAME'))).toBe(false)
  })

  it('throws when there is no winws command', () => {
    expect(() => parseBatPreset('@echo off\r\necho hi\r\n')).toThrow(WinwsArgError)
  })

  it('throws on batch variables it cannot resolve', () => {
    expect(() => parseBatPreset('winws.exe --hostlist=%USERPROFILE%\\x.txt')).toThrow(/batch variable/)
  })
})

describe('tokenizeCommandLine', () => {
  it('honours quotes and removes them', () => {
    expect(tokenizeCommandLine('a "b c" --x="d e"')).toEqual(['a', 'b c', '--x=d e'])
  })
  it('rejects unbalanced quotes', () => {
    expect(() => tokenizeCommandLine('a "b')).toThrow(WinwsArgError)
  })
})

describe('validateWinwsArgs', () => {
  it('accepts the Roblox and Discord presets and makes the hostlist absolute', () => {
    const r = validateWinwsArgs(ROBLOX_PRESET_ARGS, ZAPRET)
    expect(r).toContain(`--hostlist=${BIN}\\list.txt`)
    expect(r).toContain('--dpi-desync-repeats=6')
    expect(validateWinwsArgs(DISCORD_PRESET_ARGS, ZAPRET)).toHaveLength(DISCORD_PRESET_ARGS.length)
  })

  it('rejects options that are not on the allow-list', () => {
    expect(() => validateWinwsArgs(['--wf-save=out.txt'], ZAPRET)).toThrow(/not on the allowed/)
    expect(() => validateWinwsArgs(['--pidfile=x'], ZAPRET)).toThrow(WinwsArgError)
    expect(() => validateWinwsArgs(['--wf-raw=@filter.txt'], ZAPRET)).toThrow(WinwsArgError)
  })

  it('rejects things that are not options', () => {
    expect(() => validateWinwsArgs(['@config.txt'], ZAPRET)).toThrow(/not a --option/)
    expect(() => validateWinwsArgs(['calc.exe'], ZAPRET)).toThrow(WinwsArgError)
  })

  it('rejects files outside the Zapret folder', () => {
    expect(() => validateWinwsArgs(['--hostlist=..\\..\\..\\Windows\\win.ini'], ZAPRET)).toThrow(/outside the Zapret folder/)
    expect(() => validateWinwsArgs(['--hostlist=C:\\Windows\\win.ini'], ZAPRET)).toThrow(/outside/)
    expect(() => validateWinwsArgs(['--ipset=D:\\x.txt'], ZAPRET)).toThrow(/outside/)
  })

  it('accepts files elsewhere inside the Zapret folder', () => {
    const r = validateWinwsArgs(['--hostlist=..\\..\\files\\list.txt'], ZAPRET)
    expect(r[0]).toBe('--hostlist=C:\\zapret-v72.10\\files\\list.txt')
  })

  it('rejects shell metacharacters in values', () => {
    expect(() => validateWinwsArgs(['--dpi-desync=fake&calc'], ZAPRET)).toThrow(/not allowed/)
    expect(() => validateWinwsArgs(['--wf-tcp=443|x'], ZAPRET)).toThrow(/not allowed/)
  })

  it('accepts hex fake payloads and flags', () => {
    expect(validateWinwsArgs(['--dpi-desync-fake-tls=0x00ff', '--new', '--debug'], ZAPRET)).toEqual(['--dpi-desync-fake-tls=0x00ff', '--new', '--debug'])
  })

  it('rejects empty and oversized lists', () => {
    expect(() => validateWinwsArgs([], ZAPRET)).toThrow(/at least one/)
    expect(() => validateWinwsArgs(Array(61).fill('--new'), ZAPRET)).toThrow(/too many/)
  })
})

describe('buildWinwsCommand', () => {
  it('points at winws.exe in the binaries folder and runs there', () => {
    const c = buildWinwsCommand(ZAPRET, ROBLOX_PRESET_ARGS)
    expect(c.exe).toBe(`${BIN}\\winws.exe`)
    expect(c.cwd).toBe(BIN)
    expect(c.args[0]).toBe('--wf-tcp=443')
  })
})

describe('hostlistsOf', () => {
  it('lists hostlist values', () => {
    expect(hostlistsOf(ROBLOX_PRESET_ARGS)).toEqual(['list.txt'])
  })
})
