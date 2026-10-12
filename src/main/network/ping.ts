/**
 * Ping via Windows' own ping.exe (one echo per call, 1 s timeout).
 * Hosts are validated before they reach the command line.
 */
import { hostSchema } from '../../shared/schemas'
import { ExecError, runFile } from '../exec'

export interface PingSample {
  at: number
  /** Round-trip time in ms, or null when the echo was lost. */
  ms: number | null
}

/**
 * Parse ping.exe output for one echo. Language independent: a reply line
 * always carries "TTL=" and a time written as "=12ms" or "<1ms".
 */
export function parsePingOutput(text: string): number | null {
  for (const line of text.split(/\r?\n/)) {
    if (!/TTL=/i.test(line)) continue
    const m = /[=<]\s*(\d+(?:[.,]\d+)?)\s*ms/i.exec(line)
    if (m) return Math.max(0, Number((m[1] as string).replace(',', '.')))
  }
  return null
}

export async function pingOnce(host: string, timeoutMs = 1000): Promise<number | null> {
  const safeHost = hostSchema.parse(host)
  try {
    const { stdout } = await runFile('ping.exe', ['-n', '1', '-w', String(timeoutMs), safeHost], timeoutMs + 4000)
    return parsePingOutput(stdout)
  } catch (err) {
    // ping.exe exits with 1 when the echo is lost: that is a lost sample, not an error.
    if (err instanceof ExecError && err.exitCode === 1) return parsePingOutput(err.stdout)
    throw err
  }
}

export interface PingStats {
  last: number | null
  avg: number | null
  min: number | null
  max: number | null
  /** Mean absolute difference between consecutive successful samples. */
  jitter: number | null
  /** 0..100 */
  lossPercent: number
  count: number
}

export function computeStats(samples: readonly PingSample[]): PingStats {
  const ok = samples.map((s) => s.ms).filter((v): v is number => v !== null)
  const last = samples.length > 0 ? (samples[samples.length - 1] as PingSample).ms : null
  if (samples.length === 0) return { last: null, avg: null, min: null, max: null, jitter: null, lossPercent: 0, count: 0 }
  const lossPercent = ((samples.length - ok.length) / samples.length) * 100
  if (ok.length === 0) return { last, avg: null, min: null, max: null, jitter: null, lossPercent, count: samples.length }
  const avg = ok.reduce((a, b) => a + b, 0) / ok.length
  let jitter: number | null = null
  if (ok.length >= 2) {
    let sum = 0
    for (let i = 1; i < ok.length; i++) sum += Math.abs((ok[i] as number) - (ok[i - 1] as number))
    jitter = sum / (ok.length - 1)
  }
  return { last, avg, min: Math.min(...ok), max: Math.max(...ok), jitter, lossPercent, count: samples.length }
}

/** Keep the newest `max` samples. */
export function pushSample(buffer: PingSample[], sample: PingSample, max: number): PingSample[] {
  const next = [...buffer, sample]
  return next.length > max ? next.slice(next.length - max) : next
}
