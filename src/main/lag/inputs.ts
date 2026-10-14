/**
 * The real readings for the lag detective: Windows counters (counters.ts), the game's frame times
 * and FPS from the existing capture, and ping from the Network monitor. Nothing new is measured
 * here; this only puts the existing sources side by side once a second.
 */
import type { InputReading, LagInputs, RunningRef } from './recorder'
import type { LagCounterSource } from './counters'

export interface FrameLag {
  /** The longest and the middle frame time since the last call (ms). */
  maxMs: number
  medianMs: number
}

export interface RealInputsDeps {
  source: LagCounterSource
  /** The game's FPS now, null when there is no capture. */
  fps: () => number | null
  /** Frame times since the last call for this program, null when there are none (no capture running). */
  frames: (exe: string) => FrameLag | null
  /** The first ping target's last reading in ms, null when unavailable or lost. */
  ping: () => number | null
  pingSubscribe: () => void
  pingUnsubscribe: () => void
  // flight: begin
  /** The graphics card clock as a percent of its maximum, from the reading the overlay already took this second. Never a new read. */
  gpuClockPct?: () => number | null
  // flight: end
}

export class RealLagInputs implements LagInputs {
  private pingHeld = false

  constructor(private readonly d: RealInputsDeps) {}

  start(): void {
    if (!this.pingHeld) {
      this.d.pingSubscribe()
      this.pingHeld = true
    }
  }

  stop(): void {
    this.d.source.stop()
    if (this.pingHeld) {
      this.d.pingUnsubscribe()
      this.pingHeld = false
    }
  }

  tick(): void {
    this.d.source.tick()
  }

  read(game: RunningRef): InputReading {
    const sys = this.d.source.system()
    const frame = this.d.frames(game.exe)
    return {
      cpu: sys?.cpu ?? null,
      cpuMaxCore: sys?.cpuMaxCore ?? null,
      gpu: this.d.source.gpuLoad(),
      memAvailMb: sys?.memAvailMb ?? null,
      memCommitPct: sys?.memCommitPct ?? null,
      diskBusy: sys?.diskBusy ?? null,
      diskQueue: sys?.diskQueue ?? null,
      netBytes: sys?.netBytes ?? null,
      netSat: sys?.netSat ?? null,
      perfLimit: sys?.perfLimit ?? null,
      gpuClockPct: this.d.gpuClockPct?.() ?? null, // flight
      fps: this.d.fps(),
      frametimeMs: frame?.maxMs ?? null,
      frametimeMedMs: frame?.medianMs ?? null,
      pingMs: this.d.ping(),
      procs: this.d.source.programs()
    }
  }

  reduce(): string | null {
    this.d.source.stopPrograms()
    return 'the per-program list (the cause is then named without a program)'
  }
}
