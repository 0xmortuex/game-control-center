import { describe, expect, it } from 'vitest'
import { assertSendableSettings, maskSecrets, parseEngineLine } from '../src/main/mic/protocol'

const ok = (line: string) => {
  const r = parseEngineLine(line)
  if (!r.ok) throw new Error(`expected a valid event, got: ${r.problem.message}`)
  return r.event
}
const bad = (line: string) => {
  const r = parseEngineLine(line)
  if (r.ok) throw new Error('expected a protocol problem')
  return r.problem
}

describe('engine line parsing', () => {
  it('reads hello with the real engine fields', () => {
    const e = ok('{"event":"hello","id":3,"version":"0.1.0","protocol":1,"settings_path":"C:\\\\x\\\\s.json","audio_backend":"fake"}')
    expect(e).toMatchObject({ event: 'hello', id: 3, version: '0.1.0', protocol: 1, settingsPath: 'C:\\x\\s.json', audioBackend: 'fake' })
  })

  it('normalises the meters field names of the engine (floor_db, noise, monitor, waveform)', () => {
    const e = ok('{"event":"meters","t":1.2,"mic_db":-19.2,"out_db":-11,"mic_peak_db":-18.4,"out_peak_db":-6.1,"squeeze_db":-3.2,"boost_db":14,"floor_db":-58,"noise":"on","clipped":2,"monitor":true,"talking":true,"waveform":[0,0.5,-1.5]}')
    expect(e).toMatchObject({ event: 'meters' })
    if (e.event !== 'meters') throw new Error('unreachable')
    expect(e.meters).toMatchObject({ mic_db: -19.2, room_floor_db: -58, noise_clean: 'on', monitor_open: true, clipped: 2, talking: true })
    expect(e.meters.wave).toEqual([0, 0.5, -1]) // clamped to -1..1
  })

  it('also accepts the other spelling (room_floor_db, noise_clean, monitor_open, wave)', () => {
    const e = ok('{"event":"meters","mic_db":-30,"room_floor_db":-61,"noise_clean":"learning","monitor_open":false,"wave":[0.1]}')
    if (e.event !== 'meters') throw new Error('unreachable')
    expect(e.meters).toMatchObject({ room_floor_db: -61, noise_clean: 'learning', wave: [0.1] })
  })

  it('meters without a waveform carry null', () => {
    const e = ok('{"event":"meters","mic_db":-30}')
    if (e.event !== 'meters') throw new Error('unreachable')
    expect(e.meters.wave).toBeNull()
  })

  it('reads settings with a clamped list, and refuses a settings object of the wrong shape', () => {
    const settings = {
      auto_level: true, target: -14, drive: 3, clarity: 10, denoise: 0.7, gain: 10, threshold: -24, ratio: 3, makeup: 6, gate: false,
      gate_threshold: -52, gate_range: 60, highpass: 80, release: 80, ceiling: -1, max_boost: 45, level_speed: 1200, call_safe: false,
      preset: 'Custom', input_name: 'a', output_name: 'b', monitor_name: 'c'
    }
    const e = ok(JSON.stringify({ event: 'settings', settings, clamped: [{ key: 'clarity', requested: 15, applied: 10 }] }))
    expect(e).toMatchObject({ event: 'settings', clamped: [{ key: 'clarity', requested: 15, applied: 10 }] })
    expect(bad(JSON.stringify({ event: 'settings', settings: { ...settings, target: 'loud' } })).message).toContain('settings are not valid')
  })

  it('reads state and error events', () => {
    expect(ok('{"event":"state","running":false,"error":"x","preset":"Loud","monitor":false}')).toMatchObject({ event: 'state', running: false, error: 'x', monitor: false })
    expect(ok('{"event":"error","message":"boom","fatal":true}')).toMatchObject({ event: 'error', message: 'boom', fatal: true })
  })

  it('turns garbage into a protocol problem, never an exception', () => {
    for (const line of ['', '   ', 'hello', '{"event":', '[1,2]', '42', 'null', '{"nope":1}', '{"event":5}', '{"event":"wobble"}', '{"event":"meters","mic_db":"loud"}', '{"event":"devices","inputs":[1],"outputs":[]}', '{"event":"error"}', `{"event":"${'x'.repeat(2_000_000)}"}`]) {
      expect(() => parseEngineLine(line)).not.toThrow()
      expect(parseEngineLine(line).ok).toBe(false)
    }
  })

  it('removes control characters from the logged sample', () => {
    expect([...bad('not json \u0007 at all').sample].every((c) => c.charCodeAt(0) >= 32)).toBe(true)
  })

  it('tolerates a byte order mark', () => {
    expect(ok('\uFEFF{"event":"saved","path":"p"}')).toMatchObject({ event: 'saved', path: 'p' })
  })
})

describe('what is sent', () => {
  it('rejects wrong types before they reach the engine', () => {
    expect(() => assertSendableSettings({ target: '-10' })).toThrow('target must be a finite number')
    expect(() => assertSendableSettings({ gate: 1 })).toThrow('gate must be true or false')
    expect(() => assertSendableSettings({ volume: 11 })).toThrow('unknown setting "volume"')
    expect(() => assertSendableSettings({ input_name: '' })).toThrow('non-empty')
    expect(() => assertSendableSettings({ target: Number.NaN })).toThrow('finite')
    expect(() => assertSendableSettings({ target: -10, gate: false, preset: 'Custom', input_name: 'x' })).not.toThrow()
  })
})

describe('stderr masking', () => {
  it('masks tokens, bearer strings, long hex and key=value secrets', () => {
    const line = 'auth token=abcdef0123456789abcdef0123456789abcdef Bearer sk-live-ABCDEFGHIJKLMNOPQRSTUV password: hunter2hunter2 id 0123456789abcdef0123456789abcdef0123'
    const masked = maskSecrets(line)
    expect(masked).not.toContain('abcdef0123456789abcdef0123456789abcdef')
    expect(masked).not.toContain('ABCDEFGHIJKLMNOPQRSTUV')
    expect(masked).not.toContain('hunter2')
    expect(masked).not.toContain('0123456789abcdef0123456789abcdef0123')
    expect(masked).toContain('auth')
  })

  it('leaves ordinary lines alone', () => {
    const line = '[micboost-engine] audio stream started: Mikrofon -> CABLE Input at 48000 Hz'
    expect(maskSecrets(line)).toBe(line)
  })
})
