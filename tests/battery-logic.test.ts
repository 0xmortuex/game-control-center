import { describe, expect, it } from 'vitest'
import {
  ACTIVE_GAP_MS,
  agoText,
  alertText,
  appendSample,
  BATTERY_FILE_VERSION,
  BATTERY_MIGRATIONS,
  batteryFileSchema,
  buildDeviceView,
  createDefaultBatteryFile,
  estimateText,
  estimateTimeLeft,
  HISTORY_KEEP_MS,
  HISTORY_MAX,
  NO_ALERTS,
  parseNova5Reply,
  parseW1Model,
  parseW1Status,
  placeTaskbarBar,
  planAlerts,
  QUIET_GRACE_MS,
  SAMPLE_EVERY_MS,
  stateText,
  TASKBAR_GAP,
  TASKBAR_ITEM_WIDTH,
  taskbarItems,
  thinHistory,
  trayLines,
  type AlertMemory,
  type BatteryAlert,
  type BatteryDeviceView,
  type BatterySample,
  type KnownDevice
} from '../src/shared/battery'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

const MIN = 60_000
const HOUR = 60 * MIN

describe('Arctis Nova 5 reply', () => {
  it('reads the reply captured from a real Nova 5: on, 100%, not charging', () => {
    expect(parseNova5Reply([0xb0, 0x03, 0x02, 0x64, 0x03])).toEqual({ state: 'on', percent: 100, charging: false })
  })
  it('reads charging and a headset that is switched off', () => {
    expect(parseNova5Reply([0xb0, 0x03, 0x02, 0x2d, 0x01])).toEqual({ state: 'on', percent: 45, charging: true })
    expect(parseNova5Reply([0xb0, 0x02, 0x00, 0x00, 0x00])).toEqual({ state: 'off', percent: null, charging: false })
  })
  it('refuses another report, a short one and an impossible level', () => {
    expect(parseNova5Reply([0x45, 0x03, 0x02, 0x64, 0x03])).toBeNull()
    expect(parseNova5Reply([0xb0, 0x03, 0x02])).toBeNull()
    expect(parseNova5Reply([0xb0, 0x03, 0x02, 0xc8, 0x03])).toBeNull()
  })
})

describe('Wraith W1 replies', () => {
  it('names the W1 and the Freestyle from the device-info reply captured from a real W1', () => {
    expect(parseW1Model([0x09, 0x8f, 0x03, 0x12, 0x02, 0xf0, 0xf1, 0x40, 0x00])).toBe('Wraith W1')
    expect(parseW1Model([0x09, 0x8f, 0x03, 0x14, 0x02])).toBe('Wraith W1 Freestyle')
  })
  it('does not take another mouse on the same USB ids for a W1', () => {
    expect(parseW1Model([0x09, 0x8f, 0x03, 0x05, 0x02])).toBeNull()
    expect(parseW1Model([0x09, 0x86, 0x00, 0x12])).toBeNull()
  })
  it('reads the status report captured from a real W1: 88%, on battery', () => {
    expect(parseW1Status([0x09, 0x58, 0x05, 0x03, 0x20, 0x0f, 0x58, 0x26])).toEqual({ percent: 88, charging: false })
  })
  it('reads the charging bit, and refuses another report or a level above 100', () => {
    expect(parseW1Status([0x09, 0xd8])).toEqual({ percent: 88, charging: true })
    expect(parseW1Status([0x01, 0x58])).toBeNull()
    expect(parseW1Status([0x09, 0x7f])).toBeNull()
    expect(parseW1Status([0x09])).toBeNull()
  })
})

describe('History', () => {
  const s = (t: number, p: number, c = false): BatterySample => ({ t, p, c })
  it('keeps the first point and every change', () => {
    let h = appendSample([], s(0, 90))
    h = appendSample(h, s(MIN, 89))
    h = appendSample(h, s(2 * MIN, 89, true))
    expect(h).toEqual([s(0, 90), s(MIN, 89), s(2 * MIN, 89, true)])
  })
  it('returns the same array while nothing changed, and one point per ten minutes after that', () => {
    const h = appendSample([], s(0, 90))
    expect(appendSample(h, s(SAMPLE_EVERY_MS - 1, 90))).toBe(h)
    expect(appendSample(h, s(SAMPLE_EVERY_MS, 90))).toEqual([s(0, 90), s(SAMPLE_EVERY_MS, 90)])
  })
  it('drops what is older than it keeps and never grows past its limit', () => {
    const old = appendSample([s(0, 90)], s(HISTORY_KEEP_MS + 1, 80))
    expect(old).toEqual([s(HISTORY_KEEP_MS + 1, 80)])
    let h: readonly BatterySample[] = []
    for (let i = 0; i < HISTORY_MAX + 50; i++) h = appendSample(h, s(i * 1000, i % 2 === 0 ? 50 : 51))
    expect(h.length).toBe(HISTORY_MAX)
    expect(h[h.length - 1]?.t).toBe((HISTORY_MAX + 49) * 1000)
  })
  it('drops the points "from the future" when the clock was set back', () => {
    const h = appendSample([s(1000, 90), s(5000, 89)], s(2000, 89))
    expect(h).toEqual([s(1000, 90), s(2000, 89)])
  })
  it('thins a long history for drawing and keeps the newest point', () => {
    const long = Array.from({ length: 1000 }, (_, i) => s(i, 50))
    const thin = thinHistory(long, 400)
    expect(thin.length).toBeLessThanOrEqual(400)
    expect(thin[thin.length - 1]).toEqual(s(999, 50))
    expect(thinHistory(long.slice(0, 10), 400).length).toBe(10)
  })
})

describe('Time left', () => {
  /** One point every ten minutes from `start`, losing `perHour` percent per hour. */
  const drain = (start: number, hours: number, from: number, perHour: number): BatterySample[] =>
    Array.from({ length: hours * 6 + 1 }, (_, i) => ({ t: start + i * 10 * MIN, p: Math.round(from - (i / 6) * perHour), c: false }))

  it('needs a level, and says charging while it charges', () => {
    expect(estimateTimeLeft([], null, false)).toEqual({ kind: 'none' })
    expect(estimateTimeLeft([], 50, true)).toEqual({ kind: 'charging' })
  })
  it('is still learning until an hour of use and a real drop were seen', () => {
    expect(estimateTimeLeft(drain(0, 0, 90, 2), 90, false).kind).toBe('learning')
    // Half an hour of use: not enough time.
    expect(estimateTimeLeft(drain(0, 1, 90, 6).slice(0, 4), 87, false).kind).toBe('learning')
    // Two hours with no drop at all: no rate to speak of.
    expect(estimateTimeLeft(drain(0, 2, 90, 0), 90, false).kind).toBe('learning')
  })
  it('divides the level by the rate of the drop while in use', () => {
    const e = estimateTimeLeft(drain(0, 5, 60, 2), 50, false)
    expect(e.kind).toBe('left')
    if (e.kind !== 'left') return
    expect(e.perHour).toBeCloseTo(2, 5)
    expect(e.hours).toBeCloseTo(25, 5)
  })
  it('leaves out a drop that happened while nobody was looking', () => {
    // Two hours at 2 %/h, the PC is off for a night and the headset loses 30 % on a console, then two more hours at 2 %/h.
    const evening = drain(0, 2, 90, 2)
    const morning = drain(2 * HOUR + 10 * HOUR, 2, 56, 2)
    const e = estimateTimeLeft([...evening, ...morning], 52, false)
    expect(e.kind).toBe('left')
    if (e.kind !== 'left') return
    expect(e.perHour).toBeCloseTo(2, 5)
  })
  it('leaves out the stretches on the charger and anything across a gap', () => {
    const charging: BatterySample[] = [
      { t: 0, p: 40, c: true },
      { t: 10 * MIN, p: 60, c: true },
      { t: 20 * MIN, p: 80, c: true }
    ]
    expect(estimateTimeLeft(charging, 80, false)).toEqual({ kind: 'learning', activeMs: 0 })
    const gap: BatterySample[] = [
      { t: 0, p: 90, c: false },
      { t: ACTIVE_GAP_MS + 1, p: 50, c: false }
    ]
    expect(estimateTimeLeft(gap, 50, false)).toEqual({ kind: 'learning', activeMs: 0 })
  })
  it('follows the recent use, not what happened long ago', () => {
    // 40 hours at 1 %/h a while back, then 30 hours at 3 %/h: the estimate is the recent rate.
    const before = drain(0, 40, 100, 1)
    const recent = drain(50 * HOUR, 30, 100, 3)
    const e = estimateTimeLeft([...before, ...recent], 10, false)
    expect(e.kind).toBe('left')
    if (e.kind !== 'left') return
    expect(e.perHour).toBeCloseTo(3, 1)
  })
  it('words the estimate in the unit that fits', () => {
    expect(estimateText({ kind: 'left', hours: 72, perHour: 1 }, en)).toBe('About 3 days of use left')
    expect(estimateText({ kind: 'left', hours: 25, perHour: 2 }, en)).toBe('About 25 hours of use left')
    expect(estimateText({ kind: 'left', hours: 6.4, perHour: 5 }, en)).toBe('About 6.5 hours of use left')
    expect(estimateText({ kind: 'left', hours: 0.4, perHour: 20 }, en)).toBe('About 25 minutes of use left')
    expect(estimateText({ kind: 'left', hours: 0.01, perHour: 90 }, en)).toBe('About 5 minutes of use left')
    expect(estimateText({ kind: 'charging' }, en)).toBe('Charging')
    expect(estimateText({ kind: 'none' }, en)).toBe('')
    expect(estimateText({ kind: 'learning', activeMs: 0 }, en)).toContain('still learning')
  })
})

describe('Notices', () => {
  const settings = { lowThreshold: 20, notifyLow: true, notifyFull: true } as const
  /** Feed readings one after the other; the alerts each one caused. */
  const feed = (readings: [number, boolean][], s: { lowThreshold: 10 | 15 | 20 | 30; notifyLow: boolean; notifyFull: boolean } = settings): BatteryAlert[][] => {
    let memory: AlertMemory = NO_ALERTS
    return readings.map(([percent, charging]) => {
      const plan = planAlerts(memory, { percent, charging }, s)
      memory = plan.memory
      return plan.alerts
    })
  }
  it('says "low" once when the level reaches the line, not at every reading', () => {
    expect(feed([[25, false], [20, false], [19, false], [18, false]])).toEqual([[], ['low'], [], []])
  })
  it('does not repeat while the level hovers around the line', () => {
    expect(feed([[20, false], [21, false], [20, false], [22, false], [20, false]])).toEqual([['low'], [], [], [], []])
  })
  it('says it again after a charge', () => {
    expect(feed([[20, false], [30, true], [60, false], [20, false]])).toEqual([['low'], [], [], ['low']])
  })
  it('says "almost empty" at 5%, and only that when the first reading is already there', () => {
    expect(feed([[20, false], [5, false], [4, false]])).toEqual([['low'], ['critical'], []])
    expect(feed([[3, false], [3, false]])).toEqual([['critical'], []])
  })
  it('says nothing about a low level while the device charges', () => {
    expect(feed([[4, true], [10, true]])).toEqual([[], []])
  })
  it('says "fully charged" once: at 100% on the charger, or when charging stops at the top', () => {
    expect(feed([[97, true], [100, true], [100, true]])).toEqual([[], ['full'], []])
    expect(feed([[97, true], [99, false], [99, false]])).toEqual([[], ['full'], []])
    // Unplugged half way: that is not "full".
    expect(feed([[60, true], [60, false]])).toEqual([[], []])
  })
  it('says "fully charged" again after the next charge', () => {
    expect(feed([[100, true], [90, false], [95, true], [100, true]])).toEqual([['full'], [], [], ['full']])
  })
  it('respects the switches and the chosen line', () => {
    expect(feed([[20, false], [5, false], [100, true]], { lowThreshold: 20, notifyLow: false, notifyFull: false })).toEqual([[], [], []])
    expect(feed([[30, false]], { lowThreshold: 30, notifyLow: true, notifyFull: false })).toEqual([['low']])
    expect(feed([[20, false]], { lowThreshold: 10, notifyLow: true, notifyFull: false })).toEqual([[]])
  })
  it('names the device and the level', () => {
    expect(alertText('low', 'Wraith W1', 20, en)).toEqual({ title: 'Wraith W1: battery low', body: '20% left. Plug it in when you can.' })
    expect(alertText('critical', 'Arctis Nova 5', 5, en).title).toBe('Arctis Nova 5: battery almost empty')
    expect(alertText('full', 'Wraith W1', 100, en).title).toBe('Wraith W1: fully charged')
  })
})

describe('What the page shows', () => {
  const known: KnownDevice = {
    name: 'Wraith W1',
    kind: 'mouse',
    link: '2.4 GHz receiver',
    history: [
      { t: 1000, p: 64, c: false },
      { t: 2000, p: 62, c: false }
    ]
  }
  const reading = { id: 'wraith-w1', name: 'Wraith W1', kind: 'mouse', link: '2.4 GHz receiver' } as const
  it('shows the level that was just read', () => {
    const v = buildDeviceView('wraith-w1', known, { ...reading, state: 'on', percent: 61, charging: false }, { lowThreshold: 20 }, 5000)
    expect(v).toMatchObject({ state: 'on', percent: 61, charging: false, seenAt: 5000, low: false })
    expect(v.estimate.kind).toBe('learning')
    expect(v.history).toEqual(known.history)
  })
  it('marks a device on battery at or below the line as low, but not one that charges', () => {
    expect(buildDeviceView('w', known, { ...reading, state: 'on', percent: 20, charging: false }, { lowThreshold: 20 }, 5000).low).toBe(true)
    expect(buildDeviceView('w', known, { ...reading, state: 'on', percent: 20, charging: true }, { lowThreshold: 20 }, 5000).low).toBe(false)
  })
  it('keeps the last level, and when it was read, for a device that is asleep or gone', () => {
    const asleep = buildDeviceView('w', known, { ...reading, state: 'silent', percent: null, charging: false }, { lowThreshold: 20 }, 9000)
    expect(asleep).toMatchObject({ state: 'silent', percent: 62, charging: false, seenAt: 2000, low: false, estimate: { kind: 'none' } })
    const gone = buildDeviceView('w', known, null, { lowThreshold: 20 }, 9000)
    expect(gone).toMatchObject({ state: 'absent', percent: 62, seenAt: 2000 })
  })
  it('still shows a mouse as on when it says nothing shortly after a level (it only lay still for a moment)', () => {
    const quiet = { ...reading, state: 'silent', percent: null, charging: false } as const
    const v = buildDeviceView('w', known, quiet, { lowThreshold: 20 }, 60_000, { percent: 61, charging: false, at: 30_000 })
    // The level and the time are the ones really read, not "now".
    expect(v).toMatchObject({ state: 'on', percent: 61, charging: false, seenAt: 30_000 })
    expect(v.estimate.kind).toBe('learning')
    expect(buildDeviceView('w', known, quiet, { lowThreshold: 20 }, 60_000, { percent: 15, charging: false, at: 30_000 }).low).toBe(true)
    expect(buildDeviceView('w', known, quiet, { lowThreshold: 20 }, 60_000, { percent: 15, charging: true, at: 30_000 })).toMatchObject({ state: 'on', charging: true, low: false })
  })
  it('calls it asleep once it has been quiet for five minutes, with the level and the time of the last real reading', () => {
    const quiet = { ...reading, state: 'silent', percent: null, charging: false } as const
    const last = { percent: 61, charging: true, at: 30_000 }
    expect(buildDeviceView('w', known, quiet, { lowThreshold: 20 }, 30_000 + QUIET_GRACE_MS, last).state).toBe('on')
    expect(buildDeviceView('w', known, quiet, { lowThreshold: 20 }, 30_001 + QUIET_GRACE_MS, last)).toMatchObject({ state: 'silent', percent: 61, charging: false, seenAt: 30_000, estimate: { kind: 'none' } })
  })
  it('believes a receiver that says the device is off, and a device that is unplugged, at once', () => {
    const last = { percent: 61, charging: false, at: 30_000 }
    expect(buildDeviceView('h', known, { ...reading, state: 'off', percent: null, charging: false }, { lowThreshold: 20 }, 31_000, last)).toMatchObject({ state: 'off', percent: 61, seenAt: 30_000 })
    expect(buildDeviceView('h', known, null, { lowThreshold: 20 }, 31_000, last)).toMatchObject({ state: 'absent', percent: 61, seenAt: 30_000 })
  })
  it('has no level for a device that never answered with one', () => {
    const v = buildDeviceView('h', { ...known, history: [] }, { ...reading, state: 'off', percent: null, charging: false }, { lowThreshold: 20 }, 9000)
    expect(v).toMatchObject({ state: 'off', percent: null, seenAt: null })
  })
  it('words the state, the age and the tray lines', () => {
    expect(stateText({ state: 'on', charging: true, kind: 'mouse' }, en.t)).toBe('Charging')
    expect(stateText({ state: 'on', charging: false, kind: 'mouse' }, en.t)).toBe('On battery')
    expect(stateText({ state: 'off', charging: false, kind: 'headset' }, en.t)).toBe('Headset is off')
    expect(stateText({ state: 'silent', charging: false, kind: 'mouse' }, en.t)).toBe('Asleep or switched off')
    expect(stateText({ state: 'absent', charging: false, kind: 'mouse' }, en.t)).toBe('Not connected')
    expect(agoText(0, 20_000, en.t)).toBe('just now')
    expect(agoText(0, MIN, en.t)).toBe('1 minute ago')
    expect(agoText(0, 5 * HOUR, en.t)).toBe('5 hours ago')
    expect(agoText(0, 50 * HOUR, en.t)).toBe('2 days ago')
    const on = buildDeviceView('w', known, { ...reading, state: 'on', percent: 61, charging: true }, { lowThreshold: 20 }, 5000)
    const gone = buildDeviceView('h', { ...known, name: 'Arctis Nova 5' }, null, { lowThreshold: 20 }, 5000)
    expect(trayLines([on, gone], en)).toEqual(['Wraith W1: 61% (charging)'])
  })
})

describe('The bar on the taskbar', () => {
  const view = (over: Partial<BatteryDeviceView>): BatteryDeviceView => ({
    id: 'wraith-w1',
    name: 'Wraith W1',
    kind: 'mouse',
    link: '2.4 GHz receiver',
    state: 'on',
    percent: 86,
    charging: false,
    seenAt: 1,
    low: false,
    estimate: { kind: 'none' },
    history: [],
    ...over
  })
  it('shows every plugged-in device with a level: faint when it is not on, left out when it is not connected', () => {
    const items = taskbarItems([
      view({ id: 'arctis-nova-5', kind: 'headset', percent: 95 }),
      view({ charging: true }),
      view({ id: 'asleep', state: 'silent', percent: 40 }),
      view({ id: 'off', state: 'off', percent: 12 }),
      view({ id: 'gone', state: 'absent', percent: 70 }),
      view({ id: 'never', state: 'off', percent: null })
    ])
    expect(items).toEqual([
      { id: 'arctis-nova-5', kind: 'headset', percent: 95, charging: false, low: false, dim: false },
      { id: 'wraith-w1', kind: 'mouse', percent: 86, charging: true, low: false, dim: false },
      { id: 'asleep', kind: 'mouse', percent: 40, charging: false, low: false, dim: true },
      { id: 'off', kind: 'mouse', percent: 12, charging: false, low: false, dim: true }
    ])
  })
  it('sits on the taskbar, as high as it, ending just left of the notification area', () => {
    // A 1920x1080 display at 100%: the taskbar is the bottom 48 pixels, the ^ arrow starts at x = 1548.
    const taskbar = { x: 0, y: 1032, width: 1920, height: 48 }
    const notify = { x: 1548, y: 1032, width: 372, height: 48 }
    expect(placeTaskbarBar(taskbar, notify, 2)).toEqual({ x: 1548 - TASKBAR_GAP - 2 * TASKBAR_ITEM_WIDTH, y: 1032, width: 2 * TASKBAR_ITEM_WIDTH, height: 48 })
    expect(placeTaskbarBar(taskbar, notify, 1)?.width).toBe(TASKBAR_ITEM_WIDTH)
  })
  it('keeps clear of where the notification area usually is when it cannot be found', () => {
    expect(placeTaskbarBar({ x: 0, y: 1032, width: 1920, height: 48 }, null, 1)).toEqual({ x: 1720 - TASKBAR_GAP - TASKBAR_ITEM_WIDTH, y: 1032, width: TASKBAR_ITEM_WIDTH, height: 48 })
  })
  it('has no place with nothing to show or on a taskbar that stands upright, and never starts left of the taskbar', () => {
    const taskbar = { x: 0, y: 1032, width: 1920, height: 48 }
    expect(placeTaskbarBar(taskbar, null, 0)).toBeNull()
    expect(placeTaskbarBar({ x: 0, y: 0, width: 62, height: 1080 }, null, 2)).toBeNull()
    expect(placeTaskbarBar({ x: 100, y: 1032, width: 300, height: 48 }, { x: 150, y: 1032, width: 250, height: 48 }, 2)?.x).toBe(100)
  })
})

describe('battery.json', () => {
  it('starts with reading, the low notice at 20% and the taskbar bar on', () => {
    const f = createDefaultBatteryFile()
    expect(batteryFileSchema.parse(f)).toEqual(f)
    expect(f.settings).toEqual({ enabled: true, lowThreshold: 20, notifyLow: true, notifyFull: false, taskbar: true })
  })
  it('upgrades a version 1 file: everything is kept and the taskbar bar is on', () => {
    const v1 = {
      version: 1,
      settings: { enabled: true, lowThreshold: 30, notifyLow: false, notifyFull: true },
      devices: { 'wraith-w1': { name: 'Wraith W1', kind: 'mouse', link: '2.4 GHz receiver', history: [{ t: 5, p: 86, c: false }] } }
    }
    const step = BATTERY_MIGRATIONS[1]
    if (!step) throw new Error('no upgrade from version 1')
    expect(batteryFileSchema.parse(step(v1))).toEqual({ ...v1, version: 2, settings: { ...v1.settings, taskbar: true } })
    expect(() => step({ version: 1 })).toThrow(/no settings/)
    // Every older version has its step.
    for (let v = 1; v < BATTERY_FILE_VERSION; v++) expect(BATTERY_MIGRATIONS[v], `version ${v}`).toBeTypeOf('function')
  })
  it('refuses a line that is not one of the choices and a level above 100', () => {
    const f = createDefaultBatteryFile()
    expect(batteryFileSchema.safeParse({ ...f, settings: { ...f.settings, lowThreshold: 25 } }).success).toBe(false)
    expect(batteryFileSchema.safeParse({ ...f, devices: { x: { name: 'X', kind: 'mouse', link: '', history: [{ t: 0, p: 101, c: false }] } } }).success).toBe(false)
  })
})
