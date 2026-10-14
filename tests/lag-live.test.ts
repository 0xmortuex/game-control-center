/**
 * Live check on THIS PC (skipped unless GCC_LAG_LIVE=1): starts the real typeperf streams the lag
 * detective uses for ~45 s with the real readers and prints what it read and what the readers
 * cost, per stream, in steady state (no restarts). Starts only its own typeperf.exe children
 * (stopped by handle) and changes nothing.
 *
 *   $env:GCC_LAG_LIVE=1; $env:GCC_LAG_LIVE_OUT='C:\temp\live.json'; npx vitest run tests/lag-live.test.ts
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import os from 'node:os'
import { describe, expect, it } from 'vitest'
import { LagCounterSource } from '../src/main/lag/counters'
import { localCounterPath } from '../src/main/native/pdh'
import { OverheadMeter } from '../src/main/lag/recorder'

const live = process.env['GCC_LAG_LIVE'] === '1'

interface Proc {
  Id: number
  ProcessName: string
  CPU: number
  Path: string
}

function cpuOf(pids: number[]): Proc[] {
  const text = execFileSync('powershell.exe', ['-NoProfile', '-Command', `@(Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,CPU,Path) | ConvertTo-Json -Compress; exit 0`], { encoding: 'utf8' })
  const parsed: unknown = JSON.parse(text.trim() || '[]')
  return (Array.isArray(parsed) ? parsed : [parsed]) as Proc[]
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe.skipIf(!live)('live counters', () => {
  it('reads real machine and program counters and reports the cost', async () => {
    const pids: number[] = []
    const meter = new OverheadMeter(10000)
    const problems: string[] = []
    const source = new LagCounterSource({
      localPath: localCounterPath,
      now: () => Date.now(),
      cores: os.cpus().length,
      exclude: () => (n) => n === 'typeperf' || n === 'node',
      onProblem: (m) => problems.push(m),
      onCost: (ms) => meter.add(ms),
      // No restarts during the measurement: this is the steady-state cost.
      processRefreshMs: 3_600_000,
      gpuRefreshMs: 3_600_000,
      spawnFn: (file, args): ChildProcess => {
        const c = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        if (c.pid) pids.push(c.pid)
        return c
      }
    })
    const samples: unknown[] = []
    let first: Proc[] = []
    let t0 = 0
    for (let i = 0; i < 45; i++) {
      source.tick()
      await sleep(1000)
      if (i === 7) {
        first = cpuOf(pids)
        t0 = Date.now()
      }
      if (i % 11 === 10) samples.push({ sys: source.system(), gpu: source.gpuLoad(), procs: source.programs().slice(0, 4) })
    }
    const last = cpuOf(pids)
    const wallSec = (Date.now() - t0) / 1000
    const labels = ['machine counters', 'program counters', 'GPU engines']
    const perStream = last.map((p) => {
      const before = first.find((f) => f.Id === p.Id)?.CPU ?? 0
      const idx = pids.indexOf(p.Id)
      return { stream: labels[idx] ?? `pid ${p.Id}`, pid: p.Id, exe: p.Path, cpuSecondsPerSecond: Math.round(((p.CPU - before) / wallSec) * 10_000) / 10_000 }
    })
    source.stop()
    const out = JSON.stringify({ wallSec, logicalCores: os.cpus().length, perStream, totalCpuSecondsPerSecond: perStream.reduce((a, s) => a + s.cpuSecondsPerSecond, 0), rowHandlingMs: meter.stats(), rows: meter.count, problems, samples }, null, 1)
    const outFile = process.env['GCC_LAG_LIVE_OUT']
    if (outFile) writeFileSync(outFile, out)
    expect(problems).toEqual([])
    expect(perStream.length).toBe(3)
    expect(source.system()).toBeNull()
  }, 90_000)
})
