/** The counter readers: header matching in any language, folding a row into readings, names only. */
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import {
  LagCounterSource,
  PROCESS_COUNTERS,
  SYSTEM_COUNTERS,
  classifyColumns,
  foldProcessRow,
  foldSystemRow,
  parseCounterPath,
  processBaseName,
  type ProcessKey,
  type SystemKey
} from '../src/main/lag/counters'

describe('counter paths', () => {
  it('splits host, object, instance and counter', () => {
    expect(parseCounterPath('\\\\PC\\Process(chrome#2)\\% Processor Time')).toEqual({ object: 'Process', instance: 'chrome#2', counter: '% Processor Time' })
    expect(parseCounterPath('\\Memory\\Available MBytes')).toEqual({ object: 'Memory', instance: null, counter: 'Available MBytes' })
    expect(parseCounterPath('nonsense')).toBeNull()
  })

  it('strips the instance number from a program name', () => {
    expect(processBaseName('svchost#12')).toBe('svchost')
    expect(processBaseName('Game Control Center')).toBe('Game Control Center')
  })
})

function localMap(prefix: (en: string) => string): ReadonlyMap<SystemKey, string> {
  return new Map(SYSTEM_COUNTERS.map((c) => [c.key, prefix(c.en)]))
}

describe('column matching', () => {
  it('matches by local object and counter names, so a German Windows works', () => {
    const local = new Map<SystemKey, string>([
      ['cpu', '\\Prozessorinformationen(*)\\Prozessorauslastung (%)'],
      ['diskBusy', '\\Physikalischer Datenträger(_Total)\\Zeit (%)']
    ])
    const header = [
      '\\\\PC\\Prozessorinformationen(_Total)\\Prozessorauslastung (%)',
      '\\\\PC\\Prozessorinformationen(0,3)\\Prozessorauslastung (%)',
      '\\\\PC\\Physikalischer Datenträger(_Total)\\Zeit (%)',
      '\\\\PC\\Etwas anderes(x)\\Zeit (%)'
    ]
    const cols = classifyColumns(header, local)
    expect(cols[0]).toEqual({ key: 'cpu', instance: '_Total' })
    expect(cols[1]).toEqual({ key: 'cpu', instance: '0,3' })
    expect(cols[2]).toEqual({ key: 'diskBusy', instance: '_Total' })
    expect(cols[3]).toBeNull()
  })

  it('English paths map to themselves', () => {
    const local = localMap((en) => en)
    const cols = classifyColumns(['\\\\PC\\Memory\\Available MBytes', '\\\\PC\\Network Interface(Wi-Fi)\\Bytes Total/sec'], local)
    expect(cols[0]).toEqual({ key: 'memAvail', instance: null })
    expect(cols[1]).toEqual({ key: 'netBytes', instance: 'Wi-Fi' })
  })
})

describe('folding a machine row', () => {
  const header = [
    '\\\\PC\\Processor Information(_Total)\\% Processor Utility',
    '\\\\PC\\Processor Information(0,0)\\% Processor Utility',
    '\\\\PC\\Processor Information(0,1)\\% Processor Utility',
    '\\\\PC\\Processor Information(0,_Total)\\% Processor Utility',
    '\\\\PC\\PhysicalDisk(_Total)\\% Disk Time',
    '\\\\PC\\PhysicalDisk(_Total)\\Current Disk Queue Length',
    '\\\\PC\\Network Interface(Ethernet)\\Bytes Total/sec',
    '\\\\PC\\Network Interface(vEthernet)\\Bytes Total/sec',
    '\\\\PC\\Network Interface(Ethernet)\\Current Bandwidth',
    '\\\\PC\\Network Interface(vEthernet)\\Current Bandwidth',
    '\\\\PC\\Memory\\Available MBytes',
    '\\\\PC\\Memory\\% Committed Bytes In Use',
    '\\\\PC\\Processor Information(_Total)\\% Performance Limit'
  ]
  const cols = classifyColumns(header, localMap((en) => en))

  it('takes total CPU, the busiest core, the busiest adapter (not the sum) and its fill', () => {
    const r = foldSystemRow([42, 95, 12, 60, 88, 3, 5_000_000, 5_000_000, 100_000_000, 10_000_000_000, 4096, 61, 100], cols)
    expect(r.cpu).toBe(42)
    expect(r.cpuMaxCore).toBe(95)
    expect(r.diskBusy).toBe(88)
    expect(r.diskQueue).toBe(3)
    expect(r.netBytes).toBe(5_000_000)
    expect(r.netSat).toBeCloseTo(40, 5) // 5 MB/s = 40 Mbit/s of a 100 Mbit/s link
    expect(r.memAvailMb).toBe(4096)
    expect(r.memCommitPct).toBe(61)
    expect(r.perfLimit).toBe(100)
  })

  it('caps CPU at 100 (Processor Utility can read above it) and leaves unreadable values null', () => {
    const r = foldSystemRow([140, 130, null, null, 250, null, null, null, null, null, null, null, null], cols)
    expect(r.cpu).toBe(100)
    expect(r.cpuMaxCore).toBe(100)
    expect(r.diskBusy).toBe(100)
    expect(r.diskQueue).toBeNull()
    expect(r.netBytes).toBeNull()
    expect(r.netSat).toBeNull()
    expect(r.memAvailMb).toBeNull()
  })
})

describe('folding a program row', () => {
  const header = [
    '\\\\PC\\Process(_Total)\\% Processor Time',
    '\\\\PC\\Process(Idle)\\% Processor Time',
    '\\\\PC\\Process(chrome)\\% Processor Time',
    '\\\\PC\\Process(chrome#1)\\% Processor Time',
    '\\\\PC\\Process(game)\\% Processor Time',
    '\\\\PC\\Process(TiWorker)\\% Processor Time',
    '\\\\PC\\Process(chrome)\\IO Data Bytes/sec',
    '\\\\PC\\Process(chrome#1)\\IO Data Bytes/sec',
    '\\\\PC\\Process(game)\\IO Data Bytes/sec',
    '\\\\PC\\Process(TiWorker)\\IO Data Bytes/sec'
  ]
  const local = new Map<ProcessKey, string>(PROCESS_COUNTERS.map((c) => [c.key, c.en]))
  const cols = classifyColumns(header, local)

  it('sums same-named programs, converts to percent of the machine, leaves out the game, idle and totals', () => {
    const values = [800, 700, 80, 40, 400, 16, 2_000_000, 1_000_000, 5_000_000, 90_000_000]
    const procs = foldProcessRow(values, cols, 8, (n) => n === 'game')
    const names = procs.map((p) => p.name)
    expect(names).not.toContain('game')
    expect(names).not.toContain('Idle')
    expect(names).not.toContain('_Total')
    const chrome = procs.find((p) => p.name === 'chrome')
    expect(chrome?.cpu).toBeCloseTo(15, 5) // (80 + 40) / 8 cores
    expect(chrome?.ioBps).toBe(3_000_000)
    expect(procs.find((p) => p.name === 'TiWorker')?.ioBps).toBe(90_000_000)
  })

  it('only keeps names: a counter instance never carries a path or command line', () => {
    const procs = foldProcessRow([0, 0, 50, 0, 0, 0, 0, 0, 0, 0], cols, 4, () => false)
    for (const p of procs) {
      expect(Object.keys(p).sort()).toEqual(['cpu', 'ioBps', 'name'])
      expect(p.name).not.toMatch(/[\\/]/)
    }
  })

  it('keeps only the busiest programs', () => {
    const wide = Array.from({ length: 40 }, (_, i) => `\\\\PC\\Process(p${i})\\% Processor Time`)
    const wcols = classifyColumns(wide, local)
    const procs = foldProcessRow(
      wide.map((_, i) => 10 + i),
      wcols,
      1,
      () => false
    )
    expect(procs.length).toBeLessThanOrEqual(14)
    expect(procs[0]?.name).toBe('p39')
  })
})

describe('the live source with a fake typeperf', () => {
  class FakeChild extends EventEmitter {
    stdout: Readable
    stderr = new Readable({ read() {} })
    killed = false
    constructor(lines: string[]) {
      super()
      this.stdout = Readable.from(lines.map((l) => `${l}\n`))
    }
    kill(): boolean {
      this.killed = true
      return true
    }
  }

  it('resolves local names once, starts the two streams and the GPU one, and reads a value', async () => {
    const spawned: string[][] = []
    const children: FakeChild[] = []
    const sysHeader = '"(PDH-CSV 4.0)","\\\\PC\\Memory\\Available MBytes","\\\\PC\\Memory\\% Committed Bytes In Use"'
    let t = 0
    const source = new LagCounterSource({
      localPath: (en) => {
        if (/GPU Engine/.test(en)) throw new Error('no gpu counters here')
        return en
      },
      now: () => t,
      cores: 4,
      exclude: () => () => false,
      onProblem: () => undefined,
      spawnFn: (file, args) => {
        spawned.push(args)
        const lines = args.some((a) => /Memory/.test(a)) ? [sysHeader, '"10/14/2026 20:00:00.000","2048","71"'] : ['"(PDH-CSV 4.0)","\\\\PC\\Process(a)\\% Processor Time"', '"x","40"']
        const c = new FakeChild(lines)
        children.push(c)
        return c as unknown as ChildProcess
      }
    })
    source.tick()
    await new Promise((r) => setTimeout(r, 20))
    t += 1000
    expect(spawned.length).toBe(2)
    expect(spawned[0]).toContain('-si')
    const sys = source.system()
    expect(sys?.memAvailMb).toBe(2048)
    expect(sys?.memCommitPct).toBe(71)
    expect(source.gpuLoad()).toBeNull()
    source.stop()
    expect(children.every((c) => c.killed)).toBe(true)
    expect(source.system()).toBeNull()
  })
})
