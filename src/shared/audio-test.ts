/**
 * "Test my mic": turns a few seconds of the engine's own meter readings into a plain verdict.
 * There is no recording and no audio is stored: only the level numbers the engine already
 * reports about twenty times a second are read. Pure, so the thresholds are unit tested.
 */
import type { MicPresetName } from './mic'

/** One reading of the engine's meters (the input side, before the engine's processing). */
export interface MicTestFrame {
  micDb: number
  micPeakDb: number
  roomFloorDb: number
  talking: boolean
  /** The engine's running count of clipped samples/blocks. */
  clipped: number
}

export type MicVerdict = 'silent' | 'clipping' | 'noisy' | 'quiet' | 'good'

export const MIC_TEST_THRESHOLDS = {
  /** Loudest moment below this: nothing was heard at all (a hiss, not a voice). */
  silentPeakDb: -50,
  /** Peak at or above this counts as clipping even when the engine counted none. */
  clipPeakDb: -0.5,
  /** A room floor above this is a noisy room. */
  noisyFloorDb: -45,
  /** Speech less than this far above the floor is lost in the noise. */
  minSpeechAboveFloorDb: 20,
  /** Average speech level below this is too quiet. */
  quietSpeechDb: -36,
  /** Average speech level below this is very quiet (suggests the strongest preset). */
  veryQuietSpeechDb: -46,
  /** With no speech detected: a loudest moment below this is too quiet. */
  quietPeakDb: -30,
  /** Fewer readings than this is not a test. */
  minFrames: 8
} as const

export interface MicTestStats {
  frames: number
  /** Loudest moment, dBFS. */
  peakDb: number
  /** Average level while you were talking, dBFS; null when no speech was heard. */
  speechAvgDb: number | null
  /** The room's quiet level, dBFS. */
  floorDb: number
  /** Clipping events during the test. */
  clippedCount: number
  /** Share of the readings that were speech, 0..1. */
  talkingShare: number
}

export interface MicTestResult {
  verdict: MicVerdict
  /** One line: what is going on. */
  headline: string
  /** What to do about it, in plain words. */
  advice: string
  /** A preset that helps with this verdict; null = nothing to change. */
  suggestedPreset: MicPresetName | null
  stats: MicTestStats
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
}

const round1 = (n: number): number => Math.round(n * 10) / 10

export function micTestStats(frames: readonly MicTestFrame[]): MicTestStats {
  const T = MIC_TEST_THRESHOLDS
  if (frames.length < T.minFrames) throw new Error(`The engine sent only ${frames.length} level readings; a test needs at least ${T.minFrames}. Start the microphone and try again.`)
  const peakDb = Math.max(...frames.map((f) => Math.max(f.micPeakDb, f.micDb)))
  const floors = frames.map((f) => f.roomFloorDb).filter((v) => v > -119)
  const floorDb = floors.length > 0 ? median(floors) : Math.min(...frames.map((f) => f.micDb))
  let speech = frames.filter((f) => f.talking)
  if (speech.length === 0) speech = frames.filter((f) => f.micDb > floorDb + 10 && f.micDb > -60)
  const speechAvgDb = speech.length > 0 ? speech.reduce((a, f) => a + f.micDb, 0) / speech.length : null
  const first = frames[0]?.clipped ?? 0
  const last = Math.max(...frames.map((f) => f.clipped))
  return {
    frames: frames.length,
    peakDb: round1(peakDb),
    speechAvgDb: speechAvgDb === null ? null : round1(speechAvgDb),
    floorDb: round1(floorDb),
    clippedCount: Math.max(0, last - first),
    talkingShare: Math.round((speech.length / frames.length) * 100) / 100
  }
}

export function analyseMicTest(frames: readonly MicTestFrame[]): MicTestResult {
  const T = MIC_TEST_THRESHOLDS
  const stats = micTestStats(frames)
  const make = (verdict: MicVerdict, headline: string, advice: string, suggestedPreset: MicPresetName | null): MicTestResult => ({ verdict, headline, advice, suggestedPreset, stats })

  if (stats.peakDb < T.silentPeakDb) {
    return make(
      'silent',
      'Nothing was heard.',
      'Check that the right microphone is chosen under Routing and devices, that it is not muted in Windows, and that you spoke during the test.',
      null
    )
  }
  if (stats.clippedCount > 0 || stats.peakDb >= T.clipPeakDb) {
    return make(
      'clipping',
      'Your voice is too loud and distorts.',
      'Move the microphone a little further from your mouth, or lower its volume in Windows. The Natural preset is gentler on loud voices.',
      'Natural'
    )
  }
  if (stats.floorDb > T.noisyFloorDb || (stats.speechAvgDb !== null && stats.speechAvgDb - stats.floorDb < T.minSpeechAboveFloorDb)) {
    return make(
      'noisy',
      'The room is noisy compared with your voice.',
      'Turn off fans or the TV, and move closer to the microphone. The Clear preset cleans noise strongly.',
      'Clear'
    )
  }
  const quiet = stats.speechAvgDb !== null ? stats.speechAvgDb < T.quietSpeechDb : stats.peakDb < T.quietPeakDb
  if (quiet) {
    const veryQuiet = stats.speechAvgDb !== null && stats.speechAvgDb < T.veryQuietSpeechDb
    return make(
      'quiet',
      'Your voice is too quiet.',
      veryQuiet
        ? 'Move closer to the microphone or raise its volume in Windows. The Max preset lifts a very quiet voice the most.'
        : 'Move a little closer to the microphone. The Loud preset lifts your voice for noisy game chat.',
      veryQuiet ? 'Max' : 'Loud'
    )
  }
  return make('good', 'Your microphone sounds good.', 'Nothing needs changing. People on the call should hear you clearly.', null)
}
