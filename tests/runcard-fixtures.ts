import { buildCard, HIST_BINS, sharesFromCounts, type HardwareInfo, type RunCard } from '../src/shared/runcard'
import type { SessionRecord } from '../src/shared/sessions'

export const HARDWARE: HardwareInfo = { gpu: 'NVIDIA GeForce RTX 4070', cpu: 'AMD Ryzen 7 5800X 8-Core Processor', ramGb: 32, osBuild: 'Windows 10.0.26300' }

export function histogram(): number[] {
  const counts = new Array<number>(HIST_BINS).fill(0)
  counts[3] = 10
  counts[4] = 70
  counts[5] = 15
  counts[9] = 5
  return sharesFromCounts(counts) as number[]
}

export function session(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 's-1',
    gameId: 'valorant',
    gameName: 'VALORANT',
    exe: 'C:\\Games\\secret-launcher.exe',
    startedAt: '2026-10-12T18:00:00.000Z',
    endedAt: '2026-10-12T19:00:00.000Z',
    durationMs: 3_600_000,
    applied: { bypass: { profileName: 'My home bypass', byGame: true }, boost: true, gamma: 'light', crosshair: true, overlay: true },
    restore: 'clean',
    endReason: 'game-exited',
    problems: ['Could not restore C:\\Users\\Bob\\AppData\\x'],
    notes: ['Chrome.exe was closed'],
    clockWarning: false,
    summary: {
      frames: 200000,
      avgFps: 240.5,
      low1Fps: 150.2,
      low01Fps: 110.9,
      spikes: 4,
      maxFrametimeMs: 40,
      avgCpuLoad: 45,
      avgGpuLoad: 70,
      histogram: histogram(),
      bottleneck: {
        v: 1,
        kind: 'gpu-bound',
        confidence: 0.82,
        level: 'high',
        activeSec: 3000,
        totalSec: 3600,
        evidence: { fpsAvg: 240, gpuAvg: 95, gpuHighSec: 2800, cpuAvg: 40, maxCoreAvg: 60, maxCoreP95: 80, ramFreeMinPct: 30, commitMaxPct: 50, diskAvg: 5, diskP95: 10, gpuTempMax: 70, cpuTempMax: 65, clockRatioMin: 0.95, frametimeCv: 0.1, spikeSec: 3, spikeDiskSec: 0, pingAvg: null, pingP95: null, capFps: null },
        secondary: null,
        inferred: false,
        missing: []
      }
    },
    incidents: [],
    ...over
  }
}

export function card(over: Partial<RunCard> = {}): RunCard {
  return { ...buildCard({
    session: session(),
    gameLabel: 'VALORANT',
    hardware: HARDWARE,
    user: { resolution: '1920x1080', preset: 'Low', note: 'ranked match' },
    boostPreset: 'Competitive',
    tweaks: ['Minimum processor state'],
    histogram: histogram(),
    redact: (t) => t
  }), ...over }
}
