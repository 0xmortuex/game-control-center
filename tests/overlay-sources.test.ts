import { describe, expect, it } from 'vitest'
import { isSafeExeName, PresentMonParser, presentMonArgs } from '../src/main/overlay/presentmon'
import { parseNvidiaSmi, pickLhmCpuTemp, pickLhmGpuTemp, SensorReader, type SensorDeps } from '../src/main/overlay/sensors'

// The header is the PresentMon 2.x CSV header. The flags used below are the ones listed by
// `PresentMon-2.6.0-x64.exe --help`, and every column name used here is present in that binary.
const HEADER_2X =
  'Application,ProcessID,SwapChainAddress,PresentRuntime,SyncInterval,PresentFlags,AllowsTearing,PresentMode,FrameType,CPUStartTime,FrameTime,CPUBusy,CPUWait,GPULatency,GPUTime,GPUBusy,GPUWait,VideoBusy,DisplayLatency,DisplayedTime'

describe('PresentMon CSV parsing', () => {
  it('reads FrameTime, ProcessID and SwapChainAddress from the 2.x header', () => {
    const p = new PresentMonParser()
    expect(p.feed(HEADER_2X)).toBeNull()
    expect(p.hasHeader()).toBe(true)
    const row = 'game.exe,4242,0x000001F2A3B4C5D6,DXGI,0,0,1,Hardware: Independent Flip,Application,1.5,16.667,3.2,0.1,5.0,10.2,10.0,0.2,0,20.1,16.7'
    expect(p.feed(row)).toEqual({ pid: 4242, swapChain: '0x000001F2A3B4C5D6', ms: 16.667 })
  })

  it('supports the 1.x MsBetweenPresents column', () => {
    const p = new PresentMonParser()
    p.feed('Application,ProcessID,SwapChainAddress,MsBetweenPresents')
    expect(p.feed('game.exe,1,0xAA,8.33')?.ms).toBeCloseTo(8.33)
  })

  it('ignores noise before the header, NA values and impossible numbers', () => {
    const p = new PresentMonParser()
    expect(p.feed('game.exe,1,0xAA,8.33')).toBeNull()
    expect(p.feed('')).toBeNull()
    p.feed('Application,ProcessID,SwapChainAddress,FrameTime')
    expect(p.feed('x,1,0xAA,NA')).toBeNull()
    expect(p.feed('x,1,0xAA,-3')).toBeNull()
    expect(p.feed('x,1,0xAA,99999')).toBeNull()
    expect(p.feed('x,abc,0xAA,5')).toBeNull()
    expect(p.feed('x,7,0xAA,5')).toEqual({ pid: 7, swapChain: '0xAA', ms: 5 })
  })

  it('raises when the header lacks the frame time column (a different PresentMon format)', () => {
    const p = new PresentMonParser()
    expect(() => p.feed('Application,ProcessID,SwapChainAddress,Something')).toThrow(/lacks the column\(s\) FrameTime/)
  })
})

describe('PresentMon arguments', () => {
  it('uses only flags PresentMon 2.6.0 lists, with the program name', () => {
    const args = presentMonArgs('Game.exe')
    expect(args).toEqual(['--process_name', 'Game.exe', '--output_stdout', '--no_console_stats', '--v2_metrics', '--stop_existing_session', '--session_name', 'GameControlCenter'])
    const listedByHelp = new Set([
      '--process_name',
      '--output_stdout',
      '--no_console_stats',
      '--v2_metrics',
      '--stop_existing_session',
      '--session_name'
    ])
    for (const a of args.filter((x) => x.startsWith('--'))) expect(listedByHelp.has(a)).toBe(true)
  })

  it('refuses anything that is not a plain program name', () => {
    expect(isSafeExeName('Game.exe')).toBe(true)
    expect(isSafeExeName('My Game (x64).exe')).toBe(true)
    for (const bad of ['--output_file', '--x.exe', 'C:\\Windows\\a.exe', 'a/b.exe', '..\\a.exe', 'game', '', 'a.exe\n', 'a|b.exe']) {
      expect(isSafeExeName(bad)).toBe(false)
    }
    expect(() => presentMonArgs('--output_file')).toThrow(/refusing/)
  })
})

describe('sensor parsing', () => {
  it('parses nvidia-smi', () => {
    expect(parseNvidiaSmi('45, 48\r\n')).toEqual({ load: 45, temp: 48 })
    expect(parseNvidiaSmi('[N/A], 50')).toEqual({ load: null, temp: 50 })
    expect(() => parseNvidiaSmi('')).toThrow()
    expect(() => parseNvidiaSmi('abc, 5')).toThrow(/unexpected/)
  })

  it('picks the CPU package temperature from LibreHardwareMonitor', () => {
    const sensors = [
      { Name: 'GPU Core', Identifier: '/gpu-nvidia/0/temperature/0', SensorType: 'Temperature', Value: 50 },
      { Name: 'Core #1', Identifier: '/intelcpu/0/temperature/0', SensorType: 'Temperature', Value: 60 },
      { Name: 'CPU Package', Identifier: '/intelcpu/0/temperature/8', SensorType: 'Temperature', Value: 66 }
    ]
    expect(pickLhmCpuTemp(sensors)).toBe(66)
    expect(pickLhmGpuTemp(sensors)).toBe(50)
    expect(pickLhmCpuTemp([])).toBeNull()
    expect(pickLhmGpuTemp([])).toBeNull()
  })
})

describe('SensorReader reasons', () => {
  const baseDeps = (over: Partial<SensorDeps> = {}): { deps: SensorDeps; problems: string[] } => {
    const problems: string[] = []
    const deps: SensorDeps = {
      cpu: { start: () => undefined, stop: () => undefined, read: () => 37, failure: null },
      gpu: { tick: () => undefined, stop: () => undefined, read: () => 12, failure: null, hasNoEngines: false },
      hasNvidia: false,
      legacyCpuLoad: async () => 99.4,
      nvidiaSmi: async () => '50, 61',
      lhmPresent: async () => false,
      lhmSensors: async () => [],
      now: () => 1_000_000,
      onProblem: (m) => void problems.push(m),
      ...over
    }
    return { deps, problems }
  }

  it('CPU load comes from the counter, GPU load from the engine counters without NVIDIA', async () => {
    const { deps } = baseDeps()
    const r = await new SensorReader(deps).read()
    expect(r.cpuLoad).toEqual({ value: 37, unavailable: null })
    expect(r.gpuLoad).toEqual({ value: 12, unavailable: null })
  })

  it('missing CPU and GPU temperatures say LibreHardwareMonitor as administrator', async () => {
    const { deps } = baseDeps()
    const r = await new SensorReader(deps).read()
    expect(r.cpuTemp.value).toBeNull()
    expect(r.cpuTemp.unavailable).toMatch(/LibreHardwareMonitor running as administrator/)
    expect(r.cpuTemp.unavailable).toMatch(/does not expose CPU temperature to normal apps/)
    expect(r.cpuTemp.short).toBe('needs LibreHardwareMonitor')
    expect(r.gpuTemp.unavailable).toMatch(/LibreHardwareMonitor/)
  })

  it('reads temperatures once LibreHardwareMonitor runs, and notices it starting later', async () => {
    let present = false
    let t = 1_000_000
    const { deps } = baseDeps({
      lhmPresent: async () => present,
      lhmSensors: async () => [
        { Name: 'CPU Package', Identifier: '/amdcpu/0/temperature/2', SensorType: 'Temperature', Value: 71.4 },
        { Name: 'GPU Core', Identifier: '/gpu-amd/0/temperature/0', SensorType: 'Temperature', Value: 55 }
      ],
      now: () => t
    })
    const reader = new SensorReader(deps)
    expect((await reader.read()).cpuTemp.value).toBeNull()
    present = true
    t += 40_000
    const r = await reader.read()
    expect(r.cpuTemp.value).toBe(71)
    expect(r.gpuTemp.value).toBe(55)
  })

  it('falls back to the older CPU estimate with the reason, and says so once', async () => {
    const { deps, problems } = baseDeps({ cpu: { start: () => undefined, stop: () => undefined, read: () => null, failure: 'typeperf stopped on its own (exit code 1)' } })
    const reader = new SensorReader(deps)
    const r = await reader.read()
    await reader.read()
    expect(r.cpuLoad.value).toBe(99)
    expect(r.cpuLoad.note).toMatch(/typeperf stopped on its own/)
    expect(r.cpuLoad.note).toMatch(/older estimate/)
    expect(problems).toHaveLength(1)
  })

  it('a counter that cannot be resolved on this language is raised and shown, not hidden', async () => {
    const { deps, problems } = baseDeps({
      gpu: { tick: () => undefined, stop: () => undefined, read: () => null, failure: 'the GPU counter could not be resolved for this Windows language: PDH 0xC0000BB8', hasNoEngines: false }
    })
    const r = await new SensorReader(deps).read()
    expect(r.gpuLoad.value).toBeNull()
    expect(r.gpuLoad.unavailable).toMatch(/could not be resolved for this Windows language/)
    expect(problems.some((p) => /GPU load/.test(p))).toBe(true)
  })

  it('NVIDIA load and temperature come from nvidia-smi, a failing tool is reported per value', async () => {
    const ok = await new SensorReader(baseDeps({ hasNvidia: true }).deps).read()
    expect(ok.gpuLoad.value).toBe(50)
    expect(ok.gpuTemp.value).toBe(61)
    const bad = baseDeps({
      hasNvidia: true,
      nvidiaSmi: async () => {
        throw new Error('driver not loaded')
      }
    })
    const r = await new SensorReader(bad.deps).read()
    expect(r.cpuLoad.value).toBe(37) // the rest of the reading survives
    expect(r.gpuLoad.unavailable).toMatch(/driver not loaded/)
    expect(bad.problems.join(' ')).toMatch(/nvidia-smi/)
  })
})
