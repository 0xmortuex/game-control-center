import { describe, expect, it } from 'vitest'
import { findPresentMon, fpsFromFrametimes, PresentMonParser, presentMonArgs, trimToWindow } from '../src/main/overlay/presentmon'
import { parseNvidiaSmi, pickLhmCpuTemp } from '../src/main/overlay/sensors'

describe('PresentMon parsing', () => {
  it('finds the FrameTime column of PresentMon 2.x', () => {
    const p = new PresentMonParser()
    expect(p.feed('Application,ProcessID,SwapChainAddress,PresentRuntime,SyncInterval,PresentFlags,AllowsTearing,PresentMode,CPUStartTime,FrameTime,CPUBusy')).toBeNull()
    expect(p.hasHeader()).toBe(true)
    expect(p.feed('game.exe,123,0x1,DXGI,0,0,1,Hardware: Independent Flip,1.5,16.667,3.2')).toBeCloseTo(16.667)
  })

  it('supports the 1.x MsBetweenPresents column', () => {
    const p = new PresentMonParser()
    p.feed('Application,ProcessID,MsBetweenPresents')
    expect(p.feed('game.exe,1,8.33')).toBeCloseTo(8.33)
  })

  it('ignores junk and data before the header', () => {
    const p = new PresentMonParser()
    expect(p.feed('game.exe,1,8.33')).toBeNull()
    p.feed('Application,FrameTime')
    expect(p.feed('x,NA')).toBeNull()
    expect(p.feed('x,-3')).toBeNull()
  })

  it('computes FPS over a window', () => {
    expect(fpsFromFrametimes([])).toBeNull()
    expect(fpsFromFrametimes([16.666, 16.666, 16.668])).toBeCloseTo(60, 1)
    expect(trimToWindow([100, 100, 10, 10, 10], 25)).toEqual([10, 10])
  })

  it('only looks for PresentMon under Program Files', () => {
    const dirs: Record<string, string[]> = {
      'C:\\Program Files\\Intel\\PresentMon\\PresentMonCli': ['PresentMon-2.3.0-x64.exe', 'PresentMonService.exe']
    }
    expect(findPresentMon('C:\\Program Files', (d) => dirs[d] ?? [])).toBe('C:\\Program Files\\Intel\\PresentMon\\PresentMonCli\\PresentMon-2.3.0-x64.exe')
    expect(findPresentMon('C:\\Program Files', () => [])).toBeNull()
  })

  it('builds PresentMon 2.x arguments for one process', () => {
    expect(presentMonArgs(42)).toEqual(expect.arrayContaining(['--process_id', '42', '--output_stdout', '--terminate_on_proc_exit']))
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
    expect(pickLhmCpuTemp([])).toBeNull()
  })
})
