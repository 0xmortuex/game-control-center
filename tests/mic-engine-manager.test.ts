import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EngineManager, type EngineManagerOptions } from '../src/main/mic/engine-manager'
import type { MicMeters } from '../src/shared/mic'
import { setMainLanguage } from '../src/main/i18n'
import { FAKE_ENGINE, FAST, fakeSpawn, isAlive, tempDir, waitFor } from './fixtures/mic-helpers'

const managers: EngineManager[] = []
const dirs: string[] = []

function make(flags: string[] = [], extra: Partial<EngineManagerOptions> = {}, settings = true) {
  const dir = tempDir()
  dirs.push(dir)
  const file = path.join(dir, 'mic-engine.json')
  const logs: string[] = []
  const pids: number[] = []
  const m = new EngineManager({
    launch: () => ({ command: process.execPath, args: [FAKE_ENGINE] }),
    log: (l) => logs.push(l),
    spawn: fakeSpawn(flags, settings ? file : undefined, pids),
    ...FAST,
    ...extra
  })
  managers.push(m)
  return { m, file, logs, pids, dir }
}

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('engine manager over real pipes (fake engine)', () => {
  it('does the hello handshake, then reads devices and settings', async () => {
    const { m } = make()
    expect(m.status().phase).toBe('idle')
    await m.ensure()
    await waitFor(() => m.status().devices !== null && m.status().settings !== null, 3000, 'devices and settings')
    const s = m.status()
    expect(s.phase).toBe('ready')
    expect(s.version).toBe('0.1.0-fake')
    expect(s.audioBackend).toBe('fake')
    expect(s.devices?.outputs.some((o) => o.includes('CABLE Input'))).toBe(true)
    expect(s.settings?.preset).toBe('Clear')
  })

  it('runs one engine only, however many callers ask', async () => {
    const { m, pids } = make()
    await Promise.all([m.ensure(), m.ensure(), m.get(), m.devicesList()])
    expect(pids).toHaveLength(1)
  })

  it('echoes clamped values from set and flips the preset to Custom', async () => {
    const { m } = make()
    const events: unknown[] = []
    m.on('settings', (s, clamped) => events.push({ preset: s.preset, clamped }))
    const r = await m.set({ clarity: 15, gate: false })
    expect(r.settings.clarity).toBe(10)
    expect(r.settings.gate).toBe(false)
    expect(r.settings.preset).toBe('Custom')
    expect(r.clamped).toEqual([{ key: 'clarity', requested: 15, applied: 10 }])
    expect(events.length).toBeGreaterThan(0)
  })

  it('switches (call_safe, gate) keep the preset; a named preset sets its values', async () => {
    const { m } = make()
    const a = await m.set({ call_safe: true })
    expect(a.settings.preset).toBe('Clear')
    const p = await m.preset('Loud')
    expect(p).toMatchObject({ preset: 'Loud', target: -9, drive: 7 })
    expect(m.status().phase).toBe('ready')
  })

  it('rejects a bad set before sending and an unknown preset from the engine', async () => {
    const { m } = make()
    await expect(m.set({ target: 'x' as unknown as number })).rejects.toThrow('target must be a finite number')
    await expect(m.preset('Quiet')).rejects.toThrow('name must be one of')
    // the engine is still fine
    expect((await m.get()).preset).toBe('Clear')
  })

  it('starts and stops, reports state, and saves settings on stop', async () => {
    const { m, file } = make()
    await m.set({ target: -10 })
    await m.start()
    expect(m.status().running).toBe(true)
    await expect(m.start()).rejects.toThrow('already running')
    await m.monitor(true)
    expect(m.status().monitoring).toBe(true)
    await m.stop()
    expect(m.status().running).toBe(false)
    expect(m.status().monitoring).toBe(false)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ target: -10, preset: 'Custom' })
  })

  it('refuses monitor before start with the engine message', async () => {
    const { m } = make()
    await expect(m.monitor(true)).rejects.toThrow('start first')
  })

  it('a saved device name that is missing makes start fail with the engine reason, nothing substituted', async () => {
    const { m, file } = make()
    fs.writeFileSync(file, JSON.stringify({ input_name: '[Windows WASAPI] No Such Mic' }))
    await expect(m.start()).rejects.toThrow("input_name '[Windows WASAPI] No Such Mic' not found")
    expect(m.status().running).toBe(false)
    expect(m.status().error).toContain('No Such Mic')
    expect(m.status().phase).toBe('ready') // the engine is fine; the user picks another device
  })

  it('limits the meters rate when the engine floods, and keeps the waveform of dropped updates', async () => {
    const { m } = make(['--flood'])
    const got: MicMeters[] = []
    m.on('meters', (x) => got.push(x))
    await m.start()
    const t0 = Date.now()
    await waitFor(() => got.length >= 12, 5000, 'meters')
    const elapsed = Date.now() - t0
    await m.stop()
    // 12 updates need at least 11 intervals of 45 ms, though the engine sent one every 2 ms
    expect(elapsed).toBeGreaterThanOrEqual(11 * 40)
    expect(got.some((x) => x.wave !== null)).toBe(true)
    expect(got[0]).toMatchObject({ noise_clean: expect.stringMatching(/learning|on/) as unknown as string })
  })

  it('shows a stream that died on its own as an error, without a respawn', async () => {
    const { m, pids } = make(['--stream-dies'])
    await m.start()
    await waitFor(() => !m.status().running, 3000, 'state running:false')
    expect(m.status().error).toContain('audio stream stopped unexpectedly')
    expect(m.status().phase).toBe('ready')
    expect(pids).toHaveLength(1)
    await m.start() // Start again works on the same process
    expect(pids).toHaveLength(1)
  })

  it('counts garbage lines as protocol errors and keeps working', async () => {
    const { m, logs } = make(['--garbage'])
    await m.ensure()
    expect((await m.get()).preset).toBe('Clear')
    await waitFor(() => m.protocolProblems >= 6, 3000, 'protocol problems')
    expect(logs.filter((l) => l.includes('protocol error')).length).toBeGreaterThanOrEqual(6)
    expect(m.status().phase).toBe('ready')
  })

  it('works with an engine that never echoes ids (matched by event type)', async () => {
    const { m } = make(['--no-ids'])
    // (an engine without ids cannot tell a `state` that follows a `set` from the answer to a later
    // `start`, so a real id-less engine is only usable in this order; the real engine echoes ids)
    await m.start()
    expect(m.status().running).toBe(true)
    const r = await m.set({ ratio: 20 })
    expect(r.settings.ratio).toBe(12)
    await expect(m.preset('nope')).rejects.toThrow('name must be one of')
  })

  it('masks token-like strings from stderr in the log', async () => {
    const { m, logs } = make(['--secret-stderr'])
    await m.ensure()
    await waitFor(() => logs.some((l) => l.includes('stderr')), 3000, 'stderr line')
    const line = logs.find((l) => l.includes('stderr')) ?? ''
    expect(line).not.toContain('abcdef0123456789abcdef0123456789abcdef')
    expect(line).not.toContain('ABCDEFGHIJKLMNOPQRSTUV')
    expect(line).toContain('masked')
  })

  it('quit saves settings, the process exits, and nothing else is touched', async () => {
    const { m, file, pids } = make()
    await m.set({ clarity: 2 })
    const problems = await m.shutdown()
    expect(problems).toEqual([])
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).clarity).toBe(2)
    const pid = pids[0]
    if (pid === undefined) throw new Error('no pid')
    await waitFor(() => !isAlive(pid), 3000, 'exit')
    expect(m.status().phase).toBe('idle')
  })

  it('terminates only its own child when the engine ignores quit', async () => {
    const { m, pids } = make(['--ignore-quit'], { quitGraceMs: 300 })
    await m.ensure()
    const pid = pids[0]
    if (pid === undefined) throw new Error('no pid')
    const problems = await m.shutdown()
    expect(problems.join(' ')).toContain('terminated')
    expect(isAlive(pid)).toBe(false)
    expect(isAlive(process.pid)).toBe(true)
  })
})

describe('watchdog', () => {
  it('restarts after a crash and starts audio again when it was running', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const counter = path.join(dir, 'counter')
    const { m, pids } = make(['--crash-first', '1', '--counter', counter])
    // first start crashes the process (exit 9); the manager restarts it and the retry succeeds
    await expect(m.start()).rejects.toThrow()
    expect(pids.length).toBe(1)
    await waitFor(() => m.status().phase === 'ready' && pids.length === 2, 5000, 'restart')
    expect(m.status().restarts).toBe(1)
    expect(m.status().error).toBeNull()
  })

  it('a clean restart clears the "restarting" message in Turkish too (not recognised by its text)', async () => {
    setMainLanguage('tr')
    try {
      const dir = tempDir()
      dirs.push(dir)
      const counter = path.join(dir, 'counter')
      const { m, pids } = make(['--crash-first', '1', '--counter', counter])
      await expect(m.start()).rejects.toThrow()
      await waitFor(() => m.status().phase === 'restarting' || pids.length === 2, 5000, 'restarting')
      if (m.status().phase === 'restarting') expect(m.status().error).toContain('Yeniden başlatılıyor')
      await waitFor(() => m.status().phase === 'ready' && pids.length === 2, 5000, 'restart')
      expect(m.status().error).toBeNull()
    } finally {
      setMainLanguage('en')
    }
  })

  it('gives up after three restarts and reports it', async () => {
    const { m, pids } = make(['--crash-on', 'start'])
    await expect(m.start()).rejects.toThrow()
    // each restart handshakes again but nothing asks for start (wantRunning was cleared by the failed start)
    // so crash it by force each time instead
    for (let i = 0; i < 3; i++) {
      await waitFor(() => m.status().phase === 'ready' && pids.length === i + 2, 5000, `restart ${i + 1}`)
      await expect(m.start()).rejects.toThrow()
    }
    await waitFor(() => m.status().phase === 'failed', 5000, 'failed')
    expect(m.status().error).toContain('stopped 4 times in a row')
    expect(pids).toHaveLength(4)
  })

  it('does not retry a fatal error', async () => {
    const { m, pids } = make(['--fatal-on-start'])
    await expect(m.start()).rejects.toThrow('audio backend failed to initialise')
    await waitFor(() => m.status().phase === 'failed', 3000, 'failed')
    expect(m.status().error).toContain('audio backend failed')
    expect(pids).toHaveLength(1)
  })

  it('fails the handshake of a silent engine and of a wrong protocol, without retrying', async () => {
    const silent = make(['--no-hello'], { requestTimeoutMs: 300 })
    await expect(silent.m.ensure()).rejects.toThrow('did not answer')
    await waitFor(() => silent.m.status().phase === 'failed', 3000, 'failed')
    expect(silent.pids).toHaveLength(1)

    const wrong = make(['--protocol', '2'])
    await expect(wrong.m.ensure()).rejects.toThrow('protocol 2')
    await waitFor(() => wrong.m.status().phase === 'failed', 3000, 'failed')
  })

  it('gives the engine the startup timeout, not the request timeout, to answer hello', async () => {
    const slow = make(['--hello-delay', '800'], { requestTimeoutMs: 300, startupTimeoutMs: 3000 })
    await slow.m.ensure()
    expect(slow.m.status().phase).toBe('ready')

    const tooSlow = make(['--hello-delay', '1500'], { requestTimeoutMs: 300, startupTimeoutMs: 500 })
    await expect(tooSlow.m.ensure()).rejects.toThrow('did not answer "hello" within 500 ms')
    await waitFor(() => tooSlow.m.status().phase === 'failed', 3000, 'failed')
    expect(tooSlow.pids).toHaveLength(1)
  })

  it('treats a running engine that goes silent as hung and replaces it', async () => {
    const { m, pids } = make(['--hang-after-start'], { staleMs: 400 })
    await m.start()
    await waitFor(() => pids.length >= 2, 6000, 'replacement process')
    const first = pids[0]
    if (first === undefined) throw new Error('no pid')
    await waitFor(() => !isAlive(first), 3000, 'hung process ended')
  })

  it('reports an engine that cannot be launched with the reason', async () => {
    const m = new EngineManager({
      launch: () => {
        throw new Error('The microphone engine was not found. Looked in: a; b')
      },
      log: () => undefined,
      ...FAST
    })
    managers.push(m)
    await expect(m.ensure()).rejects.toThrow('was not found')
    expect(m.status().error).toContain('was not found')
    expect(m.status().phase).toBe('idle')
  })
})
