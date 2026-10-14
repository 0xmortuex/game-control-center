/**
 * GCC_LAG_FIXTURE=1 (safe mode only): scripted readings instead of Windows counters, so the whole
 * lag detective (recorder, detector, analysis, the session record, the pages) can be driven and
 * shown without a heavy game or a real stall. The script repeats every 130 seconds:
 *
 *   s 20  a disk stall (Windows Update writing) with a long frame
 *   s 45  a ping spike with a full network link
 *   s 70  an FPS drop while a recorder program eats the CPU
 *   s 100 a long frame with nothing readable moving
 */
import { emptySample } from '../../shared/lag-engine'
import type { InputReading, LagInputs, RunningRef } from './recorder'

export const FIXTURE_PERIOD = 130

export function fixtureReading(n: number): InputReading {
  const s = n % FIXTURE_PERIOD
  const { t: _t, ...base } = emptySample(0)
  void _t
  const r: InputReading = {
    ...base,
    cpu: 36 + (s % 5),
    cpuMaxCore: 68 + (s % 7),
    gpu: 72 + (s % 4),
    memAvailMb: 6200,
    memCommitPct: 54,
    diskBusy: 4 + (s % 3),
    diskQueue: 0.1,
    netBytes: 60_000,
    netSat: 1,
    perfLimit: 100,
    fps: 141 + (s % 5),
    frametimeMs: 8.2,
    frametimeMedMs: 7,
    pingMs: 21 + (s % 3),
    procs: [
      { name: 'discord', cpu: 2, ioBps: 12_000 },
      { name: 'chrome', cpu: 3, ioBps: 30_000 }
    ]
  }
  if (s >= 18 && s <= 23) {
    r.diskBusy = 100
    r.diskQueue = 9
    r.procs = [
      { name: 'TiWorker', cpu: 7, ioBps: 95_000_000 },
      { name: 'chrome', cpu: 3, ioBps: 30_000 }
    ]
    if (s === 20) {
      r.frametimeMs = 168
      r.fps = 61
    }
  }
  if (s >= 44 && s <= 47) {
    r.netSat = 90
    r.netBytes = 11_000_000
    if (s === 45) r.pingMs = 260
  }
  if (s >= 70 && s <= 78) {
    r.cpu = 81
    r.cpuMaxCore = 92
    r.fps = 38
    r.frametimeMedMs = 26
    r.procs = [
      { name: 'obs64', cpu: 41, ioBps: 4_000_000 },
      { name: 'chrome', cpu: 3, ioBps: 30_000 }
    ]
  }
  if (s === 100) {
    r.frametimeMs = 95
    r.fps = 120
  }
  return r
}

export class FixtureLagInputs implements LagInputs {
  private n = 0

  start(): void {
    this.n = 0
  }

  stop(): void {
    this.n = 0
  }

  tick(): void {
    this.n++
  }

  read(_game: RunningRef): InputReading {
    return fixtureReading(this.n)
  }
}
