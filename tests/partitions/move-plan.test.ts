// Planning a partition move: rules, the exact elevated step, the confirmation text and interrupted
// moves. Pure: PowerShell is only used to PARSE generated scripts (never to run them).

import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import {
  buildScript,
  GiB,
  GUID_LDM_DATA,
  GUID_RECOVERY,
  GUID_SPACES,
  HELPERS,
  MiB,
  MOVE_RISK,
  PlanError,
  planQueue,
  type InterruptedMove,
  type LayoutState
} from '../../src/engine/partitions-ops'
import { checkApply, destructiveSummary, planIdOf } from '../../src/engine/partitions-ops/confirm'
import { encodeCommand, PREAMBLE } from '../../src/main/elevated'
import { diskGuid, fixture, partGuid, uniqueIdOf } from './fixture'

const disk = (s: LayoutState, n: number) => s.disks.find((d) => d.number === n)!
const part = (s: LayoutState, d: number, p: number) => disk(s, d).partitions.find((x) => x.number === p)!
const E1 = MiB + 200 * GiB
const F1 = MiB + 500 * GiB
const MOVER = { exe: 'C:\\Program Files\\DriveKit\\DriveKit.exe', args: [] }

function rejects(ops: unknown, pattern: RegExp, state = fixture()): void {
  expect(() => planQueue(ops, state)).toThrow(PlanError)
  expect(() => planQueue(ops, state)).toThrow(pattern)
}

/** Expected Invoke-DkMove line for disk 1 (GPT). */
function moveLine(p: number, from: number, to: number, size: number, resume = false): string {
  const d = disk(fixture(), 1)
  return `Invoke-DkMove${resume ? ' -Resume' : ''} -DiskId '${uniqueIdOf(1)}' -Disk 1 -DiskSize ${d.size} -DiskGuid '${diskGuid(1)}' -DiskSignature '' -SectorSize 512 -Style GPT -Guid '${partGuid(1, p)}' -From ${from} -To ${to} -Size ${size}`
}

describe('move', () => {
  it('moves a partition right, into the free space after it', () => {
    const r = planQueue([{ kind: 'move', disk: 1, partition: 2, offset: E1 + 50 * GiB }], fixture())
    expect(r.steps).toHaveLength(1)
    const s = r.steps[0]!
    expect(s.script).toBe(moveLine(2, E1, E1 + 50 * GiB, 100 * GiB))
    expect(s).toMatchObject({ destructive: true, moves: true, disk: 1 })
    expect(s.target.partition).toEqual({ disk: uniqueIdOf(1), guid: partGuid(1, 2), offset: E1, size: 100 * GiB })
    expect(s.description).toMatch(/Move partition 2 \(E:\) on disk 1 .* copies every sector/)
    expect(r.destructiveDisks).toEqual([1])
    expect(part(r.state, 1, 2)).toMatchObject({ offset: E1 + 50 * GiB, size: 100 * GiB, letter: 'E' })
    expect(r.warnings).toContain(MOVE_RISK)
    expect(r.warnings.join('\n')).toMatch(/taken offline while a partition moves/)
    expect(r.warnings.join('\n')).not.toMatch(/MBR/)
  })

  it('moves a partition left, to the start of the free space before it', () => {
    const r = planQueue([{ kind: 'move', disk: 1, partition: 3, offset: MiB + 300 * GiB }], fixture())
    expect(r.steps[0]!.script).toBe(moveLine(3, F1, MiB + 300 * GiB, 100 * GiB))
    expect(part(r.state, 1, 3).offset).toBe(MiB + 300 * GiB)
  })

  it('moves on MBR disks, warning that the drive letter may change', () => {
    const r = planQueue([{ kind: 'move', disk: 2, partition: 1, offset: 2 * GiB }], fixture())
    const d = disk(fixture(), 2)
    expect(r.steps[0]!.script).toBe(
      `Invoke-DkMove -DiskId '${uniqueIdOf(2)}' -Disk 2 -DiskSize ${d.size} -DiskGuid '' -DiskSignature '${d.signature}' -SectorSize 512 -Style MBR -Guid '' -From ${MiB} -To ${2 * GiB} -Size ${16 * GiB}`
    )
    expect(r.warnings.join('\n')).toMatch(/G: may get a different drive letter/)
  })

  it('grows a partition to the left (move left, then extend) and shrinks it from the left (shrink, then move right)', () => {
    const grow = planQueue(
      [
        { kind: 'delete', disk: 1, partition: 1 },
        { kind: 'move', disk: 1, partition: 2, offset: MiB },
        { kind: 'resize', disk: 1, partition: 2, size: 300 * GiB }
      ],
      fixture()
    )
    expect(grow.steps.map((s) => s.script.split(' ')[0])).toEqual(['Get-DkPart', 'Invoke-DkMove', '$p'])
    expect(part(grow.state, 1, 2)).toMatchObject({ offset: MiB, size: 300 * GiB })
    // The resize after the move finds the partition at its new place.
    expect(grow.steps[2]!.script).toContain(`-Offset ${MiB} -Size ${100 * GiB}`)
    const shrink = planQueue(
      [
        { kind: 'resize', disk: 1, partition: 2, size: 50 * GiB },
        { kind: 'move', disk: 1, partition: 2, offset: E1 + 50 * GiB }
      ],
      fixture()
    )
    expect(shrink.steps[1]!.script).toBe(moveLine(2, E1, E1 + 50 * GiB, 50 * GiB))
    expect(part(shrink.state, 1, 2)).toMatchObject({ offset: E1 + 50 * GiB, size: 50 * GiB })
  })

  it('refuses the disk Windows runs from, protected partitions and pooled disks', () => {
    rejects([{ kind: 'move', disk: 0, partition: 3, offset: 200 * GiB }], /disk Windows runs from/)
    rejects([{ kind: 'move', disk: 0, partition: 1, offset: 200 * GiB }], /disk Windows runs from/)
    const rec = fixture()
    Object.assign(part(rec, 1, 3), { type: 'Recovery', gptType: GUID_RECOVERY })
    rejects([{ kind: 'move', disk: 1, partition: 3, offset: MiB + 300 * GiB }], /Refusing to move partition 3 on disk 1: it is a recovery partition/, rec)
    const dyn = fixture()
    part(dyn, 1, 1).gptType = GUID_LDM_DATA
    rejects([{ kind: 'move', disk: 1, partition: 2, offset: E1 + 50 * GiB }], /dynamic disk/, dyn)
    const dynMbr = fixture()
    part(dynMbr, 2, 1).mbrType = 0x42
    rejects([{ kind: 'move', disk: 2, partition: 1, offset: 2 * GiB }], /dynamic disk/, dynMbr)
    const spaces = fixture()
    part(spaces, 1, 3).gptType = GUID_SPACES
    rejects([{ kind: 'move', disk: 1, partition: 2, offset: E1 + 50 * GiB }], /Storage Spaces/, spaces)
  })

  it('refuses partitions without a readable file system (BitLocker-locked, unformatted)', () => {
    const s = fixture()
    part(s, 1, 2).fileSystem = null
    rejects([{ kind: 'move', disk: 1, partition: 2, offset: E1 + 50 * GiB }], /no file system .* BitLocker-locked/, s)
    part(s, 1, 2).fileSystem = 'RAW'
    rejects([{ kind: 'move', disk: 1, partition: 2, offset: E1 + 50 * GiB }], /a RAW file system/, s)
  })

  it('validates the new place: 1 MB alignment, no overlap, fits on the disk', () => {
    rejects([{ kind: 'move', disk: 1, partition: 2, offset: E1 + 50 * GiB + 4096 }], /1 MB boundary/)
    rejects([{ kind: 'move', disk: 1, partition: 2, offset: E1 }], /already starts there/)
    rejects([{ kind: 'move', disk: 1, partition: 2, offset: 100 * GiB }], /would overlap partition 1 \(D:\)/)
    rejects([{ kind: 'move', disk: 1, partition: 2, offset: E1 + 250 * GiB }], /would overlap partition 3 \(F:\)/)
    rejects([{ kind: 'move', disk: 1, partition: 3, offset: 950 * GiB }], /does not fit at/)
    rejects([{ kind: 'move', disk: 1, partition: 2, offset: -MiB }], /whole number/)
    rejects([{ kind: 'move', disk: 1, partition: 2, offset: '1' }], /whole number/)
  })

  it('refuses offline, read-only and MBR 4K-sector disks, and partitions planned in the same queue', () => {
    rejects([{ kind: 'move', disk: 5, partition: 1, offset: 60 * GiB }], /offline/)
    const ro = fixture()
    disk(ro, 1).isReadOnly = true
    rejects([{ kind: 'move', disk: 1, partition: 2, offset: E1 + 50 * GiB }], /read-only/, ro)
    const k4 = fixture()
    disk(k4, 2).sectorSize = 4096
    rejects([{ kind: 'move', disk: 2, partition: 1, offset: 2 * GiB }], /512-byte sectors/, k4)
    rejects(
      [
        { kind: 'create', disk: 3, offset: MiB, size: 10 * GiB, fileSystem: 'NTFS', label: 'n', letter: 'H' },
        { kind: 'move', disk: 3, partition: 1, offset: 20 * GiB }
      ],
      /created by this queue/
    )
    const noGuid = fixture()
    part(noGuid, 1, 2).guid = null
    rejects([{ kind: 'move', disk: 1, partition: 2, offset: E1 + 50 * GiB }], /no GPT partition GUID/, noGuid)
  })

  it('binds the move to the plan id and needs the typed disk number', () => {
    const ops = [{ kind: 'move', disk: 1, partition: 2, offset: E1 + 50 * GiB }]
    const id = planIdOf(planQueue(ops, fixture()))
    expect(planIdOf(planQueue([{ ...ops[0]!, offset: E1 + 60 * GiB }], fixture()))).not.toBe(id)
    expect(() => checkApply({ ops, planId: id, typed: {} }, fixture())).toThrow(/Type the disk number/)
    expect(checkApply({ ops, planId: id, typed: { 1: '1' } }, fixture()).steps).toHaveLength(1)
  })
})

describe('confirmation', () => {
  it('says plainly that an interrupted move can corrupt the partition and to back up', () => {
    const live = fixture()
    const s = destructiveSummary(planQueue([{ kind: 'move', disk: 1, partition: 2, offset: E1 + 50 * GiB }], live), live)
    expect(s.consequence).toMatch(/interrupted .* can be left corrupted/)
    expect(s.consequence).toMatch(/Back up the partition/)
    expect(s.consequence).not.toMatch(/will be lost/)
    expect(s.warnings).toContain(MOVE_RISK)
    expect(s.confirmButton).toBe('Move partition')
  })

  it('keeps the data-loss wording when the plan also deletes', () => {
    const live = fixture()
    const plan = planQueue(
      [
        { kind: 'delete', disk: 1, partition: 1 },
        { kind: 'move', disk: 1, partition: 2, offset: MiB }
      ],
      live
    )
    const s = destructiveSummary(plan, live)
    expect(s.consequence).toMatch(/will be lost/)
    expect(s.consequence).toMatch(/can be left corrupted/)
    expect(s.confirmButton).toBeUndefined()
  })
})

describe('interrupted moves', () => {
  const started: InterruptedMove = { kind: 'started', partGuid: partGuid(1, 2), from: E1, to: E1 + 50 * GiB, length: 100 * GiB, stage: 'copy', chunksDone: 12, chunks: 6400, startedAt: '2026-11-08T10:00:00.000Z' }
  const withMove = (m: InterruptedMove, n = 1) => {
    const s = fixture()
    disk(s, n).interruptedMove = m
    return s
  }

  it('locks the disk until the move is resumed', () => {
    const s = withMove(started)
    for (const op of [
      { kind: 'delete', disk: 1, partition: 1 },
      { kind: 'label', disk: 1, partition: 1, label: 'x' },
      { kind: 'setOnline', disk: 1, online: false },
      { kind: 'move', disk: 1, partition: 3, offset: MiB + 300 * GiB }
    ])
      rejects([op], /interrupted partition move\. Resume it first/, s)
    // Other disks are not affected.
    expect(planQueue([{ kind: 'label', disk: 2, partition: 1, label: 'x' }], s).steps).toHaveLength(1)
  })

  it('resumes it with the recorded offsets, then locks the predicted layout', () => {
    const r = planQueue([{ kind: 'resumeMove', disk: 1 }], withMove(started))
    expect(r.steps[0]!.script).toBe(moveLine(2, E1, E1 + 50 * GiB, 100 * GiB, true))
    expect(r.steps[0]).toMatchObject({ destructive: true, moves: true })
    expect(r.steps[0]!.description).toMatch(/12 of 6400 chunks/)
    // Disk 1 is online in the fixture: someone brought it online after the interruption.
    expect(r.warnings.join('\n')).toMatch(/brought online after the move was interrupted/)
    expect(disk(r.state, 1).interruptedMove).toBeUndefined()
    rejects(
      [
        { kind: 'resumeMove', disk: 1 },
        { kind: 'label', disk: 1, partition: 1, label: 'x' }
      ],
      /cannot take more queued changes/,
      withMove(started)
    )
  })

  it('resumes on a disk that was left offline', () => {
    const m: InterruptedMove = { ...started, partGuid: partGuid(5, 1), from: MiB, to: 2 * MiB, length: 50 * GiB }
    const r = planQueue([{ kind: 'resumeMove', disk: 5 }], withMove(m, 5))
    expect(r.steps[0]!.script).toMatch(/^Invoke-DkMove -Resume .* -Disk 5 .* -From 1048576 -To 2097152 /)
    expect(r.warnings.join('\n')).not.toMatch(/brought online/)
  })

  it('clears a move that never started, and refuses unreadable journals', () => {
    const r = planQueue([{ kind: 'resumeMove', disk: 1 }], withMove({ kind: 'not-started' }))
    expect(r.steps[0]!.script).toMatch(/-Guid '' -From 0 -To 0 -Size 0$/)
    expect(r.steps[0]!.description).toMatch(/stopped before writing to the disk/)
    rejects([{ kind: 'resumeMove', disk: 1 }], /could not be read \(bad sector\).*DriveKit\\moves/, withMove({ kind: 'unreadable', error: 'bad sector' }))
    rejects([{ kind: 'resumeMove', disk: 1 }], /no interrupted partition move/)
  })
})

/** Parses PowerShell source with the real parser (never runs it) and returns the error messages. */
function parseErrors(src: string): string[] {
  // The source goes in on stdin (as base64): whole scripts are longer than a Windows command line.
  const check = `$e = $null; [void][Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())), [ref]$null, [ref]$e); $e | ForEach-Object { $_.Message }`
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], { encoding: 'utf8', input: encodeCommand(src) })
  return out.split(/\r?\n/).filter(Boolean)
}

describe('script', () => {
  const ops = [{ kind: 'move', disk: 1, partition: 2, offset: E1 + 50 * GiB }]

  it('starts the mover only through $DkMover, which a move plan must have', () => {
    const steps = planQueue(ops, fixture()).steps
    expect(() => buildScript(steps)).toThrow(/did not say how to start its mover/)
    const script = buildScript(steps, { mover: MOVER })
    expect(script).toContain(`$DkMover = @{ Exe = 'C:\\Program Files\\DriveKit\\DriveKit.exe'; Args = @() }`)
    const dev = buildScript(steps, { mover: { exe: 'C:\\x\\electron.exe', args: ["C:\\dev\\it's here"] } })
    expect(dev).toContain(`Args = @('C:\\dev\\it''s here')`)
    // Plans without a move do not get it.
    expect(buildScript(planQueue([{ kind: 'label', disk: 1, partition: 1, label: 'x' }], fixture()).steps, { mover: MOVER })).not.toContain('$DkMover =')
  })

  it('refuses mover paths that would break the command line', () => {
    const steps = planQueue(ops, fixture()).steps
    expect(() => buildScript(steps, { mover: { exe: 'C:\\a"b.exe', args: [] } })).toThrow(/executable path/)
    expect(() => buildScript(steps, { mover: { exe: 'relative.exe', args: [] } })).toThrow(/executable path/)
    expect(() => buildScript(steps, { mover: { exe: MOVER.exe, args: ['C:\\app\\'] } })).toThrow(/argument/)
    expect(() => buildScript(steps, { mover: { exe: MOVER.exe, args: ['a\nb'] } })).toThrow(/argument/)
  })

  it('checks identity, BitLocker and dynamic disks and goes offline before starting the mover', () => {
    const body = HELPERS.slice(HELPERS.indexOf('function Invoke-DkMove'))
    const order = ['Get-DkDisk', 'IsSystem -or', 'moves', 'Get-DkPart', '0x42', 'Win32_EncryptableVolume', 'GetConversionStatus', 'Set-Disk -Number $d.Number -IsOffline $true', 'Start-Process', 'IsOffline $false']
    let at = 0
    for (const o of order) {
      const i = body.indexOf(o, at)
      expect(i, o).toBeGreaterThan(-1)
      at = i
    }
    // A failure that touched the disk leaves it offline: only "not touched" brings it back online.
    expect(body).toMatch(/if \(-not \$r\.touched\) \{\s+Set-Disk -Number \$d\.Number -IsOffline \$false/)
  })

  it('generated move scripts parse without errors', () => {
    // The parser check itself works (a broken script reports errors).
    expect(parseErrors(`${HELPERS}\nfunction Broken( {`).length).toBeGreaterThan(0)
    const s = fixture()
    disk(s, 5).interruptedMove = { kind: 'not-started' }
    const plan = planQueue([...ops, { kind: 'move', disk: 2, partition: 1, offset: 2 * GiB }, { kind: 'resumeMove', disk: 5 }], s)
    expect(parseErrors(`${PREAMBLE}\r\n${buildScript(plan.steps, { mover: { exe: MOVER.exe, args: ["C:\\o'brien app"] } })}`)).toEqual([])
  })
})
