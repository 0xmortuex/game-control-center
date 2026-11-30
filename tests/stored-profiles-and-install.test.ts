/**
 * Two small modules no test used to import, both on the risky side: what the elevated helper reads at
 * logon (the stored bypass profiles, straight from data.json) and what the install button hands to the
 * elevated task (the launch spec: which program, which folder, which winws.exe hash).
 * Nothing here elevates, starts a task or touches the registry: only the pure parts are driven.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { winwsExePath } from '../src/main/bypass/winws-args'
import { helperLaunchSpec, type InstallContext } from '../src/main/helper/install'
import { buildHelperArguments, buildHelperTaskXml } from '../src/main/helper/setup'
import { InvalidDataFileError } from '../src/main/json-file'
import { readStoredProfiles } from '../src/main/zapret/stored-profiles'
import { legacyDefaultData } from './legacy-data'

const dirs: string[] = []
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-stored-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('the profiles the helper reads at logon', () => {
  it('reads the bypass profiles of a current data.json', () => {
    const dir = tmp()
    const d = legacyDefaultData()
    fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(d))
    expect(readStoredProfiles(dir)).toEqual(d.bypassProfiles)
  })

  it('reads an older (version 1) file too: only the profiles part matters', () => {
    const dir = tmp()
    const d = legacyDefaultData()
    fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ version: 1, settings: {}, bypassProfiles: d.bypassProfiles, games: [] }))
    expect(readStoredProfiles(dir).map((p) => p.id)).toEqual(d.bypassProfiles.map((p) => p.id))
  })

  it('a missing file raises with the path instead of starting nothing silently', () => {
    const dir = tmp()
    expect(() => readStoredProfiles(dir)).toThrow(/data\.json does not exist/)
  })

  it('a damaged file raises (it is never replaced by an empty list)', () => {
    const dir = tmp()
    fs.writeFileSync(path.join(dir, 'data.json'), '{ not json')
    expect(() => readStoredProfiles(dir)).toThrow(InvalidDataFileError)
  })

  it('a profile that breaks the rules raises naming the first problem', () => {
    const dir = tmp()
    fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ bypassProfiles: [{ id: 'x', name: '', args: [], builtIn: false }] }))
    expect(() => readStoredProfiles(dir)).toThrow(/bypassProfiles\.0/)
  })

  it('more profiles than the app allows raises', () => {
    const dir = tmp()
    const p = legacyDefaultData().bypassProfiles[0]
    if (!p) throw new Error('no default profile')
    fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ bypassProfiles: Array.from({ length: 31 }, (_, i) => ({ ...p, id: `p${i}` })) }))
    expect(() => readStoredProfiles(dir)).toThrow(InvalidDataFileError)
  })
})

describe('the helper launch spec the install button uses', () => {
  const ctx = (zapretDir: string, over: Partial<InstallContext> = {}): InstallContext => ({
    isPackaged: true,
    execPath: 'C:\\Apps\\GCC\\Game Control Center.exe',
    appPath: 'C:\\Dev\\gcc',
    dataDir: 'C:\\Users\\x\\AppData\\Roaming\\game-control-center',
    zapretDir,
    importedWinwsSha256: null,
    ...over
  })
  const sha = (text: string): string => crypto.createHash('sha256').update(text).digest('hex')

  it('sets up without Zapret: no winws.exe in the folder means no pin, and the task carries no Zapret arguments', () => {
    const zapret = tmp() // empty, like a fresh install's own (not yet imported) copy
    const spec = helperLaunchSpec(ctx(zapret))
    expect(spec).toMatchObject({ zapretDir: null, winwsSha256: null, exePath: 'C:\\Apps\\GCC\\Game Control Center.exe' })
    const args = buildHelperArguments(spec)
    expect(args).toContain('--admin-helper')
    expect(args).not.toContain('--zapret-dir')
    expect(args).not.toContain('--winws-sha256')
    expect(buildHelperTaskXml(spec, 'S-1-5-21-1-2-3-1001')).toContain('<RunLevel>HighestAvailable</RunLevel>')
  })

  it('the folder from a fresh install that does not exist at all is fine too', () => {
    expect(helperLaunchSpec(ctx(path.join(tmp(), 'zapret'))).winwsSha256).toBeNull()
  })

  it('pins the winws.exe confirmed at import when the file still matches it', () => {
    const zapret = tmp()
    const exe = winwsExePath(zapret)
    fs.mkdirSync(path.dirname(exe), { recursive: true })
    fs.writeFileSync(exe, 'imported winws')
    expect(helperLaunchSpec(ctx(zapret, { importedWinwsSha256: sha('imported winws') })).winwsSha256).toBe(sha('imported winws'))
  })

  it('refuses to pin a winws.exe that differs from the one confirmed at import', () => {
    const zapret = tmp()
    const exe = winwsExePath(zapret)
    fs.mkdirSync(path.dirname(exe), { recursive: true })
    fs.writeFileSync(exe, 'swapped by another program')
    expect(() => helperLaunchSpec(ctx(zapret, { importedWinwsSha256: sha('imported winws') }))).toThrow(/differs from the winws\.exe you confirmed at the last Zapret import/)
  })

  it('refuses when an import was recorded but its winws.exe is gone (never silently set up without the pin)', () => {
    const zapret = tmp()
    expect(() => helperLaunchSpec(ctx(zapret, { importedWinwsSha256: sha('imported winws') }))).toThrow(/missing from the app's Zapret copy/)
  })

  it('carries the SHA-256 of the winws.exe that is there, so a swapped file is caught by the helper', () => {
    const zapret = tmp()
    const exe = winwsExePath(zapret)
    fs.mkdirSync(path.dirname(exe), { recursive: true })
    fs.writeFileSync(exe, 'pretend winws')
    const spec = helperLaunchSpec(ctx(zapret))
    expect(spec.winwsSha256).toBe(crypto.createHash('sha256').update('pretend winws').digest('hex'))
    expect(spec.zapretDir).toBe(zapret)
    expect(spec.exePath).toBe('C:\\Apps\\GCC\\Game Control Center.exe')
  })

  it('a packaged app passes no appPath; a dev run passes its folder', () => {
    const zapret = tmp()
    const exe = winwsExePath(zapret)
    fs.mkdirSync(path.dirname(exe), { recursive: true })
    fs.writeFileSync(exe, 'x')
    expect(helperLaunchSpec(ctx(zapret, { isPackaged: true })).appPath).toBeNull()
    expect(helperLaunchSpec(ctx(zapret, { isPackaged: false })).appPath).toBe('C:\\Dev\\gcc')
  })
})
