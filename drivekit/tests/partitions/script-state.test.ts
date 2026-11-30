import { describe, expect, it } from 'vitest'
import { buildScript, buildState, GiB, HELPERS, MiB, parseExtra, parseRun, planQueue, type BaseDisk } from '../../src/engine/partitions-ops'
import { fixture } from './fixture'

describe('buildScript', () => {
  it('puts the helpers first and wraps each step in markers, in order', () => {
    const p = planQueue(
      [
        { kind: 'resize', disk: 1, partition: 1, size: 100 * GiB },
        { kind: 'label', disk: 1, partition: 2, label: 'x' }
      ],
      fixture()
    )
    const s = buildScript(p.steps)
    expect(s.startsWith(HELPERS)).toBe(true)
    const marks = [...s.matchAll(/##DK-STEP (\d) (BEGIN|DONE)/g)].map((m) => `${m[1]}${m[2]}`)
    expect(marks).toEqual(['1BEGIN', '1DONE', '2BEGIN', '2DONE'])
    expect(s.indexOf('Resize-Partition')).toBeLessThan(s.indexOf('Set-Volume'))
  })

  it('refuses an empty queue', () => {
    expect(() => buildScript([])).toThrow(/nothing to apply/)
  })

  it('checks partition identity and supported sizes at run time', () => {
    expect(HELPERS).toMatch(/function Get-DkPart/)
    expect(HELPERS).toMatch(/\$found\.Count -ne 1/)
    expect(HELPERS).toMatch(/\$found\[0\]\.Size -ne \$Size/)
    expect(HELPERS).toMatch(/Get-PartitionSupportedSize/)
  })
})

describe('parseRun', () => {
  it('reports success when every step finished', () => {
    const r = parseRun(0, '##DK-STEP 1 BEGIN\nok\n##DK-STEP 1 DONE\n##DK-STEP 2 BEGIN\n##DK-STEP 2 DONE\n', '', 2)
    expect(r).toMatchObject({ ok: true, completed: 2, failedStep: null, error: '', output: 'ok' })
  })

  it('reports the step that failed, also from UTF-16 output', () => {
    const utf16ish = '\uFFFD\uFFFD' + '##DK-STEP 1 BEGIN\r\n##DK-STEP 1 DONE\r\n##DK-STEP 2 BEGIN\r\n'.split('').join('\u0000')
    const r = parseRun(1, utf16ish, 'Size not supported', 3)
    expect(r).toMatchObject({ ok: false, completed: 1, failedStep: 2, error: 'Size not supported' })
  })

  it('does not report success when the script stopped early without an error', () => {
    const r = parseRun(0, '##DK-STEP 1 BEGIN\n##DK-STEP 1 DONE\n', '', 2)
    expect(r.ok).toBe(false)
    expect(r.failedStep).toBe(2)
    expect(r.error).toMatch(/after 1 of 2 steps/)
  })
})

describe('buildState', () => {
  const base: BaseDisk[] = [
    {
      number: 0,
      name: 'SSD',
      size: 100 * GiB,
      partitionStyle: 'GPT',
      sectorSize: 512,
      isSystem: true,
      isBoot: true,
      partitions: [
        { number: 1, offset: MiB, size: 100 * MiB, letter: null, label: null, fileSystem: null, type: 'System' },
        { number: 2, offset: 101 * MiB, size: 50 * GiB, letter: 'C', label: null, fileSystem: 'NTFS', type: 'Basic' },
        { number: 3, offset: 101 * MiB + 50 * GiB, size: 700 * MiB, letter: null, label: null, fileSystem: null, type: 'Recovery' }
      ]
    }
  ]
  const extra = JSON.stringify({
    volumes: [
      { Path: '\\\\?\\Volume{c}\\', FileSystem: 'NTFS', FileSystemLabel: 'Win', Size: 50 * GiB, SizeRemaining: 20 * GiB },
      { Path: '\\\\?\\Volume{r}\\', FileSystem: 'NTFS', FileSystemLabel: '', Size: 700 * MiB, SizeRemaining: 100 * MiB }
    ],
    parts: [
      { Disk: 0, Number: 1, GptType: '{C12A7328-F81F-11D2-BA4B-00A0C93EC93B}', MbrType: null, IsSystem: true, IsBoot: false, IsActive: false, Paths: '\\\\?\\Volume{e}\\' },
      { Disk: 0, Number: 2, GptType: '{ebd0a0a2-b9e5-4433-87c0-68b6b72699c7}', MbrType: null, IsSystem: false, IsBoot: true, IsActive: false, Paths: ['C:\\', '\\\\?\\Volume{C}\\'] },
      { Disk: 0, Number: 3, GptType: '{de94bba4-06d1-4d40-a16a-bfd50179d6ac}', MbrType: null, IsSystem: false, IsBoot: false, IsActive: false, Paths: '\\\\?\\Volume{r}\\' }
    ],
    disks: { Number: 0, IsOffline: false, IsReadOnly: false },
    letters: ['C', 'X'],
    sizes: [
      { Disk: 0, Number: 1, Min: null, Max: null, Error: 'Access to a CIM resource was not available to the client.' },
      { Disk: 0, Number: 2, Min: 30 * GiB, Max: 50 * GiB, Error: null }
    ]
  })

  it('merges flags, volumes by access path and supported sizes', () => {
    const { state, notes } = buildState(base, parseExtra(extra), 'C:')
    expect(state.systemLetter).toBe('C')
    expect(state.reservedLetters).toEqual(['X'])
    const [esp, c, rec] = state.disks[0].partitions
    expect(esp).toMatchObject({ isSystem: true, gptType: '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}', sizeMin: null })
    expect(c).toMatchObject({ isBoot: true, label: 'Win', fileSystem: 'NTFS', usedBytes: 30 * GiB, sizeMin: 30 * GiB, sizeMax: 50 * GiB })
    expect(rec).toMatchObject({ fileSystem: 'NTFS', usedBytes: 600 * MiB, sizeMin: null })
    expect(notes).toEqual(['Exact resize limits need administrator rights; Windows checks them when the queue runs.'])
    expect(state.disks[0]).toMatchObject({ isOffline: false, isReadOnly: false })
  })

  it('fails loudly when the layout changed between the two reads', () => {
    const x = parseExtra(extra)
    expect(() => buildState(base, { ...x, disks: [] }, 'C:')).toThrow(/Disk 0 disappeared/)
    expect(() => buildState(base, { ...x, parts: x.parts.slice(1) }, 'C:')).toThrow(/Partition 1 on disk 0 changed/)
    expect(() => buildState(base, x, 'weird')).toThrow(/Unexpected Windows drive/)
  })
})
