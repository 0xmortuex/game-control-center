import { describe, expect, it } from 'vitest'
import { parseAppManifest, parseLibraryFolders, parseVdf, vdfObject, vdfString, VdfParseError } from '../src/main/library/vdf'

// Shaped like the files Steam writes (TAB indentation, escaped backslashes).
const LIBRARY_FOLDERS = `"libraryfolders"
{
\t"0"
\t{
\t\t"path"\t\t"C:\\\\Program Files (x86)\\\\Steam"
\t\t"label"\t\t""
\t\t"contentid"\t\t"1234567890123456789"
\t\t"totalsize"\t\t"511345397760"
\t\t"update_clean_bytes_tally"\t\t"123456789"
\t\t"time_last_update_corruption"\t\t"0"
\t\t"apps"
\t\t{
\t\t\t"228980"\t\t"264999381"
\t\t\t"730"\t\t"37483092814"
\t\t}
\t}
\t"1"
\t{
\t\t"path"\t\t"D:\\\\SteamLibrary"
\t\t"label"\t\t"Games"
\t\t"apps"
\t\t{
\t\t\t"1172470"\t\t"60000000000"
\t\t}
\t}
}
`

const OLD_LIBRARY_FOLDERS = `"LibraryFolders"
{
\t"TimeNextStatsReport"\t\t"1500000000"
\t"ContentStatsID"\t\t"-1234567890123456789"
\t"1"\t\t"E:\\\\Games\\\\Steam"
\t"2"\t\t"F:\\\\SteamApps"
}
`

const APPMANIFEST_CS2 = `"AppState"
{
\t"appid"\t\t"730"
\t"Universe"\t\t"1"
\t"LauncherPath"\t\t"C:\\\\Program Files (x86)\\\\Steam\\\\steam.exe"
\t"name"\t\t"Counter-Strike 2"
\t"StateFlags"\t\t"4"
\t"installdir"\t\t"Counter-Strike Global Offensive"
\t"LastUpdated"\t\t"1760000000"
\t"SizeOnDisk"\t\t"37483092814"
\t"buildid"\t\t"19000000"
\t"UserConfig"
\t{
\t\t"language"\t\t"english"
\t\t"BetaKey"\t\t"public"
\t}
\t"InstalledDepots"
\t{
\t\t"2347770"
\t\t{
\t\t\t"manifest"\t\t"1234567890"
\t\t\t"size"\t\t"1000"
\t\t}
\t}
}
`

describe('parseVdf', () => {
  it('reads nested blocks and unescapes backslashes', () => {
    const root = parseVdf(LIBRARY_FOLDERS)
    const folders = vdfObject(root, 'libraryfolders')
    expect(folders).toBeDefined()
    const zero = vdfObject(folders ?? {}, '0')
    expect(vdfString(zero ?? {}, 'path')).toBe('C:\\Program Files (x86)\\Steam')
    expect(vdfString(zero ?? {}, 'label')).toBe('')
  })

  it('handles comments, bare words, escaped quotes and a byte order mark', () => {
    const root = parseVdf('\ufeff// header\n"a" { "b" "say \\"hi\\"\\n" c d // tail\n}\n')
    const a = vdfObject(root, 'a')
    expect(vdfString(a ?? {}, 'b')).toBe('say "hi"\n')
    expect(vdfString(a ?? {}, 'c')).toBe('d')
  })

  it('looks keys up without regard to case', () => {
    const root = parseVdf('"AppState" { "AppID" "5" }')
    expect(vdfString(vdfObject(root, 'appstate') ?? {}, 'appid')).toBe('5')
  })

  it('raises a positioned error for broken files instead of returning half of one', () => {
    expect(() => parseVdf('"a" { "b" "c"')).toThrow(VdfParseError)
    expect(() => parseVdf('"a" "unterminated')).toThrow(/unterminated string/)
    expect(() => parseVdf('"a" }')).toThrow(/no value/)
    expect(() => parseVdf('{ "a" "b" }')).toThrow(/needs a name/)
    expect(() => parseVdf('"a" { "b" "c" } }')).toThrow(/unexpected closing brace/)
  })

  it('is not fooled by __proto__ keys', () => {
    const root = parseVdf('"__proto__" { "polluted" "yes" }')
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    expect(vdfString(vdfObject(root, '__proto__') ?? {}, 'polluted')).toBe('yes')
  })
})

describe('parseLibraryFolders', () => {
  it('lists the paths of the current format', () => {
    expect(parseLibraryFolders(LIBRARY_FOLDERS)).toEqual(['C:\\Program Files (x86)\\Steam', 'D:\\SteamLibrary'])
  })

  it('lists the paths of the old format', () => {
    expect(parseLibraryFolders(OLD_LIBRARY_FOLDERS)).toEqual(['E:\\Games\\Steam', 'F:\\SteamApps'])
  })

  it('fails loudly when it is not a library file', () => {
    expect(() => parseLibraryFolders('"AppState" { "appid" "1" }')).toThrow(/libraryfolders/)
  })
})

describe('parseAppManifest', () => {
  it('reads the id, name, install folder and state flags', () => {
    expect(parseAppManifest(APPMANIFEST_CS2)).toEqual({
      appId: 730,
      name: 'Counter-Strike 2',
      installDir: 'Counter-Strike Global Offensive',
      stateFlags: 4
    })
  })

  it('refuses a manifest without a numeric appid or an install folder', () => {
    expect(() => parseAppManifest('"AppState" { "appid" "abc" "installdir" "x" }')).toThrow(/appid/)
    expect(() => parseAppManifest('"AppState" { "appid" "5" }')).toThrow(/installdir/)
    expect(() => parseAppManifest('"Other" { }')).toThrow(/AppState/)
  })
})
