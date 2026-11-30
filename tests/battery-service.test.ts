import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BATTERY_FILE, QUIET_GRACE_MS, SAMPLE_EVERY_MS, type BatteryFile, type BatteryMode, type BatteryReading, type BatterySnapshot } from '../src/shared/battery'
import type { RoundResult } from '../src/main/battery/drivers'
import { fixtureBatteryReader } from '../src/main/battery/fixture'
import { BatteryService } from '../src/main/battery/service'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** Let what is already due run (a poked round is not awaited by the caller). */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const headset = (percent: number | null, charging = false, state: BatteryReading['state'] = 'on'): BatteryReading => ({ id: 'arctis-nova-5', name: 'Arctis Nova 5', kind: 'headset', link: '2.4 GHz receiver', state, percent, charging })
const mouse = (percent: number | null, charging = false, state: BatteryReading['state'] = 'on'): BatteryReading => ({ id: 'wraith-w1', name: 'Wraith W1', kind: 'mouse', link: '2.4 GHz receiver', state, percent, charging })

interface Rig {
  service: BatteryService
  file: string
  clock: { t: number }
  /** What the devices answer at the next round; `gate` holds a round open until it resolves. */
  next: { readings: BatteryReading[]; problems: string[]; fail: string | null; gate: Promise<void> | null }
  reads: { n: number }
  emitted: BatterySnapshot[]
  notices: string[]
  reported: string[]
  onDisk: () => BatteryFile
}

function rig(mode: BatteryMode = 'live', seed?: string, presence?: () => string): Rig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-battery-'))
  dirs.push(dir)
  const file = path.join(dir, BATTERY_FILE)
  if (seed !== undefined) fs.writeFileSync(file, seed, 'utf8')
  const clock = { t: 1_700_000_000_000 }
  const next: Rig['next'] = { readings: [], problems: [], fail: null, gate: null }
  const reads = { n: 0 }
  const emitted: BatterySnapshot[] = []
  const notices: string[] = []
  const reported: string[] = []
  const service = new BatteryService({
    filePath: file,
    mode,
    read: async (): Promise<RoundResult> => {
      reads.n++
      if (next.gate) await next.gate
      if (next.fail) throw new Error(next.fail)
      return { readings: next.readings, problems: next.problems }
    },
    ...(presence ? { presence } : {}),
    now: () => clock.t,
    emit: (s) => emitted.push(s),
    notify: (title, body) => notices.push(`${title} | ${body}`),
    report: (m) => reported.push(m)
  })
  return { service, file, clock, next, reads, emitted, notices, reported, onDisk: () => JSON.parse(fs.readFileSync(file, 'utf8')) as BatteryFile }
}

describe('BatteryService', () => {
  it('shows nothing and writes nothing before a device answered', () => {
    const r = rig()
    expect(r.service.snapshot()).toMatchObject({ devices: [], checkedAt: null, mode: 'live', problems: [], loadError: null })
    expect(fs.existsSync(r.file)).toBe(false)
  })

  it('reads the devices, remembers them with a first history point and tells the window', async () => {
    const r = rig()
    r.next.readings = [mouse(88), headset(98)]
    const s = await r.service.refresh()
    // The headset comes first, whatever order the devices answered in.
    expect(s.devices.map((d) => [d.name, d.state, d.percent])).toEqual([
      ['Arctis Nova 5', 'on', 98],
      ['Wraith W1', 'on', 88]
    ])
    expect(s.checkedAt).toBe(r.clock.t)
    expect(r.emitted.length).toBe(1)
    expect(r.onDisk().devices['wraith-w1']).toEqual({ name: 'Wraith W1', kind: 'mouse', link: '2.4 GHz receiver', history: [{ t: r.clock.t, p: 88, c: false }] })
    expect(r.service.trayLines()).toEqual(['Arctis Nova 5: 98%', 'Wraith W1: 88%'])
  })

  it('writes the file only when something changed or ten minutes passed', async () => {
    const r = rig()
    r.next.readings = [mouse(88)]
    await r.service.refresh()
    const first = fs.statSync(r.file).mtimeMs
    fs.utimesSync(r.file, new Date(0), new Date(0))
    r.clock.t += 30_000
    await r.service.refresh()
    expect(fs.statSync(r.file).mtimeMs).toBe(0)
    expect(first).toBeGreaterThan(0)
    r.clock.t += SAMPLE_EVERY_MS
    await r.service.refresh()
    expect(r.onDisk().devices['wraith-w1']?.history.length).toBe(2)
    r.clock.t += 30_000
    r.next.readings = [mouse(87)]
    await r.service.refresh()
    expect(r.onDisk().devices['wraith-w1']?.history.map((h) => h.p)).toEqual([88, 88, 87])
  })

  it('keeps a mouse that says nothing for a moment as on, and calls it asleep after five quiet minutes', async () => {
    const r = rig()
    r.next.readings = [mouse(64), headset(50)]
    await r.service.refresh()
    r.clock.t += 30_000
    r.next.readings = [mouse(63), headset(50)]
    await r.service.refresh()
    const seen = r.clock.t
    // It lies still: nothing comes from it, round after round.
    r.next.readings = [mouse(null, false, 'silent'), headset(50)]
    r.clock.t += 30_000
    expect((await r.service.refresh()).devices.find((d) => d.id === 'wraith-w1')).toMatchObject({ state: 'on', percent: 63, seenAt: seen })
    expect(r.service.trayLines()).toEqual(['Arctis Nova 5: 50%', 'Wraith W1: 63%'])
    r.clock.t += QUIET_GRACE_MS
    expect((await r.service.refresh()).devices.find((d) => d.id === 'wraith-w1')).toMatchObject({ state: 'silent', percent: 63, seenAt: seen })
    expect(r.service.trayLines()).toEqual(['Arctis Nova 5: 50%'])
    // No level was made up meanwhile: the history holds the two that were read.
    expect(r.onDisk().devices['wraith-w1']?.history.map((h) => h.p)).toEqual([64, 63])
  })

  it('keeps the last level of a device that was unplugged', async () => {
    const r = rig()
    r.next.readings = [mouse(64), headset(50)]
    await r.service.refresh()
    const seen = r.clock.t
    r.clock.t += 60_000
    r.next.readings = [mouse(64)]
    const s = await r.service.refresh()
    expect(s.devices.find((d) => d.id === 'arctis-nova-5')).toMatchObject({ state: 'absent', percent: 50, seenAt: seen })
    expect(r.service.trayLines()).toEqual(['Wraith W1: 64%'])
  })

  it('remembers a headset whose receiver says it is off, with no level yet', async () => {
    const r = rig()
    r.next.readings = [headset(null, false, 'off')]
    const s = await r.service.refresh()
    expect(s.devices).toMatchObject([{ id: 'arctis-nova-5', state: 'off', percent: null, history: [] }])
    expect(r.onDisk().devices['arctis-nova-5']?.history).toEqual([])
  })

  it('sends the low notice once, and again after a charge', async () => {
    const r = rig()
    for (const [p, c] of [[25, false], [20, false], [19, false], [40, true], [60, false], [18, false]] as const) {
      r.clock.t += 60_000
      r.next.readings = [mouse(p, c)]
      await r.service.refresh()
    }
    expect(r.notices).toEqual(['Wraith W1: battery low | 20% left. Plug it in when you can.', 'Wraith W1: battery low | 18% left. Plug it in when you can.'])
  })

  it('keeps each device\'s notices apart', async () => {
    const r = rig()
    r.next.readings = [mouse(15), headset(90)]
    await r.service.refresh()
    r.next.readings = [mouse(15), headset(10)]
    await r.service.refresh()
    expect(r.notices.map((n) => n.split(':')[0])).toEqual(['Wraith W1', 'Arctis Nova 5'])
  })

  it('saves a setting, uses it at the next reading and refuses one that is not a choice', async () => {
    const r = rig()
    expect(r.service.set({ lowThreshold: 30, notifyFull: true, taskbar: false }).settings).toEqual({ enabled: true, lowThreshold: 30, notifyLow: true, notifyFull: true, taskbar: false })
    expect(r.onDisk().settings.lowThreshold).toBe(30)
    r.next.readings = [mouse(30)]
    await r.service.refresh()
    expect(r.notices.length).toBe(1)
    expect(() => r.service.set({ lowThreshold: 25 as never })).toThrow()
    expect(r.service.snapshot().settings.lowThreshold).toBe(30)
  })

  it('asks no device while it is switched off, and asks again when it is switched on', async () => {
    const r = rig()
    r.next.readings = [mouse(70)]
    await r.service.refresh()
    expect(r.service.set({ enabled: false }).devices).toMatchObject([{ state: 'absent', percent: 70 }])
    await r.service.refresh()
    expect(r.reads.n).toBe(1)
    r.service.set({ enabled: true })
    await r.service.refresh()
    expect(r.reads.n).toBe(2)
    expect(r.service.snapshot().devices[0]).toMatchObject({ state: 'on', percent: 70 })
  })

  it('asks no device at all in safe mode', async () => {
    const r = rig('safe-mode')
    r.next.readings = [mouse(70)]
    const s = await r.service.refresh()
    expect(r.reads.n).toBe(0)
    expect(s).toMatchObject({ mode: 'safe-mode', devices: [], checkedAt: null })
  })

  it('reports a round that failed and keeps what it had', async () => {
    const r = rig()
    r.next.readings = [mouse(70)]
    await r.service.refresh()
    r.next.fail = 'Windows could not list the HID devices (SetupDiGetClassDevs failed)'
    const s = await r.service.refresh()
    expect(r.reported).toEqual(['Battery: Windows could not list the HID devices (SetupDiGetClassDevs failed)'])
    expect(s.devices[0]).toMatchObject({ state: 'on', percent: 70 })
  })

  it('passes on the devices that could not be asked', async () => {
    const r = rig()
    r.next.readings = [mouse(70)]
    r.next.problems = ['Arctis Nova 5 could not be asked: Windows refused to open the device']
    expect((await r.service.refresh()).problems).toEqual(['Arctis Nova 5 could not be asked: Windows refused to open the device'])
  })

  it('joins a round that is already running instead of asking twice', async () => {
    const r = rig()
    r.next.readings = [mouse(70)]
    await Promise.all([r.service.refresh(), r.service.refresh(), r.service.refresh()])
    expect(r.reads.n).toBe(1)
  })

  it('asks at once when it is poked, and once more after a round that was already running', async () => {
    const r = rig()
    r.next.readings = [mouse(70)]
    r.service.poke()
    await settle()
    expect(r.reads.n).toBe(1)
    // A round is held open; the mouse reports a change twice meanwhile.
    let release: () => void = () => undefined
    r.next.gate = new Promise<void>((resolve) => (release = resolve))
    const running = r.service.refresh()
    r.service.poke()
    r.service.poke()
    expect(r.reads.n).toBe(2)
    r.next.gate = null
    r.next.readings = [mouse(70, true)]
    release()
    await running
    await settle()
    expect(r.reads.n).toBe(3)
    expect(r.service.snapshot().devices[0]).toMatchObject({ state: 'on', charging: true })
  })

  it('asks at once when a device is plugged in or pulled out, without waiting for the next round', async () => {
    vi.useFakeTimers()
    try {
      const mark = { v: 'receiver' }
      const r = rig('live', undefined, () => mark.v)
      r.next.readings = [mouse(70)]
      r.service.start()
      await vi.advanceTimersByTimeAsync(2000)
      expect(r.reads.n).toBe(1)
      await vi.advanceTimersByTimeAsync(4000)
      expect(r.reads.n).toBe(1)
      mark.v = 'receiver|cable'
      await vi.advanceTimersByTimeAsync(2000)
      expect(r.reads.n).toBe(2)
      r.service.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('says once that it can no longer watch for plugged-in devices, and keeps asking at every round', async () => {
    vi.useFakeTimers()
    try {
      const r = rig('live', undefined, () => {
        throw new Error('Windows could not list the HID devices')
      })
      r.service.start()
      await vi.advanceTimersByTimeAsync(9000)
      expect(r.reported).toEqual(['Battery: watching for plugged-in devices stopped: Windows could not list the HID devices'])
      await vi.advanceTimersByTimeAsync(11000)
      expect(r.reads.n).toBe(3)
      r.service.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not watch for devices in safe mode', async () => {
    vi.useFakeTimers()
    try {
      let looks = 0
      const r = rig('safe-mode', undefined, () => String(looks++))
      r.service.start()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(looks).toBe(0)
      expect(r.reads.n).toBe(0)
      r.service.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads the history back at the next start', async () => {
    const r = rig()
    r.next.readings = [mouse(70)]
    await r.service.refresh()
    const again = new BatteryService({ filePath: r.file, mode: 'live', read: () => Promise.resolve({ readings: [], problems: [] }), now: () => r.clock.t + 3600_000, emit: () => undefined, notify: () => undefined, report: () => undefined })
    expect(again.snapshot().devices).toMatchObject([{ id: 'wraith-w1', state: 'absent', percent: 70, seenAt: r.clock.t }])
  })

  it('shows the levels but keeps the file as it is when battery.json cannot be read, until it is moved aside', async () => {
    const r = rig('live', '{ not json')
    expect(r.service.snapshot().loadError).toContain('is not valid JSON')
    r.next.readings = [mouse(70)]
    const s = await r.service.refresh()
    expect(s.devices[0]).toMatchObject({ state: 'on', percent: 70 })
    expect(fs.readFileSync(r.file, 'utf8')).toBe('{ not json')
    expect(r.reported).toEqual([])
    expect(() => r.service.set({ notifyFull: true })).toThrow(/Keep a copy and start fresh/)
    const fresh = r.service.resetBroken()
    expect(fresh.loadError).toBeNull()
    expect(fs.readdirSync(path.dirname(r.file)).some((f) => f.startsWith(`${BATTERY_FILE}.broken-`))).toBe(true)
    expect(r.service.set({ notifyFull: true }).settings.notifyFull).toBe(true)
  })

  it('upgrades a battery.json from before the taskbar switch, keeps its history and leaves a copy of the old file', () => {
    const v1 = {
      version: 1,
      settings: { enabled: true, lowThreshold: 15, notifyLow: true, notifyFull: false },
      devices: { 'wraith-w1': { name: 'Wraith W1', kind: 'mouse', link: '2.4 GHz receiver', history: [{ t: 1_699_999_000_000, p: 86, c: false }] } }
    }
    const r = rig('live', JSON.stringify(v1))
    const s = r.service.snapshot()
    expect(s.loadError).toBeNull()
    expect(s.settings).toEqual({ enabled: true, lowThreshold: 15, notifyLow: true, notifyFull: false, taskbar: true })
    expect(s.devices).toMatchObject([{ id: 'wraith-w1', percent: 86 }])
    expect(r.onDisk().version).toBe(2)
    expect(JSON.parse(fs.readFileSync(`${r.file}.v1.bak`, 'utf8'))).toEqual(v1)
  })

  it('refuses a file written by a newer version of the app', () => {
    const r = rig('live', JSON.stringify({ version: 99, settings: {}, devices: {} }))
    expect(r.service.snapshot().loadError).toContain('newer version')
  })
})

describe('Battery fixture (safe mode)', () => {
  it('reads the made-up devices from the file at every round', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-battery-fx-'))
    dirs.push(dir)
    const file = path.join(dir, 'fixture.json')
    fs.writeFileSync(file, JSON.stringify({ readings: [mouse(42, true)] }), 'utf8')
    const read = fixtureBatteryReader(file)
    expect(await read()).toEqual({ readings: [mouse(42, true)], problems: [] })
    fs.writeFileSync(file, JSON.stringify({ readings: [mouse(43, true)] }), 'utf8')
    expect((await read()).readings[0]?.percent).toBe(43)
  })
  it('raises for a fixture that is not valid', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-battery-fx-'))
    dirs.push(dir)
    const file = path.join(dir, 'fixture.json')
    fs.writeFileSync(file, JSON.stringify({ readings: [{ ...mouse(42), percent: 250 }] }), 'utf8')
    await expect(fixtureBatteryReader(file)()).rejects.toThrow(/is not valid/)
  })
})
