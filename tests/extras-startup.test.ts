/**
 * Startup manager: the StartupApproved bytes, toggling and undoing with a fake registry, and the
 * promises that nothing is deleted and nothing but the user's own StartupApproved values is written.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeApproved, encodeDisabled, encodeEnabled, fromHex, programOfCommand, StartupService, toHex } from '../src/main/extras/startup'
import { impactFor } from '../src/main/extras/startup-table'
import { MemoryStartupRegistry, sampleStartupRegistry } from '../src/main/extras/startup-real'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function make(registry: MemoryStartupRegistry = sampleStartupRegistry(), dir?: string) {
  const d = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-startup-'))
  if (!dir) dirs.push(d)
  let n = 0
  const svc = new StartupService({
    filePath: path.join(d, 'startup.json'),
    safeMode: true,
    registry,
    now: () => new Date('2026-10-14T10:00:00.000Z'),
    newId: () => `c-${n++}`,
    self: { names: ['Game Control Center'], exePath: 'C:\\Program Files\\Game Control Center\\Game Control Center.exe' },
    log: () => undefined
  })
  return { svc, registry, dir: d }
}

describe('StartupApproved bytes', () => {
  it('reads even first bytes as enabled and odd ones as disabled; a missing value is enabled', () => {
    expect(decodeApproved(null)).toBe(true)
    expect(decodeApproved(Uint8Array.from([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(true)
    expect(decodeApproved(Uint8Array.from([6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(true)
    expect(decodeApproved(Uint8Array.from([3, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]))).toBe(false)
    expect(decodeApproved(Uint8Array.from([1, 0, 0, 0]))).toBe(false)
  })

  it('refuses a value shorter than 4 bytes instead of guessing', () => {
    expect(() => decodeApproved(Uint8Array.from([3]))).toThrow(/at least 4 bytes/)
  })

  it('writes 12 bytes: 02 for enabled, 03 plus the FILETIME for disabled', () => {
    const on = encodeEnabled()
    expect(on).toHaveLength(12)
    expect(toHex(on)).toBe('020000000000000000000000')
    const off = encodeDisabled(new Date('2026-10-14T10:00:00.000Z'))
    expect(off).toHaveLength(12)
    expect(off[0]).toBe(3)
    expect(decodeApproved(off)).toBe(false)
    // FILETIME of 2026-10-14T10:00:00Z = (unix ms + 11644473600000) * 10000 ticks.
    const ft = new DataView(off.buffer).getBigUint64(4, true)
    expect(ft).toBe((BigInt(Date.parse('2026-10-14T10:00:00.000Z')) + 11644473600000n) * 10000n)
  })

  it('round-trips hex and rejects a malformed string', () => {
    const b = Uint8Array.from([3, 0, 0, 0, 255, 16, 1, 0, 0, 0, 0, 0])
    expect(Array.from(fromHex(toHex(b)))).toEqual(Array.from(b))
    expect(() => fromHex('zz')).toThrow()
  })
})

describe('reading a command line', () => {
  it('finds the program in quoted and unquoted commands', () => {
    expect(programOfCommand('"C:\\Program Files\\Steam\\steam.exe" -silent')).toBe('C:\\Program Files\\Steam\\steam.exe')
    expect(programOfCommand('C:\\Users\\Player\\AppData\\Local\\Discord\\Update.exe --processStart Discord.exe')).toBe('C:\\Users\\Player\\AppData\\Local\\Discord\\Update.exe')
    expect(programOfCommand('   ')).toBeNull()
  })
})

describe('the list', () => {
  it('shows every source with enabled state, publisher and an impact hint', async () => {
    const { svc } = make()
    const list = await svc.list()
    const steam = list.entries.find((e) => e.name === 'Steam')
    expect(steam).toMatchObject({ source: 'hkcu-run', enabled: true, canChange: true, publisher: 'Valve Corporation', impact: 'high' })
    expect(steam?.impactNote).toMatch(/nothing was measured/)
    const spotify = list.entries.find((e) => e.name === 'Spotify')
    expect(spotify?.enabled).toBe(false)
    const hklm = list.entries.find((e) => e.name === 'SecurityHealth')
    expect(hklm).toMatchObject({ source: 'hklm-run', canChange: false })
    expect(hklm?.readOnlyReason).toMatch(/administrator/)
    expect(list.entries.find((e) => e.source === 'user-folder')?.name).toBe('OBS Studio.lnk')
  })

  it('marks an unknown program as unknown and claims no boot time', async () => {
    const { svc } = make()
    const mine = (await svc.list()).entries.find((e) => e.name === 'MyHelperTool')
    expect(mine?.impact).toBe('unknown')
    expect(mine?.impactNote).toMatch(/no hint/)
    expect(JSON.stringify(await svc.list())).not.toMatch(/seconds|boot time of/i)
  })

  it("marks the app's own entry", async () => {
    const { svc } = make()
    const self = (await svc.list()).entries.find((e) => e.isSelf)
    expect(self?.name).toBe('Game Control Center')
  })

  it('the impact table is a rough guide: known apps get a level, others none', () => {
    expect(impactFor('wallpaper64.exe', 'Wallpaper Engine').impact).toBe('high')
    expect(impactFor(null, 'SomethingNobodyKnows').impact).toBe('unknown')
  })
})

describe('turning entries on and off', () => {
  it('disables an HKCU entry with only a StartupApproved write, records the old bytes and never deletes', async () => {
    const reg = sampleStartupRegistry()
    const { svc } = make(reg)
    const list = await svc.setEnabled('hkcu-run:Steam', false)
    expect(reg.writes).toHaveLength(1)
    expect(reg.writes[0]).toMatchObject({ area: 'hkcu-run', name: 'Steam' })
    expect(reg.writes[0]?.hex.startsWith('03000000')).toBe(true)
    expect(list.entries.find((e) => e.name === 'Steam')?.enabled).toBe(false)
    expect(list.changes[0]).toMatchObject({ entryId: 'hkcu-run:Steam', previousHex: null, undone: false })
    // The Run value itself is still there.
    const scan = await reg.scan()
    expect(scan.run['hkcu-run'].some((v) => v.name === 'Steam')).toBe(true)
  })

  it('enabling writes the enabled bytes; asking for the state it already has writes nothing', async () => {
    const reg = sampleStartupRegistry()
    const { svc } = make(reg)
    await svc.setEnabled('hkcu-run:Steam', true)
    expect(reg.writes).toHaveLength(0)
    const list = await svc.setEnabled('hkcu-run:Spotify', true)
    expect(reg.writes[0]?.hex).toBe('020000000000000000000000')
    expect(list.entries.find((e) => e.name === 'Spotify')?.enabled).toBe(true)
    expect(list.changes[0]?.previousHex).toBe('030000000102030405060708')
  })

  it('undo puts back the exact earlier bytes; a value that did not exist comes back as enabled', async () => {
    const reg = sampleStartupRegistry()
    const { svc } = make(reg)
    await svc.setEnabled('hkcu-run:Spotify', true)
    const afterEnable = await svc.list()
    const undone = await svc.undo(afterEnable.changes[0]?.id as string)
    expect(reg.writes[1]?.hex).toBe('030000000102030405060708')
    expect(undone.entries.find((e) => e.name === 'Spotify')?.enabled).toBe(false)
    expect(undone.changes[0]?.undone).toBe(true)

    await svc.setEnabled('hkcu-run:Steam', false)
    const id = (await svc.list()).changes[0]?.id as string
    const back = await svc.undo(id)
    expect(back.entries.find((e) => e.name === 'Steam')?.enabled).toBe(true)
    expect(reg.writes[reg.writes.length - 1]?.hex).toBe('020000000000000000000000')
  })

  it('refuses to undo twice', async () => {
    const { svc } = make()
    await svc.setEnabled('hkcu-run:Steam', false)
    const id = (await svc.list()).changes[0]?.id as string
    await svc.undo(id)
    await expect(svc.undo(id)).rejects.toThrow(/already undone/)
  })

  it('refuses an HKLM entry without writing', async () => {
    const reg = sampleStartupRegistry()
    const { svc } = make(reg)
    await expect(svc.setEnabled('hklm-run:SecurityHealth', false)).rejects.toThrow(/administrator/)
    expect(reg.writes).toHaveLength(0)
  })

  it('refuses an entry that is no longer there', async () => {
    const { svc } = make()
    await expect(svc.setEnabled('hkcu-run:Gone', false)).rejects.toThrow(/not there any more/)
  })

  it('a failed write leaves no change record behind', async () => {
    const reg = sampleStartupRegistry()
    reg.failWrites = new Error('Access is denied')
    const { svc } = make(reg)
    await expect(svc.setEnabled('hkcu-run:Steam', false)).rejects.toThrow('Access is denied')
    expect((await svc.list()).changes).toEqual([])
  })

  it('keeps the change history in startup.json across restarts', async () => {
    const reg = sampleStartupRegistry()
    const first = make(reg)
    await first.svc.setEnabled('hkcu-run:Discord', false)
    const second = make(reg, first.dir)
    expect((await second.svc.list()).changes.map((c) => c.entryId)).toEqual(['hkcu-run:Discord'])
    const raw = JSON.parse(fs.readFileSync(path.join(first.dir, 'startup.json'), 'utf8')) as { version: number }
    expect(raw.version).toBe(1)
  })

  it('toggles the app\'s own entry only when asked', async () => {
    const reg = sampleStartupRegistry()
    const { svc } = make(reg)
    await svc.list()
    expect(reg.writes).toHaveLength(0)
    await svc.setEnabled('hkcu-run:Game Control Center', false)
    expect(reg.writes[0]?.name).toBe('Game Control Center')
  })
})
