/**
 * The engine's line protocol: one JSON object per line, UTF-8, both ways.
 * Parsing is defensive. A line that is not JSON, or an event with the wrong
 * shape, becomes a ProtocolProblem (logged by the manager), never an exception
 * that could take the app down.
 *
 * Field names: the brief for this page and the engine that exists today differ
 * a little (room_floor_db / floor_db, noise_clean / noise, monitor_open /
 * monitor, wave / waveform). Both spellings are accepted and normalised here.
 */
import { MIC_BOOL_KEYS, MIC_NAME_KEYS, MIC_NUMERIC_KEYS, micSettingsSchema, type MicMeters, type MicNoiseState, type MicSettings } from '../../shared/mic'

export type EngineCommand =
  | { cmd: 'hello' }
  | { cmd: 'devices'; refresh?: boolean }
  | { cmd: 'get' }
  | { cmd: 'set'; settings: Partial<MicSettings> }
  | { cmd: 'preset'; name: string }
  | { cmd: 'start' }
  | { cmd: 'stop' }
  | { cmd: 'monitor'; on: boolean }
  | { cmd: 'save' }
  | { cmd: 'quit' }

export interface EngineClamp {
  key: string
  requested: number
  applied: number
}

export type EngineEvent =
  | { event: 'hello'; id?: string | number; version: string; protocol: number; settingsPath: string | null; audioBackend: string | null }
  | { event: 'devices'; id?: string | number; inputs: string[]; outputs: string[]; defaults: { input?: string; output?: string; monitor?: string } | null }
  | { event: 'settings'; id?: string | number; settings: MicSettings; clamped: EngineClamp[] }
  | { event: 'state'; id?: string | number; running: boolean; error: string | null; preset: string; monitor: boolean | null }
  | { event: 'meters'; meters: MicMeters }
  | { event: 'saved'; id?: string | number; path: string | null }
  | { event: 'error'; id?: string | number; message: string; fatal: boolean }

export interface ProtocolProblem {
  kind: 'protocol'
  message: string
  /** First 120 characters of the offending line, control characters removed. */
  sample: string
}

export type ParsedLine = { ok: true; event: EngineEvent } | { ok: false; problem: ProtocolProblem }

const MAX_LINE_CHARS = 1_000_000

function sampleOf(line: string): string {
  // eslint-disable-next-line no-control-regex -- stripping control characters from a log sample on purpose
  return line.replace(/[\u0000-\u001f]/g, ' ').slice(0, 120)
}

function problem(message: string, line: string): ParsedLine {
  return { ok: false, problem: { kind: 'protocol', message, sample: sampleOf(line) } }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function noiseState(v: unknown): MicNoiseState {
  return v === 'learning' || v === 'on' || v === 'off' ? v : 'off'
}

function waveOf(v: unknown): number[] | null {
  if (!Array.isArray(v)) return null
  const out: number[] = []
  for (const x of v) {
    if (typeof x !== 'number' || !Number.isFinite(x)) return null
    out.push(Math.max(-1, Math.min(1, x)))
  }
  return out.length > 0 && out.length <= 4096 ? out : null
}

function idOf(o: Record<string, unknown>): { id?: string | number } {
  const id = o['id']
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id)) ? { id } : {}
}

export function parseEngineLine(rawLine: string): ParsedLine {
  const line = (rawLine.charCodeAt(0) === 0xfeff ? rawLine.slice(1) : rawLine).trim()
  if (line === '') return problem('empty line', rawLine)
  if (line.length > MAX_LINE_CHARS) return problem(`line is ${line.length} characters, over the ${MAX_LINE_CHARS} limit`, line)
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch (err) {
    return problem(`not JSON (${(err as Error).message})`, line)
  }
  if (!isRecord(value)) return problem('a line must be a JSON object', line)
  const name = value['event']
  if (typeof name !== 'string') return problem('the object has no "event" string', line)
  const id = idOf(value)

  switch (name) {
    case 'hello': {
      if (typeof value['version'] !== 'string') return problem('hello without a version string', line)
      const protocol = value['protocol']
      if (typeof protocol !== 'number' || !Number.isInteger(protocol)) return problem('hello without an integer protocol', line)
      return {
        ok: true,
        event: {
          event: 'hello',
          ...id,
          version: value['version'],
          protocol,
          settingsPath: typeof value['settings_path'] === 'string' ? value['settings_path'] : null,
          audioBackend: typeof value['audio_backend'] === 'string' ? value['audio_backend'] : null
        }
      }
    }
    case 'devices': {
      const inputs = value['inputs']
      const outputs = value['outputs']
      if (!isStringArray(inputs) || !isStringArray(outputs)) return problem('devices needs "inputs" and "outputs" arrays of strings', line)
      const d = value['defaults']
      let defaults: { input?: string; output?: string; monitor?: string } | null = null
      if (isRecord(d)) {
        defaults = {}
        if (typeof d['input'] === 'string') defaults.input = d['input']
        if (typeof d['output'] === 'string') defaults.output = d['output']
        if (typeof d['monitor'] === 'string') defaults.monitor = d['monitor']
      }
      return { ok: true, event: { event: 'devices', ...id, inputs, outputs, defaults } }
    }
    case 'settings': {
      const raw = value['settings']
      if (!isRecord(raw)) return problem('settings without a "settings" object', line)
      const parsed = micSettingsSchema.safeParse(raw)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        return problem(`settings are not valid: ${issue ? `${issue.path.join('.')} ${issue.message}` : 'rejected'}`, line)
      }
      const clamped: EngineClamp[] = []
      if (Array.isArray(value['clamped'])) {
        for (const c of value['clamped']) {
          if (isRecord(c) && typeof c['key'] === 'string' && typeof c['requested'] === 'number' && typeof c['applied'] === 'number') {
            clamped.push({ key: c['key'], requested: c['requested'], applied: c['applied'] })
          }
        }
      }
      return { ok: true, event: { event: 'settings', ...id, settings: parsed.data, clamped } }
    }
    case 'state': {
      if (typeof value['running'] !== 'boolean') return problem('state without a boolean "running"', line)
      const error = value['error']
      if (error !== null && error !== undefined && typeof error !== 'string') return problem('state "error" must be null or a string', line)
      return {
        ok: true,
        event: {
          event: 'state',
          ...id,
          running: value['running'],
          error: typeof error === 'string' ? error : null,
          preset: typeof value['preset'] === 'string' ? value['preset'] : 'Custom',
          monitor: typeof value['monitor'] === 'boolean' ? value['monitor'] : null
        }
      }
    }
    case 'meters': {
      const mic = value['mic_db']
      if (typeof mic !== 'number' || !Number.isFinite(mic)) return problem('meters without a numeric mic_db', line)
      const floor = value['room_floor_db'] ?? value['floor_db']
      const monitor = value['monitor_open'] ?? value['monitor']
      const meters: MicMeters = {
        mic_db: mic,
        mic_peak_db: num(value['mic_peak_db'], mic),
        out_db: num(value['out_db'], -120),
        out_peak_db: num(value['out_peak_db'], num(value['out_db'], -120)),
        squeeze_db: num(value['squeeze_db'], 0),
        boost_db: num(value['boost_db'], 0),
        room_floor_db: num(floor, -120),
        noise_clean: noiseState(value['noise_clean'] ?? value['noise']),
        clipped: Math.max(0, Math.trunc(num(value['clipped'], 0))),
        monitor_open: monitor === true,
        talking: value['talking'] === true,
        wave: waveOf(value['wave'] ?? value['waveform'])
      }
      return { ok: true, event: { event: 'meters', meters } }
    }
    case 'saved':
      return { ok: true, event: { event: 'saved', ...id, path: typeof value['path'] === 'string' ? value['path'] : null } }
    case 'error': {
      if (typeof value['message'] !== 'string') return problem('error without a message string', line)
      return { ok: true, event: { event: 'error', ...id, message: value['message'], fatal: value['fatal'] === true } }
    }
    default:
      return problem(`unknown event "${name.slice(0, 40)}"`, line)
  }
}

/**
 * Check a partial settings object against what the engine accepts, before it is
 * sent. Wrong types raise here (the engine would answer with an error anyway).
 */
export function assertSendableSettings(patch: Record<string, unknown>): void {
  const num = new Set<string>(MIC_NUMERIC_KEYS)
  const bool = new Set<string>(MIC_BOOL_KEYS)
  const names = new Set<string>(MIC_NAME_KEYS)
  for (const [k, v] of Object.entries(patch)) {
    if (num.has(k)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${k} must be a finite number`)
    } else if (bool.has(k)) {
      if (typeof v !== 'boolean') throw new Error(`${k} must be true or false`)
    } else if (names.has(k)) {
      if (typeof v !== 'string' || v === '') throw new Error(`${k} must be a non-empty string`)
    } else if (k === 'preset') {
      if (typeof v !== 'string') throw new Error('preset must be a string')
    } else {
      throw new Error(`unknown setting "${k}"`)
    }
  }
}

/** Mask token-like strings before a line from the engine's stderr reaches the log. */
export function maskSecrets(text: string): string {
  return text
    .replace(/\b(bearer|token|secret|password|passwd|api[_-]?key|authorization)\b(\s*[:=]\s*|\s+)("?)[^\s"',;]{4,}\3/gi, (_m, key: string, sep: string) => `${key}${sep}<masked>`)
    .replace(/\b[0-9a-fA-F]{32,}\b/g, '<hex>')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '<token>' : m))
    .replace(/\b(?:sk|pk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{16,}\b/g, '<token>')
}
