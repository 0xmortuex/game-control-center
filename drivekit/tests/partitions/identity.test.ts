// Disk/partition identity, plan ids and Apply confirmation checks. Pure: nothing here touches a disk.
// PowerShell is only used to PARSE generated scripts (never to run them).

import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { buildScript, buildState, GiB, HELPERS, MiB, parseExtra, PlanError, planQueue, type BaseDisk, type LayoutState } from '../../src/engine/partitions-ops'
import { checkApply, destructiveSummary, PLAN_CHANGED, PlanChangedError, planIdOf } from '../../src/engine/partitions-ops/confirm'
import { encodeCommand, PREAMBLE } from '../../src/main/elevated'
import { fixture, partGuid, uniqueIdOf } from './fixture'

const disk = (s: LayoutState, n: number) => s.disks.find((d) => d.number === n)!

/** Parses PowerShell source with the real parser (never runs it) and returns the error messages. */
function parseErrors(src: string): string[] {
  // The source goes in on stdin (as base64): whole scripts are longer than a Windows command line.
  const check = `$e = $null; [void][Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())), [ref]$null, [ref]$e); $e | ForEach-Object { $_.Message }`
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], { encoding: 'utf8', input: encodeCommand(src) })
  return out.split(/\r?\n/).filter(Boolean)
}

const D1 = MiB
const DEL_D1_P2 = [{ kind: 'delete', disk: 1, partition: 2 }]

/** One queue that uses every kind of step the planner can emit (except mbr2gpt, see MBR_SYSTEM). */
const BROAD = [
  { kind: 'resize', disk: 1, partition: 1, size: 100 * GiB },
  { kind: 'create', disk: 1, offset: D1 + 100 * GiB, size: 10 * GiB, fileSystem: 'NTFS', label: 'New', letter: 'H' },
  { kind: 'merge', disk: 1, partition: 1, confirmDataLoss: false },
  { kind: 'label', disk: 1, partition: 2, label: 'x' },
  { kind: 'letter', disk: 1, partition: 2, letter: 'M' },
  { kind: 'letter', disk: 1, partition: 3, letter: null },
  { kind: 'format', disk: 1, partition: 3, fileSystem: 'NTFS', label: 'F' },
  { kind: 'setActive', disk: 2, partition: 1 },
  { kind: 'convertNtfs', disk: 2, partition: 1 },
  { kind: 'setOnline', disk: 5, online: true },
  { kind: 'convertDisk', disk: 3, to: 'MBR' },
  { kind: 'convertDisk', disk: 4, to: 'GPT' }
]

/** The Windows disk as MBR, so convertDisk uses mbr2gpt. */
function mbrSystem(): LayoutState {
  const s = fixture()
  const d0 = disk(s, 0)
  d0.partitionStyle = 'MBR'
  d0.guid = null
  d0.signature = 0xabcdef
  const c = d0.partitions[2]
  d0.partitions = [
    { ...c, number: 1, offset: MiB, size: 500 * MiB, letter: null, isBoot: false, isActive: true, isSystem: true, type: 'IFS', gptType: null, mbrType: 7, guid: null },
    { ...c, number: 2, offset: 501 * MiB, gptType: null, type: 'IFS', mbrType: 7, guid: null }
  ]
  return s
}

function allScripts(): string[] {
  return [...planQueue(BROAD, fixture()).steps, ...planQueue([{ kind: 'convertDisk', disk: 0, to: 'GPT' }], mbrSystem()).steps].map((s) => s.script)
}

describe('plan id', () => {
  it('is stable for the same queue and layout', () => {
    expect(planIdOf(planQueue(DEL_D1_P2, fixture()))).toBe(planIdOf(planQueue(DEL_D1_P2, fixture())))
    expect(planIdOf(planQueue(DEL_D1_P2, fixture()))).toMatch(/^[0-9a-f]{64}$/)
  })

  it('changes when a different disk now has the same number (UniqueId differs), and Apply refuses', () => {
    const reviewed = planQueue(DEL_D1_P2, fixture())
    const swapped = fixture()
    disk(swapped, 1).uniqueId = 'USBSTOR\\DISK&VEN_OTHER&PROD_STICK\\0000SWAPPED&0'
    const replanned = planQueue(DEL_D1_P2, swapped)
    // Same number, same steps otherwise: only the identity tells them apart.
    expect(replanned.steps.map((s) => s.disk)).toEqual(reviewed.steps.map((s) => s.disk))
    expect(planIdOf(replanned)).not.toBe(planIdOf(reviewed))
    const req = { ops: DEL_D1_P2, planId: planIdOf(reviewed), typed: { '1': '1' } }
    expect(() => checkApply(req, swapped)).toThrow(PlanChangedError)
    expect(() => checkApply(req, swapped)).toThrow(PLAN_CHANGED)
    expect(checkApply(req, fixture()).steps).toHaveLength(1)
  })

  it('changes when a partition GUID, a disk GUID or a disk size changes', () => {
    const base = planIdOf(planQueue(DEL_D1_P2, fixture()))
    const a = fixture()
    disk(a, 1).partitions[1].guid = '{99999999-0000-4000-8000-000000000000}'
    const b = fixture()
    disk(b, 1).guid = '{99999999-0000-4000-8000-000000000001}'
    const c = fixture()
    disk(c, 1).size += 1024 * MiB
    for (const s of [a, b, c]) expect(planIdOf(planQueue(DEL_D1_P2, s))).not.toBe(base)
  })
})

describe('apply confirmation (checked in main)', () => {
  const reviewed = planQueue(DEL_D1_P2, fixture())
  const planId = planIdOf(reviewed)

  it('refuses without the typed disk number, even if the window lists the disks', () => {
    // The old protocol: the renderer sent plan.destructiveDisks itself.
    expect(() => checkApply([DEL_D1_P2, [1]], fixture())).toThrow(PlanError)
    expect(() => checkApply({ ops: DEL_D1_P2, planId, typed: {} }, fixture())).toThrow(/Type the disk number to confirm the destructive changes on disk 1/)
    expect(() => checkApply({ ops: DEL_D1_P2, planId, typed: { '1': '' } }, fixture())).toThrow(/disk 1/)
    expect(() => checkApply({ ops: DEL_D1_P2, planId, typed: { '1': ' 1' } }, fixture())).toThrow(/disk 1/)
    expect(() => checkApply({ ops: DEL_D1_P2, planId, typed: { '1': 1 } }, fixture())).toThrow(/disk 1/)
    expect(() => checkApply({ ops: DEL_D1_P2, planId, typed: { '2': '2' } }, fixture())).toThrow(/disk 1/)
    expect(() => checkApply({ ops: DEL_D1_P2, planId, destructiveDisks: [1] }, fixture())).toThrow(/typed confirmations/)
    expect(() => checkApply({ ops: DEL_D1_P2, typed: { '1': '1' } }, fixture())).toThrow(/id of the plan/)
    expect(checkApply({ ops: DEL_D1_P2, planId, typed: { '1': '1' } }, fixture()).destructiveDisks).toEqual([1])
  })

  it('needs every destructive disk, and nothing for safe plans', () => {
    const ops = [
      { kind: 'delete', disk: 1, partition: 2 },
      { kind: 'format', disk: 2, partition: 1, fileSystem: 'FAT32', label: '' }
    ]
    const id = planIdOf(planQueue(ops, fixture()))
    expect(() => checkApply({ ops, planId: id, typed: { '1': '1' } }, fixture())).toThrow(/disk 2/)
    expect(checkApply({ ops, planId: id, typed: { '1': '1', '2': '2' } }, fixture()).steps).toHaveLength(2)
    const safe = [{ kind: 'label', disk: 1, partition: 2, label: 'x' }]
    expect(checkApply({ ops: safe, planId: planIdOf(planQueue(safe, fixture())), typed: {} }, fixture()).destructive).toBe(false)
  })

  it('refuses a queue that differs from the reviewed one', () => {
    const other = [{ kind: 'delete', disk: 1, partition: 1 }]
    expect(() => checkApply({ ops: other, planId, typed: { '1': '1' } }, fixture())).toThrow(PlanChangedError)
  })

  it('summarizes destructive disks for the native dialog', () => {
    const s = destructiveSummary(reviewed, fixture())
    expect(s.targets).toEqual(['Disk 1: Disk 1, 1000 GB, D: E: F:'])
    expect(s.action).toMatch(/destructive changes on disk 1/)
    expect(s.warnings.join('\n')).toMatch(/1\. Delete partition 2 \(E:\) on disk 1/)
    expect(s.consequence).toMatch(/will be lost/)
  })

  it('also summarizes non-destructive changes, with wording that does not claim data loss', () => {
    const relabel = planQueue([{ kind: 'label', disk: 1, partition: 2, label: 'Photos' }] as never, fixture())
    expect(relabel.destructive).toBe(false)
    const s = destructiveSummary(relabel, fixture())
    expect(s.targets).toEqual(['Disk 1: Disk 1, 1000 GB, D: E: F:'])
    expect(s.action).toBe('Apply 1 partition step on disk 1?')
    expect(s.consequence).toMatch(/No data is deleted/)
  })
})

describe('identity in generated scripts', () => {
  it('selects every disk by UniqueId and GPT partitions by GUID', () => {
    const steps = planQueue(BROAD, fixture()).steps
    for (const st of steps) expect(st.script).toMatch(/^(\$\w+ = )?(\$d = Get-DkDisk -UniqueId '|Get-DkPart -DiskId ')/)
    const all = allScripts().join('\n')
    // Nothing addresses a disk by number alone.
    expect(all).not.toMatch(/-DiskNumber \d|Set-Disk -Number|Initialize-Disk -Number|New-Partition -DiskNumber/)
    // GPT partitions carry their GUID; e.g. renaming E: on disk 1.
    const label = steps.find((s) => s.description.startsWith('Set the label'))!
    expect(label.script).toContain(`-DiskId '${uniqueIdOf(1)}' -Disk 1 `)
    expect(label.script).toContain(`-Guid '${partGuid(1, 2)}'`)
    expect(label.target.partition).toEqual({ disk: uniqueIdOf(1), guid: partGuid(1, 2), offset: D1 + 200 * GiB, size: 100 * GiB })
    // The helpers look the disk up by UniqueId and the GPT partition by GUID, and verify the rest.
    expect(HELPERS).toMatch(/Get-Disk \| Where-Object \{ \[string\]\$_\.UniqueId -ceq \$UniqueId \}/)
    expect(HELPERS).toMatch(/\$d\.Number -ne \$Number/)
    expect(HELPERS).toMatch(/\[UInt64\]\$d\.Size -ne \$Size/)
    expect(HELPERS).toMatch(/\[string\]\$d\.Guid -ne \$Guid/)
    expect(HELPERS).toMatch(/\[string\]\$d\.Signature -ne \$Signature/)
    expect(HELPERS).toMatch(/\[string\]\$_\.Guid -eq \$Guid/)
    expect(HELPERS).toMatch(/\$found\[0\]\.Offset -ne \$Offset/)
  })

  it('refuses to plan for a disk without a usable UniqueId or a GPT partition without a GUID', () => {
    const a = fixture()
    disk(a, 1).uniqueId = null
    expect(() => planQueue(DEL_D1_P2, a)).toThrow(/no usable unique id/)
    const b = fixture()
    disk(b, 1).uniqueId = 'SCSI\\DISK\u2019; Format-Volume' // typographic quote: PowerShell treats it as a quote
    expect(() => planQueue(DEL_D1_P2, b)).toThrow(/no usable unique id/)
    const c = fixture()
    disk(c, 1).partitions[1].guid = null
    expect(() => planQueue(DEL_D1_P2, c)).toThrow(/no GPT partition GUID/)
    const d = fixture()
    disk(d, 1).partitions[1].guid = "{x'}"
    expect(() => planQueue(DEL_D1_P2, d)).toThrow(/unexpected GUID/)
  })

  it('runs diskpart, convert.exe and mbr2gpt only through Invoke-DkNative', () => {
    const all = [HELPERS, ...allScripts()].join('\n')
    // Every quoted tool name is the -File of an Invoke-DkNative call.
    const uses = [...all.matchAll(/'(diskpart|convert|mbr2gpt)\.exe'/gi)]
    expect(uses.length).toBeGreaterThanOrEqual(4)
    for (const m of uses) expect(all.slice(Math.max(0, m.index! - 30), m.index)).toMatch(/Invoke-DkNative -File $/)
    // No direct calls: neither "& tool.exe ..." nor a tool name as the command of a statement.
    expect(all).not.toMatch(/&\s*'?[\w.]+\.exe/)
    expect(all).not.toMatch(/(^|[;{|(]\s*)(diskpart|convert|mbr2gpt)(\.exe)?\s/im)
    expect(all).not.toContain('$LASTEXITCODE')
  })

  it('never uses the user-writable temp folder; diskpart scripts go to $DkWork', () => {
    const all = [HELPERS, ...allScripts()].join('\n')
    expect(all).not.toMatch(/env:(TEMP|TMP)|GetTempPath|AppData/i)
    expect(HELPERS).toMatch(/Join-Path \$DkWork \('diskpart-'/)
  })

  it('generated scripts parse without errors', () => {
    const odd = fixture()
    disk(odd, 1).uniqueId = "SCSI\\DISK&VEN_O'BRIEN&PROD_$(x)`n\\1"
    const scripts = [
      buildScript(planQueue(BROAD, fixture()).steps),
      buildScript(planQueue([{ kind: 'convertDisk', disk: 0, to: 'GPT' }], mbrSystem()).steps),
      buildScript(planQueue(DEL_D1_P2, odd).steps)
    ]
    expect(scripts[2]).toContain("O''BRIEN")
    for (const s of scripts) expect(parseErrors(`${PREAMBLE}\r\n${s}`)).toEqual([])
  })
})

describe('buildState identity', () => {
  const base: BaseDisk[] = [
    {
      number: 1,
      name: 'Stick',
      size: 64 * GiB,
      partitionStyle: 'GPT',
      sectorSize: 512,
      isSystem: false,
      isBoot: false,
      partitions: [{ number: 1, offset: MiB, size: 10 * GiB, letter: 'G', label: null, fileSystem: 'NTFS', type: 'Basic' }]
    }
  ]
  const extra = (size = 64 * GiB) =>
    parseExtra(
      JSON.stringify({
        volumes: [],
        parts: [{ Disk: 1, Number: 1, Offset: MiB, Size: 10 * GiB, Guid: '{AAAAAAAA-0000-4000-8000-000000000001}', GptType: null, MbrType: null, IsSystem: false, IsBoot: false, IsActive: false, Paths: null }],
        disks: [{ Number: 1, Size: size, IsOffline: false, IsReadOnly: false, UniqueId: 'USBSTOR\\X&0', Guid: '{BBBBBBBB-0000-4000-8000-000000000002}', Signature: null, SerialNumber: ' 123 ' }],
        letters: [],
        sizes: []
      })
    )

  it('reads disk UniqueId, GUID, serial and partition GUID', () => {
    const d = buildState(base, extra(), 'C:').state.disks[0]
    expect(d).toMatchObject({ uniqueId: 'USBSTOR\\X&0', guid: '{bbbbbbbb-0000-4000-8000-000000000002}', signature: null, serialNumber: '123' })
    expect(d.partitions[0].guid).toBe('{aaaaaaaa-0000-4000-8000-000000000001}')
  })

  it('fails when the disk changed between the two reads', () => {
    expect(() => buildState(base, extra(32 * GiB), 'C:')).toThrow(/Disk 1 changed/)
  })
})
