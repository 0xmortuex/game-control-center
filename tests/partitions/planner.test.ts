import { describe, expect, it } from 'vitest'
import { GiB, MiB, MOVE_UNSUPPORTED, PlanError, layoutOf, plan, planQueue, segments, type LayoutState, type Op } from '../../src/engine/partitions-ops'
import { fixture, partGuid, uniqueIdOf } from './fixture'

const disk = (s: LayoutState, n: number) => s.disks.find((d) => d.number === n)!
const part = (s: LayoutState, d: number, p: number) => disk(s, d).partitions.find((x) => x.number === p)!
const D1 = 1 * MiB
const E1 = 1 * MiB + 200 * GiB

/** Expected disk selection line: by UniqueId, then number, size and GPT GUID / MBR signature. */
function DREF(n: number): string {
  const d = disk(fixture(), n)
  return `$d = Get-DkDisk -UniqueId '${uniqueIdOf(n)}' -Number ${n} -Size ${d.size} -Guid '${d.guid ?? ''}' -Signature '${d.signature ?? ''}'`
}
/** Expected partition selection: disk identity plus GPT partition GUID (or none on MBR), offset and size. */
function PREF(n: number, p: number): string {
  const d = disk(fixture(), n)
  const x = part(fixture(), n, p)
  return `Get-DkPart -DiskId '${uniqueIdOf(n)}' -Disk ${n} -DiskSize ${d.size} -DiskGuid '${d.guid ?? ''}' -DiskSignature '${d.signature ?? ''}' -Guid '${x.guid ?? ''}' -Offset ${x.offset} -Size ${x.size}`
}

function rejects(ops: unknown, pattern: RegExp, state = fixture()): void {
  expect(() => planQueue(ops, state)).toThrow(PlanError)
  expect(() => planQueue(ops, state)).toThrow(pattern)
}

describe('create', () => {
  it('creates an NTFS partition on an empty GPT disk', () => {
    const r = plan({ kind: 'create', disk: 3, offset: MiB, size: 50 * GiB, fileSystem: 'NTFS', label: 'Backup', letter: 'H' }, fixture())
    expect(r.destructive).toBe(false)
    expect(r.steps).toHaveLength(1)
    expect(r.steps[0].script).toBe(
      [
        DREF(3),
        `$n = $d | New-Partition -Offset 1048576 -Size ${50 * GiB} -GptType '{ebd0a0a2-b9e5-4433-87c0-68b6b72699c7}' -DriveLetter H`,
        `$n | Format-Volume -FileSystem NTFS -NewFileSystemLabel 'Backup' -Confirm:$false | Out-Null`
      ].join('\n')
    )
    const p = disk(r.state, 3).partitions
    expect(p).toHaveLength(1)
    expect(p[0]).toMatchObject({ offset: MiB, size: 50 * GiB, letter: 'H', fileSystem: 'NTFS', label: 'Backup', pending: true })
    const free = segments(disk(r.state, 3)).filter((s) => s.kind === 'free')
    expect(free).toHaveLength(1)
    expect(free[0]).toMatchObject({ offset: MiB + 50 * GiB })
  })

  it('uses the FAT32 MBR type on MBR disks and allows no letter', () => {
    const r = plan({ kind: 'create', disk: 2, offset: MiB + 16 * GiB, size: 8 * GiB, fileSystem: 'FAT32', label: 'STICK', letter: null }, fixture())
    expect(r.steps[0].script).toContain(`${DREF(2)}\n$n = $d | New-Partition -Offset ${MiB + 16 * GiB} -Size ${8 * GiB} -MbrType FAT32`)
    expect(r.steps[0].script).not.toContain('-DriveLetter')
  })

  it('validates every input', () => {
    const base = { kind: 'create', disk: 3, offset: MiB, size: 10 * GiB, fileSystem: 'NTFS', label: 'x', letter: 'H' }
    rejects([{ ...base, letter: 'C' }], /D to Z/)
    rejects([{ ...base, letter: 'h' }], /D to Z/)
    rejects([{ ...base, letter: 'HI' }], /D to Z/)
    rejects([{ ...base, letter: 'D' }], /D: is already in use/)
    rejects([{ ...base, letter: 'Z' }], /Z: is already in use/)
    rejects([{ ...base, disk: 9 }], /Disk 9 does not exist/)
    rejects([{ ...base, size: 101 * GiB }], /no free space/)
    rejects([{ ...base, size: 10.5 }], /whole number/)
    rejects([{ ...base, size: -1 }], /whole number/)
    rejects([{ ...base, size: '1024' }], /whole number/)
    rejects([{ ...base, size: Number.NaN }], /whole number/)
    rejects([{ ...base, size: Infinity }], /whole number/)
    rejects([{ ...base, size: 1 * MiB }], /at least 16 MB/)
    rejects([{ ...base, size: 10 * GiB + 512 }], /multiple of 1 MB/)
    rejects([{ ...base, offset: MiB + 512 }], /1 MB boundary/)
    rejects([{ ...base, disk: 1, offset: 10 * GiB }], /no free space/)
    rejects([{ ...base, fileSystem: 'ext4' }], /File system must be one of/)
    rejects([{ ...base, fileSystem: 'ntfs' }], /File system must be one of/)
    rejects([{ ...base, fileSystem: 'FAT32', size: 40 * GiB }], /FAT32 partitions up to 32 GB/)
    rejects([{ ...base, fileSystem: 'FAT32', size: 8 * GiB, label: 'TWELVECHARSX' }], /at most 11/)
    rejects([{ ...base, label: 'x'.repeat(33) }], /Labels may only/)
    rejects([{ ...base, disk: 4 }], /not initialized/)
    rejects([{ ...base, disk: 5 }], /offline/)
  })

  it('refuses a fifth partition on MBR', () => {
    const s = fixture()
    const ops: Op[] = [1, 2, 3].map((i) => ({ kind: 'create', disk: 2, offset: MiB + 16 * GiB + i * GiB, size: 512 * MiB, fileSystem: 'exFAT', label: '', letter: null }))
    expect(planQueue(ops, s).steps).toHaveLength(3)
    rejects([...ops, { kind: 'create', disk: 2, offset: MiB + 30 * GiB, size: 512 * MiB, fileSystem: 'exFAT', label: '', letter: null }], /4 partitions/)
  })
})

describe('script injection', () => {
  const payloads = ["a'b", 'a;b', 'a`b', 'a$(rm)b', 'a"b', 'a|b', 'a\nb', 'a&b', 'a\\b', 'é']
  it.each(payloads)('label %j is rejected everywhere', (label) => {
    rejects([{ kind: 'create', disk: 3, offset: MiB, size: GiB, fileSystem: 'NTFS', label, letter: null }], /Labels may only/)
    rejects([{ kind: 'label', disk: 1, partition: 2, label }], /Labels may only/)
    rejects([{ kind: 'format', disk: 1, partition: 2, fileSystem: 'NTFS', label }], /Labels may only/)
    rejects([{ kind: 'split', disk: 1, partition: 1, size: 100 * GiB, fileSystem: 'NTFS', label, letter: null }], /Labels may only/)
  })

  it('rejects non-numeric and non-allowlisted values that could carry script text', () => {
    rejects([{ kind: 'delete', disk: '1; Clear-Disk 0', partition: 2 }], /whole number/)
    rejects([{ kind: 'delete', disk: 1, partition: '2 | Remove-Partition' }], /whole number/)
    rejects([{ kind: 'letter', disk: 1, partition: 2, letter: 'H; Format-Volume C' }], /D to Z/)
    rejects([{ kind: 'format', disk: 1, partition: 2, fileSystem: 'NTFS -Force; x', label: '' }], /File system/)
    rejects([{ kind: 'convertDisk', disk: 3, to: 'gpt; clean' }], /GPT or MBR/)
    rejects([{ kind: 'setOnline', disk: 5, online: '$true' }], /true or false/)
    rejects([{ kind: 'merge', disk: 1, partition: 1, confirmDataLoss: 'yes' }], /true or false/)
    rejects([{ kind: 'Remove-Partition', disk: 1 }], /Unknown operation/)
    rejects([{ disk: 1 }], /Unknown operation/)
  })

  it('keeps every script line free of the raw inputs', () => {
    const r = planQueue([{ kind: 'label', disk: 1, partition: 2, label: 'My_Movies-2' }], fixture())
    expect(r.steps[0].script).toBe(`${PREF(1, 2)} | Get-Volume | Set-Volume -NewFileSystemLabel 'My_Movies-2'`)
  })
})

describe('delete', () => {
  it('deletes a data partition and frees its space', () => {
    const r = plan({ kind: 'delete', disk: 1, partition: 2 }, fixture())
    expect(r.destructive).toBe(true)
    expect(r.destructiveDisks).toEqual([1])
    expect(r.steps[0]).toMatchObject({ destructive: true, disk: 1, script: `${PREF(1, 2)} | Remove-Partition -Confirm:$false` })
    expect(PREF(1, 2)).toContain(`-Guid '${partGuid(1, 2)}' -Offset ${E1} -Size ${100 * GiB}`)
    expect(disk(r.state, 1).partitions.map((p) => p.number)).toEqual([1, 3])
    const free = segments(disk(r.state, 1)).filter((s) => s.kind === 'free')
    expect(free[0]).toMatchObject({ offset: E1, size: 300 * GiB })
  })

  it.each([
    [1, /EFI\/system/],
    [2, /Microsoft Reserved/],
    [3, /running Windows \(C:\)/],
    [4, /recovery/]
  ])('refuses system partition %i', (p, why) => {
    rejects([{ kind: 'delete', disk: 0, partition: p }], why)
    rejects([{ kind: 'delete', disk: 0, partition: p }], /Refusing to delete/)
  })

  it('refuses nonexistent partitions', () => {
    rejects([{ kind: 'delete', disk: 1, partition: 9 }], /no partition 9/)
  })

  it('protects the active partition of an MBR system disk', () => {
    const s = fixture()
    const d0 = disk(s, 0)
    d0.partitionStyle = 'MBR'
    d0.partitions = [
      { ...part(s, 0, 3), number: 1, offset: MiB, size: 500 * MiB, letter: null, isBoot: false, isActive: true, type: 'IFS', gptType: null, mbrType: 7 },
      { ...part(s, 0, 3), number: 2, offset: 501 * MiB, gptType: null, type: 'IFS', mbrType: 7 }
    ]
    rejects([{ kind: 'delete', disk: 0, partition: 1 }], /active boot partition/, s)
  })
})

describe('format', () => {
  it('formats a data partition (destructive)', () => {
    const r = plan({ kind: 'format', disk: 1, partition: 3, fileSystem: 'NTFS', label: 'Fresh' }, fixture())
    expect(r.destructive).toBe(true)
    expect(r.steps[0].script).toBe(`${PREF(1, 3)} | Format-Volume -FileSystem NTFS -NewFileSystemLabel 'Fresh' -Confirm:$false | Out-Null`)
    expect(part(r.state, 1, 3)).toMatchObject({ fileSystem: 'NTFS', label: 'Fresh', usedBytes: null })
  })

  it('refuses C:, the ESP and oversized FAT32', () => {
    rejects([{ kind: 'format', disk: 0, partition: 3, fileSystem: 'NTFS', label: '' }], /Refusing to format/)
    rejects([{ kind: 'format', disk: 0, partition: 1, fileSystem: 'FAT32', label: '' }], /Refusing to format/)
    rejects([{ kind: 'format', disk: 1, partition: 3, fileSystem: 'FAT32', label: '' }], /32 GB/)
  })
})

describe('resize', () => {
  it('shrinks D: and predicts the freed space', () => {
    const r = plan({ kind: 'resize', disk: 1, partition: 1, size: 100 * GiB }, fixture())
    expect(r.destructive).toBe(false)
    expect(r.steps[0].script).toBe(
      [`$p = ${PREF(1, 1)}`, `Assert-DkSize -Part $p -Size ${100 * GiB}`, `$p | Resize-Partition -Size ${100 * GiB}`].join('\n')
    )
    expect(part(r.state, 1, 1).size).toBe(100 * GiB)
    const segs = segments(disk(r.state, 1))
    expect(segs[1]).toEqual({ kind: 'free', offset: D1 + 100 * GiB, size: 100 * GiB })
  })

  it('respects the Windows shrink limit and space in use', () => {
    rejects([{ kind: 'resize', disk: 1, partition: 1, size: 59 * GiB }], /cannot shrink below 60.0 GB \(Windows limit\)/)
    const s = fixture()
    part(s, 1, 1).sizeMin = null
    rejects([{ kind: 'resize', disk: 1, partition: 1, size: 49 * GiB }], /cannot shrink below 50.0 GB \(space in use\)/, s)
    const r = planQueue([{ kind: 'resize', disk: 1, partition: 1, size: 55 * GiB }], s)
    expect(r.warnings.join(' ')).toMatch(/exact shrink limit/)
  })

  it('extends E: into the free space after it, not beyond', () => {
    const r = plan({ kind: 'resize', disk: 1, partition: 2, size: 300 * GiB }, fixture())
    expect(part(r.state, 1, 2).size).toBe(300 * GiB)
    rejects([{ kind: 'resize', disk: 1, partition: 2, size: 300 * GiB + MiB }], /grow to at most/)
    rejects([{ kind: 'resize', disk: 1, partition: 1, size: 201 * GiB }], /grow to at most/)
  })

  it('honours Windows sizeMax when known', () => {
    const s = fixture()
    part(s, 1, 2).sizeMax = 250 * GiB
    rejects([{ kind: 'resize', disk: 1, partition: 2, size: 260 * GiB }], /Windows allows/, s)
  })

  it('allows shrinking and extending C: but not the ESP or recovery partition', () => {
    const r = plan({ kind: 'resize', disk: 0, partition: 3, size: 300 * GiB }, fixture())
    expect(r.destructive).toBe(false)
    expect(r.warnings.join(' ')).toMatch(/unmovable files/)
    rejects([{ kind: 'resize', disk: 0, partition: 1, size: 200 * MiB }], /Refusing to resize/)
    rejects([{ kind: 'resize', disk: 0, partition: 4, size: 400 * MiB }], /Refusing to resize/)
  })

  it('refuses non-NTFS volumes, odd sizes and no-ops', () => {
    rejects([{ kind: 'resize', disk: 1, partition: 3, size: 50 * GiB }], /only resize NTFS/)
    rejects([{ kind: 'resize', disk: 1, partition: 1, size: 100 * GiB + 100 }], /sector size/)
    rejects([{ kind: 'resize', disk: 1, partition: 1, size: 200 * GiB }], /already/)
  })
})

describe('split', () => {
  it('shrinks then creates in the freed space', () => {
    const r = plan({ kind: 'split', disk: 1, partition: 1, size: 120 * GiB, fileSystem: 'NTFS', label: 'Second', letter: 'H' }, fixture())
    expect(r.steps.map((s) => s.description)).toEqual([expect.stringMatching(/^Shrink partition 1 \(D:\)/), expect.stringMatching(/^Create a 80.0 GB NTFS partition as H:/)])
    expect(r.destructive).toBe(false)
    const parts = disk(r.state, 1).partitions
    expect(parts.map((p) => [p.offset, p.size, p.letter])).toEqual([
      [D1, 120 * GiB, 'D'],
      [D1 + 120 * GiB, 80 * GiB, 'H'],
      [E1, 100 * GiB, 'E'],
      [D1 + 500 * GiB, 100 * GiB, 'F']
    ])
    expect(r.steps[1].script).toContain(`-Offset ${D1 + 120 * GiB} -Size ${80 * GiB}`)
  })

  it('aligns the new partition to 1 MB', () => {
    const r = plan({ kind: 'split', disk: 1, partition: 1, size: 120 * GiB + 4096, fileSystem: 'NTFS', label: '', letter: null }, fixture())
    const np = disk(r.state, 1).partitions[1]
    expect(np.offset % MiB).toBe(0)
    expect(np.offset).toBe(D1 + 120 * GiB + MiB)
    expect(np.offset + np.size).toBeLessThanOrEqual(E1)
  })

  it('allows splitting C: and refuses too-small halves', () => {
    expect(plan({ kind: 'split', disk: 0, partition: 3, size: 300 * GiB, fileSystem: 'NTFS', label: 'Games', letter: 'H' }, fixture()).steps).toHaveLength(2)
    rejects([{ kind: 'split', disk: 1, partition: 1, size: 50 * GiB, fileSystem: 'NTFS', label: '', letter: null }], /cannot shrink below/)
    rejects([{ kind: 'split', disk: 1, partition: 1, size: 200 * GiB - 8 * MiB, fileSystem: 'NTFS', label: '', letter: null }], /needs at least/)
    rejects([{ kind: 'split', disk: 1, partition: 1, size: 120 * GiB, fileSystem: 'NTFS', label: '', letter: 'E' }], /E: is already in use/)
  })
})

describe('merge', () => {
  it('requires explicit confirmation when the second partition holds data', () => {
    rejects([{ kind: 'merge', disk: 1, partition: 1, confirmDataLoss: false }], /deletes partition 2 \(E:\).*Confirm/)
  })

  it('deletes the second partition and extends the first', () => {
    const r = plan({ kind: 'merge', disk: 1, partition: 1, confirmDataLoss: true }, fixture())
    expect(r.destructive).toBe(true)
    expect(r.steps.map((s) => s.destructive)).toEqual([true, false])
    expect(r.steps[0].script).toContain('Remove-Partition')
    expect(r.steps[1].script).toContain(`Resize-Partition -Size ${300 * GiB}`)
    expect(disk(r.state, 1).partitions.map((p) => [p.number, p.size])).toEqual([
      [1, 300 * GiB],
      [3, 100 * GiB]
    ])
  })

  it('spans free space between the two partitions', () => {
    // E: is followed by 200 GB free and then F: (exFAT, so E: must be the first partition).
    const s = fixture()
    part(s, 1, 3).fileSystem = 'NTFS'
    const r = planQueue([{ kind: 'merge', disk: 1, partition: 2, confirmDataLoss: true }], s)
    expect(part(r.state, 1, 2).size).toBe(400 * GiB)
  })

  it('merges a partition created in the same queue without confirmation', () => {
    const ops: Op[] = [
      { kind: 'create', disk: 3, offset: MiB, size: 10 * GiB, fileSystem: 'NTFS', label: 'A', letter: 'H' },
      { kind: 'create', disk: 3, offset: MiB + 10 * GiB, size: 10 * GiB, fileSystem: 'NTFS', label: 'B', letter: 'I' },
      { kind: 'merge', disk: 3, partition: 1, confirmDataLoss: false }
    ]
    const r = planQueue(ops, fixture())
    expect(disk(r.state, 3).partitions).toHaveLength(1)
    expect(disk(r.state, 3).partitions[0].size).toBe(20 * GiB)
  })

  it('refuses system partitions on either side and non-NTFS first partitions', () => {
    rejects([{ kind: 'merge', disk: 0, partition: 3, confirmDataLoss: true }], /Refusing to merge partition 3.*running Windows/)
    rejects([{ kind: 'merge', disk: 0, partition: 2, confirmDataLoss: true }], /Refusing to merge/)
    rejects([{ kind: 'merge', disk: 1, partition: 3, confirmDataLoss: true }], /no partition after it/)
    const s = fixture()
    part(s, 1, 1).fileSystem = 'exFAT'
    rejects([{ kind: 'merge', disk: 1, partition: 1, confirmDataLoss: true }], /only extend NTFS/, s)
  })
})

describe('letters and labels', () => {
  it('changes and removes drive letters', () => {
    const r = plan({ kind: 'letter', disk: 1, partition: 2, letter: 'M' }, fixture())
    expect(r.steps[0].script).toBe(`${PREF(1, 2)} | Set-Partition -NewDriveLetter M`)
    expect(part(r.state, 1, 2).letter).toBe('M')
    const rm = plan({ kind: 'letter', disk: 1, partition: 2, letter: null }, fixture())
    expect(rm.steps[0].script).toBe(`${PREF(1, 2)} | Remove-PartitionAccessPath -AccessPath 'E:\\'`)
    expect(rm.destructive).toBe(false)
  })

  it('frees the old letter for later ops in the queue', () => {
    const r = planQueue(
      [
        { kind: 'letter', disk: 1, partition: 2, letter: 'M' },
        { kind: 'letter', disk: 1, partition: 3, letter: 'E' }
      ],
      fixture()
    )
    expect(part(r.state, 1, 3).letter).toBe('E')
  })

  it('refuses letters in use and any change to C:', () => {
    rejects([{ kind: 'letter', disk: 1, partition: 2, letter: 'F' }], /F: is already in use/)
    rejects([{ kind: 'letter', disk: 0, partition: 3, letter: 'M' }], /Refusing to change the drive letter/)
    rejects([{ kind: 'letter', disk: 0, partition: 3, letter: null }], /Refusing/)
    rejects([{ kind: 'letter', disk: 0, partition: 1, letter: 'M' }], /Refusing/)
  })

  it('labels volumes with per-file-system limits', () => {
    expect(plan({ kind: 'label', disk: 0, partition: 3, label: 'Windows' }, fixture()).steps).toHaveLength(1)
    rejects([{ kind: 'label', disk: 1, partition: 3, label: 'SixteenCharsLong' }], /exFAT labels can be at most 15/)
    rejects([{ kind: 'label', disk: 0, partition: 2, label: 'x' }], /Refusing to relabel/)
  })
})

describe('convert disk', () => {
  it('converts an empty data disk with diskpart and locks it', () => {
    const r = plan({ kind: 'convertDisk', disk: 3, to: 'MBR' }, fixture())
    expect(r.destructive).toBe(true)
    expect(r.steps[0].script).toContain(`Invoke-DkDiskpart -Lines @('select disk 3', 'convert mbr')`)
    expect(r.steps[0].script.split('\n')[0]).toBe(DREF(3))
    expect(r.steps[0].script).toContain('Where-Object { $_.DiskNumber -eq $d.Number }')
    expect(r.steps[0].script).toContain('Assert-DkStyle -Number 3 -Style MBR')
    expect(disk(r.state, 3).partitionStyle).toBe('MBR')
    rejects(
      [
        { kind: 'convertDisk', disk: 3, to: 'MBR' },
        { kind: 'create', disk: 3, offset: MiB, size: GiB, fileSystem: 'NTFS', label: '', letter: null }
      ],
      /Operation 2 \(create\).*cannot take more queued changes/
    )
  })

  it('refuses data disks with partitions unless they are deleted first', () => {
    rejects([{ kind: 'convertDisk', disk: 1, to: 'MBR' }], /still has partitions/)
    const r = planQueue(
      [
        { kind: 'delete', disk: 1, partition: 1 },
        { kind: 'delete', disk: 1, partition: 2 },
        { kind: 'delete', disk: 1, partition: 3 },
        { kind: 'convertDisk', disk: 1, to: 'MBR' }
      ],
      fixture()
    )
    expect(r.steps).toHaveLength(4)
    expect(r.destructiveDisks).toEqual([1])
  })

  it('initializes RAW disks and refuses same-style conversions', () => {
    const r = plan({ kind: 'convertDisk', disk: 4, to: 'GPT' }, fixture())
    expect(r.steps[0].script).toBe(`${DREF(4)}\n$d | Initialize-Disk -PartitionStyle GPT`)
    expect(r.destructive).toBe(true)
    rejects([{ kind: 'convertDisk', disk: 3, to: 'GPT' }], /already GPT/)
  })

  it('refuses GPT to MBR on the Windows disk', () => {
    rejects([{ kind: 'convertDisk', disk: 0, to: 'MBR' }], /Refusing to convert disk 0: it is the Windows disk/)
  })

  it('uses mbr2gpt validate then convert for an MBR Windows disk', () => {
    const s = fixture()
    const d0 = disk(s, 0)
    d0.partitionStyle = 'MBR'
    d0.partitions = [
      { ...part(s, 0, 3), number: 1, offset: MiB, size: 500 * MiB, letter: null, isBoot: false, isActive: true, isSystem: true, type: 'IFS', gptType: null, mbrType: 7 },
      { ...part(s, 0, 3), number: 2, offset: 501 * MiB, gptType: null, type: 'IFS', mbrType: 7 }
    ]
    const r = planQueue([{ kind: 'convertDisk', disk: 0, to: 'GPT' }], s)
    expect(r.steps.map((x) => x.script.split('\n')[1])).toEqual([
      "Invoke-DkNative -File 'mbr2gpt.exe' -ArgList @('/validate', '/disk:0', '/allowFullOS')",
      "Invoke-DkNative -File 'mbr2gpt.exe' -ArgList @('/convert', '/disk:0', '/allowFullOS')"
    ])
    expect(r.steps.every((x) => x.script.startsWith('$d = Get-DkDisk -UniqueId '))).toBe(true)
    expect(r.steps[1].script).toContain('Assert-DkStyle -Number 0 -Style GPT')
    expect(r.warnings.join(' ')).toMatch(/UEFI/)
    expect(r.destructiveDisks).toEqual([0])
  })
})

describe('FAT32 to NTFS', () => {
  it('runs convert.exe on the volume, without data loss', () => {
    const r = plan({ kind: 'convertNtfs', disk: 2, partition: 1 }, fixture())
    expect(r.destructive).toBe(false)
    expect(r.steps[0].script).toContain(`$v = ${PREF(2, 1)} | Get-Volume`)
    expect(r.steps[0].script).toContain("Invoke-DkNative -File 'convert.exe' -ArgList @('G:', '/FS:NTFS', '/X', '/NoSecurity') -InputText ([string]$v.FileSystemLabel)")
    expect(r.steps[0].script).toContain("if ([string](Get-Volume -DriveLetter G).FileSystem -ne 'NTFS')")
    expect(r.steps[0].script).toContain(`if ([string]$v.DriveLetter -ne 'G')`)
    expect(part(r.state, 2, 1).fileSystem).toBe('NTFS')
    expect(r.warnings.join(' ')).toMatch(/cannot be undone/)
  })

  it('refuses NTFS volumes, the ESP and volumes without a letter', () => {
    rejects([{ kind: 'convertNtfs', disk: 1, partition: 1 }], /Only FAT/)
    rejects([{ kind: 'convertNtfs', disk: 0, partition: 1 }], /Refusing to convert/)
    rejects(
      [
        { kind: 'letter', disk: 2, partition: 1, letter: null },
        { kind: 'convertNtfs', disk: 2, partition: 1 }
      ],
      /needs a drive letter/
    )
  })
})

describe('active and online', () => {
  it('marks an MBR data partition active', () => {
    const r = plan({ kind: 'setActive', disk: 2, partition: 1 }, fixture())
    expect(r.steps[0].script).toBe(`${PREF(2, 1)} | Set-Partition -IsActive $true`)
    // MBR: no partition GUID, so it is found by offset (and its size is checked).
    expect(PREF(2, 1)).toContain(`-DiskSignature '${0x1234abcd + 2}' -Guid '' -Offset ${MiB} -Size ${16 * GiB}`)
    expect(part(r.state, 2, 1).isActive).toBe(true)
    rejects([{ kind: 'setActive', disk: 1, partition: 1 }], /MBR disks/)
  })

  it('brings disks online and offline, never the Windows disk', () => {
    expect(plan({ kind: 'setOnline', disk: 5, online: true }, fixture()).steps[0].script).toBe(`${DREF(5)}\n$d | Set-Disk -IsOffline $false`)
    expect(plan({ kind: 'setOnline', disk: 1, online: false }, fixture()).steps[0].script).toBe(`${DREF(1)}\n$d | Set-Disk -IsOffline $true`)
    rejects([{ kind: 'setOnline', disk: 0, online: false }], /Refusing to take disk 0 offline/)
    rejects([{ kind: 'setOnline', disk: 1, online: true }], /already online/)
  })

  it('blocks partition ops on offline disks until they are brought online in the queue', () => {
    rejects([{ kind: 'format', disk: 5, partition: 1, fileSystem: 'NTFS', label: '' }], /offline/)
    const r = planQueue(
      [
        { kind: 'setOnline', disk: 5, online: true },
        { kind: 'format', disk: 5, partition: 1, fileSystem: 'NTFS', label: '' }
      ],
      fixture()
    )
    expect(r.steps).toHaveLength(2)
    rejects(
      [
        { kind: 'setOnline', disk: 1, online: false },
        { kind: 'delete', disk: 1, partition: 1 }
      ],
      /offline/
    )
  })
})

describe('queue', () => {
  it('reports move as unsupported with the reason', () => {
    rejects([{ kind: 'move', disk: 1, partition: 1 }], /Moving a partition is not supported/)
    expect(MOVE_UNSUPPORTED).toMatch(/cannot move/)
  })

  it('validates the queue shape and prefixes errors with the operation number', () => {
    rejects('nope', /must be a list/)
    rejects([null], /Operation 1 is not an object/)
    rejects([[]], /Operation 1 is not an object/)
    rejects(new Array(65).fill({ kind: 'label', disk: 1, partition: 1, label: 'a' }), /At most 64/)
    rejects(
      [
        { kind: 'label', disk: 1, partition: 1, label: 'ok' },
        { kind: 'delete', disk: 0, partition: 3 }
      ],
      /^Operation 2 \(delete\): Refusing/
    )
  })

  it('never mutates the input state', () => {
    const s = fixture()
    const before = JSON.stringify(s)
    planQueue([{ kind: 'merge', disk: 1, partition: 1, confirmDataLoss: true }, { kind: 'convertDisk', disk: 3, to: 'MBR' }], s)
    expect(JSON.stringify(s)).toBe(before)
  })

  it('sets the destructive flag only when a destructive step exists', () => {
    const safe = planQueue(
      [
        { kind: 'resize', disk: 1, partition: 1, size: 100 * GiB },
        { kind: 'label', disk: 1, partition: 2, label: 'x' },
        { kind: 'convertNtfs', disk: 2, partition: 1 }
      ],
      fixture()
    )
    expect(safe.destructive).toBe(false)
    expect(safe.destructiveDisks).toEqual([])
    const mixed = planQueue(
      [
        { kind: 'resize', disk: 1, partition: 1, size: 100 * GiB },
        { kind: 'delete', disk: 2, partition: 1 },
        { kind: 'format', disk: 1, partition: 3, fileSystem: 'exFAT', label: '' }
      ],
      fixture()
    )
    expect(mixed.destructive).toBe(true)
    expect(mixed.destructiveDisks).toEqual([1, 2])
  })

  it('predicts a layout per disk with partitions and free gaps', () => {
    const l = layoutOf(fixture())
    expect(l.map((x) => x.disk.number)).toEqual([0, 1, 2, 3, 4, 5])
    const d1 = l[1].segments.map((s) => (s.kind === 'free' ? `free ${s.size / GiB}` : `p${s.part.number}`))
    expect(d1[0]).toBe('p1')
    expect(d1[1]).toBe('p2')
    expect(d1[2]).toBe('free 200')
    expect(d1[3]).toBe('p3')
    expect(d1[4]).toMatch(/^free 39\d\./)
    expect(l[4].segments).toEqual([])
  })
})
