/** Synthetic once-a-second readings for the lag detective tests. */
import { emptySample, type LagSample } from '../src/shared/lag-engine'

export const T0 = Date.parse('2026-10-14T20:00:00.000Z')

/** A quiet game second: steady 7 ms frames (143 FPS), light load, 20 ms ping. */
export function quiet(i: number, over: Partial<LagSample> = {}): LagSample {
  return {
    ...emptySample(T0 + i * 1000),
    cpu: 35,
    cpuMaxCore: 70,
    gpu: 70,
    memAvailMb: 6000,
    memCommitPct: 55,
    diskBusy: 4,
    diskQueue: 0.1,
    netBytes: 40_000,
    netSat: 1,
    perfLimit: 100,
    fps: 143,
    frametimeMs: 8.5,
    frametimeMedMs: 7,
    pingMs: 20,
    procs: [
      { name: 'discord', cpu: 2, ioBps: 10_000 },
      { name: 'chrome', cpu: 3, ioBps: 20_000 }
    ],
    ...over
  }
}

/** n quiet seconds starting at second `from`, with `change(i)` applied to the ones it returns something for. */
export function run(from: number, n: number, change?: (i: number) => Partial<LagSample> | null): LagSample[] {
  const out: LagSample[] = []
  for (let i = from; i < from + n; i++) out.push(quiet(i, change?.(i) ?? {}))
  return out
}
