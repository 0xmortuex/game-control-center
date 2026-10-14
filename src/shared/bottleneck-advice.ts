/**
 * Bottleneck coach, part 2: plain-language advice for a verdict. Pure text and a mapping: no
 * numbers are invented here. Every sentence about FPS is a class of effect (high / low / none),
 * never an exact gain, and each class says what would NOT help.
 *
 * `evidenceLines` turns the stored numbers into the sentences the card shows ("GPU 97% for 8 min,
 * busiest CPU core 61%"), and `missingHelp` says exactly what to enable for a missing reading.
 */
import type { BottleneckEvidence, BottleneckKind, BottleneckVerdict, MissingCode } from './bottleneck'

// bottleneck: begin

export type EffectClass = 'high' | 'low' | 'none'
/** GCC things a suggestion can offer as a button; the page maps each to a real route/action. */
export type CoachAction = 'boost-preset' | 'overlay-on' | 'doctor' | 'sessions'

export interface Suggestion {
  text: string
  effect: EffectClass
  action?: CoachAction
}

export interface Advice {
  headline: string
  explain: string
  helps: Suggestion[]
  wontHelp: string[]
}

export const KIND_LABEL: Record<BottleneckKind, string> = {
  'gpu-bound': 'GPU-bound',
  'cpu-main-thread': 'CPU main-thread-bound',
  'cpu-wide': 'CPU-bound (all cores busy)',
  'memory-pressure': 'Memory pressure',
  'frame-cap': 'Frame-cap / V-Sync limited',
  thermal: 'Thermal or power throttled',
  'disk-stalls': 'Disk / streaming stalls',
  network: 'Network-bound',
  unclear: 'Unclear'
}

export const ACTION_LABEL: Record<CoachAction, string> = {
  'boost-preset': 'Open Game boost',
  'overlay-on': 'Show the overlay',
  doctor: 'Open Doctor',
  sessions: 'Open Sessions'
}

const ADVICE: Record<BottleneckKind, Advice> = {
  'gpu-bound': {
    headline: 'Your graphics card is the limit.',
    explain: 'The GPU was running flat out while the CPU still had room, so the game waits on graphics, not on the processor.',
    helps: [
      { text: 'Lower the render resolution, or use resolution scale / DLSS / FSR / XeSS if the game has it.', effect: 'high' },
      { text: 'Lower shadow, reflection and effects quality, which cost the GPU the most.', effect: 'high' },
      { text: 'Close other programs that use the GPU (browser video, capture tools, a second game).', effect: 'low', action: 'boost-preset' },
      { text: 'Lower texture quality only if the card is short of video memory; otherwise it changes little.', effect: 'low' },
      { text: 'Cap the frame rate just below what the GPU reaches, for steadier frame times (not for more FPS).', effect: 'low' }
    ],
    wontHelp: ['A faster CPU will not help while you are GPU-bound.', 'More system RAM will not raise FPS here.', 'Boosting process priority barely moves a GPU limit.']
  },
  'cpu-main-thread': {
    headline: 'One processor thread is the limit.',
    explain: 'The game has one thread (usually the one that drives the game and the draw calls) that is at its maximum while the rest of the CPU and the GPU wait on it.',
    helps: [
      { text: 'Lower the settings that add CPU work: view distance, crowd or object density, simulation and physics quality.', effect: 'high' },
      { text: 'Close background programs that wake the same core (launchers, overlays, capture, browsers).', effect: 'low', action: 'boost-preset' },
      { text: 'Raise the resolution or turn up graphics: it costs the idle GPU, not the busy thread, so it looks better at about the same FPS.', effect: 'low' },
      { text: 'A CPU with faster single-core speed would help; more cores would not.', effect: 'high' }
    ],
    wontHelp: ['Lowering resolution or texture quality will not raise FPS: the GPU is not the limit.', 'A faster graphics card will not help.', 'More cores will not help a single busy thread.']
  },
  'cpu-wide': {
    headline: 'The whole processor is the limit.',
    explain: 'CPU load was very high across the cores while the GPU was not saturated, so the game (and whatever runs next to it) uses all the processor has.',
    helps: [
      { text: 'Close or pause background programs and heavy browser tabs while you play.', effect: 'high', action: 'boost-preset' },
      { text: 'Lower the settings that add CPU work: view distance, object and crowd density, physics.', effect: 'high' },
      { text: 'Check Doctor for a power plan or a background process that is holding the CPU back.', effect: 'low', action: 'doctor' },
      { text: 'Stop recording or streaming with a software encoder, or move it to the GPU encoder.', effect: 'low' }
    ],
    wontHelp: ['Lowering resolution will not raise FPS: the GPU is not the limit.', 'A faster graphics card will not help.']
  },
  'memory-pressure': {
    headline: 'The PC is short of memory.',
    explain: 'Available memory was very low or committed memory was close to its limit, so Windows was swapping to the page file while you played, which shows up as stutter.',
    helps: [
      { text: 'Close browsers, launchers and other big programs before you start the game.', effect: 'high', action: 'boost-preset' },
      { text: 'Lower texture quality and memory-heavy settings in the game.', effect: 'low' },
      { text: 'Make sure the page file is on a fast drive and not disabled.', effect: 'low' },
      { text: 'Adding RAM is the lasting fix.', effect: 'high' }
    ],
    wontHelp: ['Lowering resolution or shadow quality will not fix stutter caused by running out of memory.', 'A faster CPU or GPU will not help.']
  },
  'frame-cap': {
    headline: 'Something is holding the frame rate at a fixed value.',
    explain: 'Frame times were flat at a standard refresh-rate value while neither the CPU nor the GPU was saturated: the game, V-Sync or a frame limiter is capping it. That is a limit by choice, not by hardware.',
    helps: [
      { text: 'Raise or remove the in-game frame limit, or the driver frame limit, if you want more FPS.', effect: 'high' },
      { text: 'Turn V-Sync off, or use a variable refresh rate (G-Sync / FreeSync), if you accept possible tearing.', effect: 'high' },
      { text: 'Leave it as is: the headroom is a good place for higher graphics settings at the same FPS.', effect: 'none' }
    ],
    wontHelp: ['Faster hardware will not raise FPS while the cap is in place.', 'Lowering graphics settings will not raise FPS either.']
  },
  thermal: {
    headline: 'The hardware slowed itself down because of heat or power.',
    explain: 'Clock speed fell while the temperature was high, so the part ran slower than it could to protect itself.',
    helps: [
      { text: 'Clean the dust filters and fans, and check that the case airflow and the fan curves are working.', effect: 'high' },
      { text: 'Cap the frame rate a little lower: less work means less heat, with steadier frame times.', effect: 'low' },
      { text: 'Check the power plan and, on a laptop, that it is plugged in and set to a performance mode.', effect: 'low', action: 'doctor' },
      { text: 'Lower the settings that make the part work hardest (resolution, shadows).', effect: 'low' }
    ],
    wontHelp: ['A boost preset will not cool the hardware.', 'Overclocking will make this worse.']
  },
  'disk-stalls': {
    headline: 'Frame spikes lined up with a busy disk.',
    explain: 'The game paused while the disk was busy, which is what streaming in assets from a slow or crowded drive looks like.',
    helps: [
      { text: 'Install the game on an SSD (an NVMe drive if you have one).', effect: 'high' },
      { text: 'Pause downloads, updates, backups and antivirus scans while you play.', effect: 'high', action: 'boost-preset' },
      { text: 'Check Doctor for a drive that is nearly full or very slow.', effect: 'low', action: 'doctor' }
    ],
    wontHelp: ['Lowering resolution or shadow quality will not fix streaming stalls.', 'A faster GPU or CPU will not remove them.']
  },
  network: {
    headline: 'The connection, not the PC, was the weak point.',
    explain: 'Ping or jitter was poor for a large part of the session. That makes an online game feel laggy; it does not by itself lower FPS, and this check makes no claim about FPS.',
    helps: [
      { text: 'Use a wired connection instead of Wi-Fi, or move closer to the router.', effect: 'high' },
      { text: 'Pause downloads and streaming on other devices while you play.', effect: 'low' },
      { text: 'Pick a closer game server or region if the game allows it.', effect: 'high' }
    ],
    wontHelp: ['A faster PC will not fix a poor connection.', 'Lowering graphics settings will not improve ping.']
  },
  unclear: {
    headline: 'No single limit stood out.',
    explain: 'The readings were mixed, or there was not enough steady play to be sure. Saying nothing is better than a wrong guess.',
    helps: [
      { text: 'Play a longer, steady stretch with the overlay on, then check again.', effect: 'low', action: 'overlay-on' }
    ],
    wontHelp: ['Changing hardware or settings on a guess may not help; check again with more data first.']
  }
}

/** The advice for a verdict kind (a copy, so callers cannot change the table). */
export function adviceFor(kind: BottleneckKind): Advice {
  const a = ADVICE[kind]
  return { headline: a.headline, explain: a.explain, helps: a.helps.map((s) => ({ ...s })), wontHelp: [...a.wontHelp] }
}

/** Seconds as "8 min" / "45 s". */
export function formatDuration(sec: number): string {
  if (sec < 90) return `${Math.max(0, Math.round(sec))} s`
  return `${Math.round(sec / 60)} min`
}

const pct = (v: number): string => `${Math.round(v)}%`

/** The numbers that led to the verdict, as sentences. Only what was actually read. */
export function evidenceLines(v: BottleneckVerdict): string[] {
  const e: BottleneckEvidence = v.evidence
  const out: string[] = []
  const play = formatDuration(v.activeSec)
  out.push(`Based on ${play} of steady play (menus and loading left out).`)
  if (e.fpsAvg !== null) out.push(`Average ${Math.round(e.fpsAvg)} FPS${e.frametimeCv !== null ? `, frame-time variation ${Math.round(e.frametimeCv * 100)}%` : ''}.`)
  if (e.gpuAvg !== null) out.push(`GPU ${pct(e.gpuAvg)} on average${e.gpuHighSec >= 10 ? `, at ${pct(93)} or more for ${formatDuration(e.gpuHighSec)}` : ''}.`)
  if (e.maxCoreP95 !== null) out.push(`Busiest CPU core up to ${pct(e.maxCoreP95)}${e.cpuAvg !== null ? `, whole CPU ${pct(e.cpuAvg)} on average` : ''}.`)
  else if (e.cpuAvg !== null) out.push(`CPU ${pct(e.cpuAvg)} on average (per-core load was not read${v.inferred ? '; one busy thread was inferred from the total' : ''}).`)
  if (e.ramFreeMinPct !== null) out.push(`Free memory fell to ${pct(e.ramFreeMinPct)}${e.commitMaxPct !== null ? `, committed memory reached ${pct(e.commitMaxPct)} of its limit` : ''}.`)
  if (e.diskAvg !== null) out.push(`Disk ${pct(e.diskAvg)} busy on average${e.spikeSec > 0 ? `; ${e.spikeDiskSec} of ${e.spikeSec} s with frame spikes had the disk busy` : ''}.`)
  if (e.gpuTempMax !== null || e.cpuTempMax !== null) {
    const parts: string[] = []
    if (e.gpuTempMax !== null) parts.push(`GPU up to ${Math.round(e.gpuTempMax)} °C`)
    if (e.cpuTempMax !== null) parts.push(`CPU up to ${Math.round(e.cpuTempMax)} °C`)
    out.push(`Temperatures: ${parts.join(', ')}${e.clockRatioMin !== null ? `; the GPU clock was lowest at ${pct(e.clockRatioMin * 100)} of its maximum` : ''}.`)
  }
  if (e.pingAvg !== null) out.push(`Ping ${Math.round(e.pingAvg)} ms on average${e.pingP95 !== null ? `, 95% under ${Math.round(e.pingP95)} ms` : ''}.`)
  if (v.kind === 'frame-cap' && e.capFps !== null) out.push(`Frame times were flat at about ${e.capFps} FPS.`)
  return out
}

/** One line for the Dashboard: "Last session: GPU-bound" (+ confidence). */
export function shortVerdict(v: BottleneckVerdict): string {
  return v.kind === 'unclear' ? 'Last session: no single limit stood out' : `Last session: ${KIND_LABEL[v.kind]} (${v.level} confidence)`
}

const MISSING_HELP: Record<MissingCode, string> = {
  frames: 'No frames were captured. Show the overlay during the game and set up the admin helper (Overlay page) so frame times are recorded.',
  'gpu-load': 'GPU load was not read. On NVIDIA it comes from nvidia-smi; on other cards from the Windows GPU Engine counters (a basic display driver has none). Show the overlay during the game so it is sampled.',
  'cpu-load': 'CPU load was not read. Show the overlay during the game so the Windows processor counters are sampled.',
  'cpu-core': 'Per-core CPU load was not read, so a single busy thread is only inferred from the total. It is read while the overlay is shown.',
  ram: 'Memory use was not recorded for this session.',
  disk: 'Disk activity was not read, so disk stalls cannot be told apart from other stutter. It is read while the overlay is shown.',
  clocks: 'GPU clock speed is only readable through nvidia-smi (NVIDIA cards), so throttling cannot be confirmed on this PC.',
  temps: 'Temperatures were not read. GPU temperature comes from nvidia-smi; CPU temperature needs LibreHardwareMonitor running as administrator.',
  ping: 'No ping reading was taken. Add a ping target on the Network page and keep the overlay on while you play online.',
  'too-short': 'The session had too little steady play (under a minute after menus and loading). Play a longer stretch and check again.',
  refresh: 'The display refresh rate was not known, so frame caps are matched against common rates only.'
}

export function missingHelp(code: MissingCode): string {
  return MISSING_HELP[code]
}

// bottleneck: end
