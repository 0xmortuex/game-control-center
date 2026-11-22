/* global process, setInterval, clearInterval, setTimeout */
// A fake micboost engine for tests: the same line protocol as micboost-engine.exe
// (newline-delimited JSON on stdin/stdout) with no audio at all. Behaviour is
// chosen by flags so one script covers the happy path and every failure:
//
//   --settings PATH        file read at start, written on stop / save / quit (like the real one)
//   --no-ids               never echo the request id (the older, type-matched style)
//   --no-cable             the device list has no "CABLE Input"
//   --input-after MS       the headset microphone is plugged in MS ms after the start; like the real engine,
//                          it is only seen from the next "devices" with refresh:true on
//   --no-hello             never answer hello (a silent engine)
//   --hello-delay MS       answer hello only after MS ms (a one-file exe that unpacks itself on start)
//   --protocol N          say protocol N in hello
//   --garbage              send non-JSON and wrong-shape lines right after hello
//   --crash-on start|set   exit(7) when that command arrives
//   --crash-first N --counter FILE   crash on start until the counter file says N crashes happened
//   --fatal-on-start       send a fatal error event and exit(2) when started
//   --hang-after-start     after "start", stop sending anything (and ignore stdin)
//   --stream-dies          150 ms after start: error + state running:false, engine stays up (the real behaviour)
//   --flood               send meters every 2 ms while running (rate-limit test)
//   --secret-stderr        write a token-looking string to stderr at start
//   --ignore-quit          never exit on "quit" or stdin EOF (forces a terminate)
//   --alt-names            use the brief's meter field names (room_floor_db, noise_clean, wave, monitor_open)
import fs from 'node:fs'

const argv = process.argv.slice(2)
const flag = (n) => argv.includes(`--${n}`)
const value = (n) => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 ? argv[i + 1] : undefined
}

const RANGES = {
  target: [-30, -4], clarity: [0, 10], denoise: [0, 1], drive: [0, 15], gain: [0, 60], threshold: [-48, -6],
  ratio: [1, 12], makeup: [0, 20], gate_threshold: [-80, -30], gate_range: [0, 60], highpass: [20, 300],
  release: [10, 1000], ceiling: [-20, 0], max_boost: [0, 60], level_speed: [100, 5000]
}
const BOOLS = ['auto_level', 'gate', 'call_safe']
const NAMES = ['input_name', 'output_name', 'monitor_name']
const PRESETS = {
  Natural: { auto_level: true, target: -16, drive: 1, clarity: 3, denoise: 0.4, ratio: 2.5, threshold: -24, makeup: 4, gate: true, gate_threshold: -55 },
  Clear: { auto_level: true, target: -14, drive: 3, clarity: 7, denoise: 0.7, ratio: 3, threshold: -24, makeup: 6, gate: true, gate_threshold: -52 },
  Loud: { auto_level: true, target: -9, drive: 7, clarity: 5, denoise: 0.6, ratio: 4, threshold: -26, makeup: 6, gate: true, gate_threshold: -52 },
  Broadcast: { auto_level: true, target: -12, drive: 4, clarity: 6, denoise: 0.6, ratio: 3.5, threshold: -22, makeup: 6, gate: true, gate_threshold: -55 },
  Max: { auto_level: true, target: -6, drive: 15, clarity: 5, denoise: 0.6, ratio: 8, threshold: -32, makeup: 10, gate: true, gate_threshold: -52 }
}

const INPUTS = ['[Windows WASAPI] Mikrofon (SteelSeries Arctis Nova 5)', '[Windows WASAPI] Microphone (Fake USB Mic)']
const OUTPUTS = flag('no-cable')
  ? ['[Windows WASAPI] Kopfhoerer (SteelSeries Arctis Nova 5)', '[Windows WASAPI] Speakers (Fake)']
  : ['[Windows WASAPI] CABLE Input (VB-Audio Virtual Cable)', '[Windows WASAPI] Kopfhoerer (SteelSeries Arctis Nova 5)', '[Windows WASAPI] Speakers (Fake)']

// The inputs the engine knows about right now (all of them, unless --input-after holds the headset back).
const inputAfter = value('input-after')
const startedAt = Date.now()
let seenInputs = inputAfter === undefined ? INPUTS : INPUTS.slice(1)

const settingsPath = value('settings')
const s = {
  auto_level: true, target: -14, drive: 3, clarity: 7, denoise: 0.7, gain: 10, threshold: -24, ratio: 3, makeup: 6,
  gate: true, gate_threshold: -52, gate_range: 60, highpass: 80, release: 80, ceiling: -1, max_boost: 45,
  level_speed: 1200, call_safe: false, preset: 'Clear', input_name: null, output_name: null, monitor_name: null
}
if (settingsPath && fs.existsSync(settingsPath)) {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    for (const k of Object.keys(s)) if (k in saved) s[k] = saved[k]
    for (const k of Object.keys(RANGES)) s[k] = Math.min(RANGES[k][1], Math.max(RANGES[k][0], s[k]))
  } catch (e) {
    process.stdout.write(`${JSON.stringify({ event: 'error', message: `cannot read settings file: ${e.message}`, fatal: true })}\n`)
    process.exit(2)
  }
}
s.input_name ??= INPUTS[0]
s.output_name ??= OUTPUTS[0]
s.monitor_name ??= OUTPUTS.find((o) => o.includes('Kopfh')) ?? OUTPUTS[0]

let running = false
let monitoring = false
let silent = false
let tick = 0
let timer = null

function emit(obj, id) {
  if (silent) return
  const o = { ...obj }
  if (id !== undefined && id !== null && !flag('no-ids')) o.id = id
  process.stdout.write(`${JSON.stringify(o)}\n`)
}
function err(message, id, fatal = false) {
  emit({ event: 'error', message, fatal }, id)
}
function state(id) {
  emit({ event: 'state', running, error: null, preset: s.preset, monitor: monitoring }, id)
}
function save() {
  if (!settingsPath) return
  fs.writeFileSync(settingsPath, JSON.stringify(s, null, 2))
}
function wave() {
  return Array.from({ length: 128 }, (_, i) => Math.round(Math.sin((i + tick) / 6) * 0.4 * 1000) / 1000)
}
function startMeters() {
  const period = flag('flood') ? 2 : 50
  timer = setInterval(() => {
    tick += 1
    const level = -30 + 10 * Math.sin(tick / 8)
    const base = {
      t: tick * 0.05, mic_db: level, out_db: level + 8, mic_peak_db: level + 4, out_peak_db: level + 12,
      squeeze_db: -3.5, boost_db: 12.5, clipped: tick > 40 ? 2 : 0, talking: true
    }
    const withWave = tick % 2 === 0
    const msg = flag('alt-names')
      ? { ...base, room_floor_db: -62, noise_clean: tick < 10 ? 'learning' : 'on', monitor_open: monitoring, ...(withWave ? { wave: wave() } : {}) }
      : { ...base, floor_db: -62, noise: tick < 10 ? 'learning' : 'on', monitor: monitoring, ...(withWave ? { waveform: wave() } : {}) }
    emit({ event: 'meters', ...msg })
  }, period)
}
function stopMeters() {
  if (timer) clearInterval(timer)
  timer = null
}

function handle(msg) {
  const id = msg.id
  switch (msg.cmd) {
    case 'hello':
      if (flag('no-hello')) return
      if (value('hello-delay') !== undefined && !msg.delayed) {
        setTimeout(() => handle({ ...msg, cmd: 'hello', delayed: true }), Number(value('hello-delay')))
        return
      }
      emit({ event: 'hello', version: '0.1.0-fake', protocol: Number(value('protocol') ?? 1), settings_path: settingsPath ?? null, audio_backend: 'fake' }, id)
      if (flag('garbage')) {
        process.stdout.write('this is not json\n')
        process.stdout.write('{"event": \n')
        process.stdout.write('[1,2,3]\n')
        process.stdout.write(`${JSON.stringify({ event: 'wobble' })}\n`)
        process.stdout.write(`${JSON.stringify({ event: 'meters', mic_db: 'loud' })}\n`)
        process.stdout.write(`${JSON.stringify({ event: 'settings', settings: { target: 'x' } })}\n`)
      }
      if (flag('secret-stderr')) process.stderr.write('connecting with token=abcdef0123456789abcdef0123456789abcdef and Bearer sk-live-ABCDEFGHIJKLMNOPQRSTUV\n')
      return
    case 'devices':
      if (msg.refresh === true && inputAfter !== undefined && Date.now() - startedAt >= Number(inputAfter)) seenInputs = INPUTS
      emit({ event: 'devices', inputs: seenInputs, outputs: OUTPUTS, defaults: { input: INPUTS[0], output: OUTPUTS[0], monitor: s.monitor_name } }, id)
      return
    case 'get':
      emit({ event: 'settings', settings: s }, id)
      return
    case 'set': {
      if (value('crash-on') === 'set') process.exit(7)
      const v = msg.settings
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return err('"settings" must be an object', id)
      const known = new Set([...Object.keys(RANGES), ...BOOLS, ...NAMES, 'preset'])
      const unknown = Object.keys(v).filter((k) => !known.has(k))
      if (unknown.length) return err(`unknown setting(s): ${unknown.sort().join(', ')}`, id)
      const clamped = []
      const staged = {}
      let slider = false
      for (const [k, val] of Object.entries(v)) {
        if (k in RANGES) {
          if (typeof val !== 'number' || !Number.isFinite(val)) return err(`${k} must be a number, got ${typeof val}`, id)
          const [lo, hi] = RANGES[k]
          const c = Math.min(hi, Math.max(lo, val))
          if (c !== val) clamped.push({ key: k, requested: val, applied: c })
          staged[k] = c
          slider = true
        } else if (BOOLS.includes(k)) {
          if (typeof val !== 'boolean') return err(`${k} must be true or false`, id)
          staged[k] = val
        } else if (NAMES.includes(k)) {
          if (typeof val !== 'string' || !val) return err(`${k} must be a non-empty string`, id)
          staged[k] = val
        }
      }
      const before = s.preset
      if (v.preset !== undefined) {
        if (v.preset !== 'Custom' && !(v.preset in PRESETS)) return err(`preset must be one of: ${Object.keys(PRESETS).join(', ')}, Custom`, id)
        if (v.preset in PRESETS) for (const [k, val] of Object.entries(PRESETS[v.preset])) if (!(k in staged)) s[k] = val
        s.preset = v.preset
      }
      Object.assign(s, staged)
      if (slider) s.preset = 'Custom'
      emit(clamped.length ? { event: 'settings', settings: s, clamped } : { event: 'settings', settings: s }, id)
      if (s.preset !== before) state()
      return
    }
    case 'preset':
      if (!(msg.name in PRESETS)) return err(`name must be one of: ${Object.keys(PRESETS).join(', ')}`, id)
      Object.assign(s, PRESETS[msg.name])
      s.preset = msg.name
      emit({ event: 'settings', settings: s }, id)
      state(id)
      return
    case 'start': {
      if (value('crash-on') === 'start') process.exit(7)
      const n = Number(value('crash-first') ?? 0)
      const counter = value('counter')
      if (n > 0 && counter) {
        const done = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0
        if (done < n) {
          fs.writeFileSync(counter, String(done + 1))
          process.exit(9)
        }
      }
      if (flag('fatal-on-start')) {
        err('audio backend failed to initialise', id, true)
        process.exit(2)
      }
      if (running) return err('already running', id)
      if (!seenInputs.includes(s.input_name) || !OUTPUTS.includes(s.output_name)) {
        // As the real engine: a `state` that says why, then the `error`. Nothing is substituted.
        const which = !seenInputs.includes(s.input_name) ? `input_name '${s.input_name}' not found among input devices` : `output_name '${s.output_name}' not found among output devices`
        emit({ event: 'state', running: false, error: which, preset: s.preset, monitor: false }, id)
        return err(which, id)
      }
      running = true
      state(id)
      startMeters()
      if (flag('stream-dies')) {
        setTimeout(() => {
          running = false
          monitoring = false
          stopMeters()
          err('audio stream stopped unexpectedly (device lost or driver error)')
          emit({ event: 'state', running: false, error: 'audio stream stopped unexpectedly (device lost or driver error)', preset: s.preset, monitor: false })
        }, 150)
      }
      if (flag('hang-after-start')) setTimeout(() => { silent = true; stopMeters() }, 60)
      return
    }
    case 'stop':
      running = false
      monitoring = false
      stopMeters()
      save()
      state(id)
      return
    case 'monitor':
      if (typeof msg.on !== 'boolean') return err('"on" must be true or false', id)
      if (msg.on && !running) return err('start first: the monitor plays the running stream', id)
      monitoring = msg.on
      state(id)
      return
    case 'save':
      save()
      emit({ event: 'saved', path: settingsPath ?? null }, id)
      return
    case 'quit':
      if (flag('ignore-quit')) return
      finish()
      return
    default:
      err(`unknown command ${JSON.stringify(msg.cmd)}`, id)
  }
}

function finish() {
  stopMeters()
  running = false
  monitoring = false
  try {
    save()
  } catch {
    // the test checks the file; a failure shows up there
  }
  state()
  process.exit(0)
}

let buf = ''
process.stdin.on('data', (chunk) => {
  if (silent) return
  buf += chunk.toString('utf8')
  let nl = buf.indexOf('\n')
  while (nl >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (line) {
      let msg
      try {
        msg = JSON.parse(line)
      } catch (e) {
        err(`invalid JSON: ${e.message}`)
        nl = buf.indexOf('\n')
        continue
      }
      handle(msg)
    }
    nl = buf.indexOf('\n')
  }
})
process.stdin.on('end', () => {
  if (flag('ignore-quit')) return
  finish()
})
if (flag('ignore-quit')) setInterval(() => undefined, 1000) // stays alive even after stdin closes
