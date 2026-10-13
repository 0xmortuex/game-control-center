/**
 * typeperf output parsing (English and a localized sample), the GPU engine maths, and the
 * long-lived typeperf process handling with a fake process.
 */
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import {
  CounterStream,
  CpuUtilitySampler,
  GpuEngineSampler,
  gpuLoadFromEngines,
  parseCounterValue,
  parseEngineInstance,
  TypeperfParser,
  type SpawnFn
} from '../src/main/overlay/counters'

const CPU_HEADER_EN = '"(PDH-CSV 4.0)","\\\\DESKTOP-L4CC18H\\Processor Information(_Total)\\% Processor Utility"'
// German Windows: object and counter names are translated, the instance "_Total" is not; the
// timestamp uses the local date format and the value a decimal comma.
const CPU_HEADER_DE = '"(PDH-CSV 4.0)","\\\\PC-ANNA\\Prozessorinformationen(_Total)\\Prozessorleistung (%)"'
const gpu = (pid: number, luid: string, phys: number, eng: number, type: string): string =>
  `\\\\HOST\\GPU Engine(pid_${pid}_luid_${luid}_phys_${phys}_eng_${eng}_engtype_${type})\\Utilization Percentage`

describe('typeperf CSV', () => {
  it('parses the English header and values and ignores the trailer lines', () => {
    const p = new TypeperfParser()
    expect(p.feed('')).toBeNull()
    expect(p.feed(CPU_HEADER_EN)).toEqual({ kind: 'header', paths: ['\\\\DESKTOP-L4CC18H\\Processor Information(_Total)\\% Processor Utility'] })
    expect(p.feed('"10/13/2026 22:32:01.074","144.738041"')).toEqual({ kind: 'values', values: [144.738041] })
    expect(p.feed('Exiting, please wait...')).toBeNull()
    expect(p.feed('The command completed successfully.')).toBeNull()
  })

  it('parses a localized sample: translated names, local timestamp, decimal comma', () => {
    const p = new TypeperfParser()
    const h = p.feed(CPU_HEADER_DE)
    expect(h?.kind).toBe('header')
    expect(p.feed('"13.10.2026 22:32:01,074","57,25"')).toEqual({ kind: 'values', values: [57.25] })
    expect(p.feed('"13.10.2026 22:32:02,074"," "')).toEqual({ kind: 'values', values: [null] })
  })

  it('values before a header, or with the wrong column count, are dropped', () => {
    const p = new TypeperfParser()
    expect(p.feed('"10/13/2026 22:32:01.074","1"')).toBeNull()
    p.feed('"(PDH-CSV 4.0)","a","b"')
    expect(p.feed('"t","1"')).toBeNull()
    expect(p.feed('"t","1","2"')).toEqual({ kind: 'values', values: [1, 2] })
  })

  it('parses counter values', () => {
    expect(parseCounterValue('12.5')).toBe(12.5)
    expect(parseCounterValue('12,5')).toBe(12.5)
    expect(parseCounterValue(' ')).toBeNull()
    expect(parseCounterValue('x')).toBeNull()
  })
})

describe('GPU engines like Task Manager', () => {
  it('reads the instance name whatever the language of the rest of the path', () => {
    expect(parseEngineInstance(gpu(1234, '0x00000000_0x00011153', 0, 3, '3D'))).toEqual({ pid: 1234, adapter: '0x00000000_0x00011153', engine: '0_3', type: '3D' })
    expect(parseEngineInstance('\\\\PC\\GPU-Engine(pid_9_luid_0x0_0x1_phys_0_eng_0_engtype_Compute_0)\\Auslastung (%)')?.type).toBe('Compute_0')
    expect(parseEngineInstance('\\\\PC\\Processor(_Total)\\x')).toBeNull()
  })

  it('adds the processes of one engine, takes the busiest 3D/compute engine, ignores copy and video', () => {
    const paths = [
      gpu(1, '0xA_0xB', 0, 0, '3D'),
      gpu(2, '0xA_0xB', 0, 0, '3D'),
      gpu(3, '0xA_0xB', 0, 1, 'Compute_0'),
      gpu(1, '0xA_0xB', 0, 2, 'Copy'),
      gpu(4, '0xA_0xB', 0, 3, 'VideoDecode')
    ]
    expect(gpuLoadFromEngines(paths, [40, 25, 30, 99, 99])).toBe(65)
  })

  it('caps one engine at 100 and picks the busier of two adapters', () => {
    const paths = [gpu(1, '0xA_0x1', 0, 0, '3D'), gpu(2, '0xA_0x1', 0, 0, '3D'), gpu(3, '0xC_0x2', 0, 0, '3D')]
    expect(gpuLoadFromEngines(paths, [70, 60, 90])).toBe(100)
    expect(gpuLoadFromEngines(paths, [10, 5, 90])).toBe(90)
  })

  it('is 0 for an idle GPU, and null (not a guess) when there is no engine counter at all', () => {
    expect(gpuLoadFromEngines([gpu(1, '0xA_0xB', 0, 0, '3D')], [0])).toBe(0)
    expect(gpuLoadFromEngines(['\\\\PC\\Memory\\Available'], [5])).toBeNull()
  })
})

// ---- a fake typeperf --------------------------------------------------------------------

class FakeChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false
  kill(): boolean {
    this.killed = true
    this.emit('exit', null)
    return true
  }
  line(text: string): void {
    this.stdout.write(`${text}\r\n`)
  }
}

function fakeSpawn(): { spawnFn: SpawnFn; children: FakeChild[]; calls: { file: string; args: string[] }[] } {
  const children: FakeChild[] = []
  const calls: { file: string; args: string[] }[] = []
  const spawnFn: SpawnFn = (file, args) => {
    calls.push({ file, args })
    const c = new FakeChild()
    children.push(c)
    return c as unknown as ChildProcess
  }
  return { spawnFn, children, calls }
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5))

describe('CounterStream', () => {
  it('spawns typeperf once with the paths and a 1 s interval, and delivers values', async () => {
    const f = fakeSpawn()
    const got: (number | null)[][] = []
    const s = new CounterStream({ onValues: (v) => void got.push(v), onProblem: () => undefined }, f.spawnFn, 'typeperf.exe')
    s.start(['\\Processor Information(_Total)\\% Processor Utility'])
    expect(f.calls).toEqual([{ file: 'typeperf.exe', args: ['\\Processor Information(_Total)\\% Processor Utility', '-si', '1'] }])
    f.children[0]?.line(CPU_HEADER_EN)
    f.children[0]?.line('"t","50.5"')
    await tick()
    expect(got).toEqual([[50.5]])
    expect(() => s.start(['x'])).toThrow(/already running/)
  })

  it('stop ends only the process it started and is not reported as a problem', async () => {
    const f = fakeSpawn()
    const problems: string[] = []
    const s = new CounterStream({ onValues: () => undefined, onProblem: (m) => void problems.push(m) }, f.spawnFn, 'typeperf.exe')
    s.start(['a'])
    s.stop()
    s.stop()
    await tick()
    expect(f.children[0]?.killed).toBe(true)
    expect(problems).toEqual([])
    expect(s.running).toBe(false)
  })

  it('an exit nobody asked for is a problem with the exit code and stderr', async () => {
    const f = fakeSpawn()
    const problems: string[] = []
    const s = new CounterStream({ onValues: () => undefined, onProblem: (m) => void problems.push(m) }, f.spawnFn, 'typeperf.exe')
    s.start(['a'])
    f.children[0]?.stderr.write('Error: no valid counters.')
    await tick()
    f.children[0]?.emit('exit', 1)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/exit code 1.*no valid counters/)
  })
})

describe('CpuUtilitySampler', () => {
  const localPath = (e: string): string => `LOCAL:${e}`

  it('streams the LOCAL counter path, caps at 100 and reads the last value', async () => {
    const f = fakeSpawn()
    let now = 1000
    const s = new CpuUtilitySampler({ localPath, now: () => now, spawnFn: f.spawnFn, exe: 'typeperf.exe' })
    s.start()
    expect(f.calls[0]?.args[0]).toBe('LOCAL:\\Processor Information(_Total)\\% Processor Utility')
    expect(s.read()).toBeNull()
    f.children[0]?.line(CPU_HEADER_EN)
    f.children[0]?.line('"t","144.738041"')
    await tick()
    expect(s.read()).toBe(100)
    f.children[0]?.line('"t","37.4"')
    await tick()
    expect(s.read()).toBe(37)
    now += 10_000
    expect(s.read()).toBeNull() // stale
    s.start() // already running: no second process
    expect(f.children).toHaveLength(1)
  })

  it('a path that cannot be resolved is a failure with the reason and is not retried', () => {
    const f = fakeSpawn()
    const s = new CpuUtilitySampler({
      localPath: () => {
        throw new Error('PDH 0xC0000BB8')
      },
      now: () => 0,
      spawnFn: f.spawnFn
    })
    s.start()
    s.start()
    expect(s.failure).toMatch(/could not be resolved for this Windows language: PDH 0xC0000BB8/)
    expect(f.calls).toHaveLength(0)
    expect(s.read()).toBeNull()
  })

  it('restarts after typeperf died, but not more often than every 10 s', async () => {
    const f = fakeSpawn()
    let now = 100_000
    const s = new CpuUtilitySampler({ localPath, now: () => now, spawnFn: f.spawnFn, exe: 'typeperf.exe' })
    s.start()
    f.children[0]?.emit('exit', 1)
    expect(s.failure).toMatch(/stopped on its own/)
    now += 2000
    s.start()
    expect(f.children).toHaveLength(1)
    now += 9000
    s.start()
    expect(f.children).toHaveLength(2)
    expect(s.failure).toBeNull()
  })

  it('stop kills the process it started', () => {
    const f = fakeSpawn()
    const s = new CpuUtilitySampler({ localPath, now: () => 0, spawnFn: f.spawnFn, exe: 'typeperf.exe' })
    s.start()
    s.stop()
    expect(f.children[0]?.killed).toBe(true)
  })
})

describe('GpuEngineSampler', () => {
  it('computes the load from the header and values, and restarts to pick up new processes', async () => {
    const f = fakeSpawn()
    let now = 5000
    const s = new GpuEngineSampler({ localPath: (e) => e, now: () => now, spawnFn: f.spawnFn, exe: 'typeperf.exe' }, 10_000)
    s.tick()
    const header = ['"(PDH-CSV 4.0)"', `"${gpu(1, '0xA_0xB', 0, 0, '3D')}"`, `"${gpu(2, '0xA_0xB', 0, 0, '3D')}"`].join(',')
    f.children[0]?.line(header)
    f.children[0]?.line('"t","20","30"')
    await tick()
    expect(s.read()).toBe(50)
    now += 3000
    s.tick()
    expect(f.children).toHaveLength(1)
    now += 8000 // refresh time: a game that started using the GPU later gets a column
    s.tick()
    expect(f.children).toHaveLength(2)
    expect(f.children[0]?.killed).toBe(true)
    expect(s.failure).toBeNull()
  })

  it('knows when Windows lists no GPU engine counters', async () => {
    const f = fakeSpawn()
    const s = new GpuEngineSampler({ localPath: (e) => e, now: () => 0, spawnFn: f.spawnFn, exe: 'typeperf.exe' })
    s.tick()
    f.children[0]?.line('"(PDH-CSV 4.0)","\\\\PC\\Memory\\Available"')
    await tick()
    expect(s.hasNoEngines).toBe(true)
    expect(s.read()).toBeNull()
  })
})
