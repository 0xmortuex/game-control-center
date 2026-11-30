import { describe, expect, it } from 'vitest'
import {
  createW1Driver,
  nova5Driver,
  presenceMark,
  readAllDevices,
  W1_ASK_AGAIN_CABLE_MS,
  W1_ASK_AGAIN_MS,
  W1_FIRST_WAIT_MS,
  W1_FRESH_MS,
  type BatteryDriver,
  type DriverContext
} from '../src/main/battery/drivers'
import type { HidBus, HidCollection, HidPort } from '../src/main/battery/hid'

/** What a pretend device does: the input reports it sends, and its answer to "get feature". */
interface FakeDevice {
  /** Reports waiting to be read. */
  inputs: number[][]
  feature?: (lastSet: number[] | null) => number[]
  failOpen?: boolean
  /**
   * A device that is listened to: a read with nothing waiting stays open until `send` or `breakRead` (or the port
   * closes). Without this, a read with nothing waiting lets its whole wait pass and returns null.
   */
  held?: boolean
  waiter?: { resolve: (r: Uint8Array | null) => void; reject: (e: Error) => void } | null
}

/** The device sends a report now. */
function send(dev: FakeDevice, report: number[]): void {
  const w = dev.waiter
  if (w) {
    dev.waiter = null
    w.resolve(Uint8Array.from(report))
  } else dev.inputs.push(report)
}

/** The read that is waiting fails, as it does when the device is pulled out. */
function breakRead(dev: FakeDevice): void {
  const w = dev.waiter
  dev.waiter = null
  w?.reject(new Error('Reading from the device failed (it was probably unplugged)'))
}

/** Let everything that is already due run (the listeners and questions are not awaited by the reader). */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

interface Rig {
  ctx: DriverContext
  /** Everything that was sent, in order: "open <path>", "write 00 b0", "set 09 8f", "get 09", "close <path>". */
  log: string[]
  clock: { t: number }
}

const hex = (b: readonly number[]): string => b.map((x) => x.toString(16).padStart(2, '0')).join(' ')

function rig(cols: HidCollection[], devices: Record<string, FakeDevice>): Rig {
  const log: string[] = []
  const clock = { t: 1_000_000 }
  const bus: HidBus = {
    list: (ids) => cols.filter((c) => ids.some((i) => i.vid === c.vid && i.pid === c.pid)),
    open: (c): HidPort => {
      const dev = devices[c.path]
      if (!dev || dev.failOpen) throw new Error('Windows refused to open the device')
      log.push(`open ${c.path}`)
      let lastSet: number[] | null = null
      let closed = false
      return {
        write: (bytes) => {
          log.push(`write ${hex(bytes)}`)
          return Promise.resolve()
        },
        read: (timeoutMs) => {
          const next = dev.inputs.shift()
          if (next) return Promise.resolve(Uint8Array.from(next))
          if (closed) return Promise.resolve(null)
          if (dev.held) return new Promise((resolve, reject) => (dev.waiter = { resolve, reject }))
          // Nothing more: the whole wait passes.
          clock.t += timeoutMs
          return Promise.resolve(null)
        },
        setFeature: (bytes) => {
          lastSet = [...bytes]
          log.push(`set ${hex(bytes)}`)
          return Promise.resolve()
        },
        getFeature: (reportId) => {
          log.push(`get ${hex([reportId])}`)
          return Promise.resolve(Uint8Array.from(dev.feature ? dev.feature(lastSet) : [reportId, 0, 0, 0, 0, 0, 0, 0, 0]))
        },
        close: () => {
          closed = true
          log.push(`close ${c.path}`)
          const w = dev.waiter
          dev.waiter = null
          w?.resolve(null)
        }
      }
    }
  }
  const ctx: DriverContext = {
    bus,
    now: () => clock.t,
    sleep: (ms) => {
      clock.t += ms
      return Promise.resolve()
    }
  }
  return { ctx, log, clock }
}

const col = (path: string, vid: number, pid: number, iface: number, usagePage: number, inLen: number, outLen: number, featLen: number): HidCollection => ({ path, vid, pid, iface, usagePage, usage: 1, inLen, outLen, featLen })

// The collections the real devices show (taken from this PC).
const NOVA = col('nova-mi3', 0x1038, 0x2232, 3, 0xffc0, 65, 65, 515)
const NOVA_MEDIA = col('nova-mi4', 0x1038, 0x2232, 4, 0x000c, 5, 0, 0)
const NOVA_OTHER = col('nova-mi5', 0x1038, 0x2232, 5, 0xff00, 65, 65, 0)
const W1 = col('w1-mi3', 0x093a, 0x522c, 3, 0xff05, 33, 33, 9)
const W1_CONFIG = col('w1-mi2', 0x093a, 0x522c, 2, 0xff00, 0, 0, 64)
const W1_CABLE = col('w1-cable-mi3', 0x093a, 0x622c, 3, 0xff05, 33, 33, 9)

/** A W1: answers the device-info question the way the real one does. */
const w1Feature = (lastSet: number[] | null): number[] => (lastSet?.[1] === 0x8f ? [0x09, 0x8f, 0x03, 0x12, 0x02, 0xf0, 0xf1, 0x40, 0x00] : [0x09, lastSet?.[1] ?? 0, lastSet?.[2] ?? 0, 0x01, 0x00, 0xf0, 0x00, 0x26, 0x00])
const w1 = (): FakeDevice => ({ inputs: [], feature: w1Feature, held: true })
const asks = (log: string[]): string[] => log.filter((l) => l.startsWith('set 09 86'))

/** A W1 reader with its "something changed" calls counted. */
function w1Rig(cols: HidCollection[], devices: Record<string, FakeDevice>): Rig & { driver: BatteryDriver; changes: { n: number } } {
  const changes = { n: 0 }
  return { ...rig(cols, devices), driver: createW1Driver(() => changes.n++), changes }
}

describe('Arctis Nova 5 reader', () => {
  it('asks the vendor collection on interface 3 and reads the reply, past reports that are not the answer', async () => {
    const r = rig([NOVA_MEDIA, NOVA, NOVA_OTHER], { 'nova-mi3': { inputs: [[0x00, 0x45, 0x01, 0x00, 0x00, 0x00], [0x00, 0xb0, 0x03, 0x02, 0x62, 0x03]] } })
    expect(await nova5Driver.read([NOVA_MEDIA, NOVA, NOVA_OTHER], r.ctx)).toEqual([
      { id: 'arctis-nova-5', name: 'Arctis Nova 5', kind: 'headset', link: '2.4 GHz receiver', state: 'on', percent: 98, charging: false }
    ])
    expect(r.log).toEqual(['open nova-mi3', 'write 00 b0', 'close nova-mi3'])
  })
  it('reports a headset that is switched off, and a receiver that says nothing', async () => {
    const off = rig([NOVA], { 'nova-mi3': { inputs: [[0x00, 0xb0, 0x02, 0x00, 0x00, 0x00]] } })
    expect((await nova5Driver.read([NOVA], off.ctx))[0]).toMatchObject({ state: 'off', percent: null })
    const quiet = rig([NOVA], { 'nova-mi3': { inputs: [] } })
    expect((await nova5Driver.read([NOVA], quiet.ctx))[0]).toMatchObject({ state: 'silent', percent: null })
    expect(quiet.log.at(-1)).toBe('close nova-mi3')
  })
  it('finds nothing when the vendor collection is not there', async () => {
    const r = rig([NOVA_MEDIA], {})
    expect(await nova5Driver.read([NOVA_MEDIA], r.ctx)).toEqual([])
    expect(r.log).toEqual([])
  })
})

describe('Wraith W1 reader', () => {
  it('checks once that the mouse is a W1, keeps it open and passes on the status the mouse sends by itself', async () => {
    const dev = w1()
    // The report captured from the real mouse, on its way when the reader opens the collection.
    dev.inputs.push([0x09, 0x58, 0x05, 0x03, 0x20, 0x0f, 0x58, 0x26])
    const r = w1Rig([W1_CONFIG, W1], { 'w1-mi3': dev })
    // Just opened: nothing heard yet.
    expect(await r.driver.read([W1_CONFIG, W1], r.ctx)).toEqual([{ id: 'wraith-w1', name: 'Wraith W1', kind: 'mouse', link: '2.4 GHz receiver', state: 'silent', percent: null, charging: false }])
    await settle()
    expect(r.changes.n).toBe(1)
    expect(await r.driver.read([W1_CONFIG, W1], r.ctx)).toEqual([{ id: 'wraith-w1', name: 'Wraith W1', kind: 'mouse', link: '2.4 GHz receiver', state: 'on', percent: 88, charging: false }])
    // One question, at the start; the port stays open and nothing more is asked.
    expect(r.log).toEqual(['open w1-mi3', 'set 09 8f', 'get 09'])
  })

  it('says "changed" for a new level or charging state, not for the same status every six seconds', async () => {
    const dev = w1()
    const r = w1Rig([W1], { 'w1-mi3': dev })
    await r.driver.read([W1], r.ctx)
    for (const report of [[0x09, 0x58], [0x09, 0x58], [0x09, 0x58]]) {
      r.clock.t += 6000
      send(dev, report)
      await settle()
    }
    expect(r.changes.n).toBe(1)
    send(dev, [0x09, 0xd8])
    await settle()
    expect(r.changes.n).toBe(2)
    expect((await r.driver.read([W1], r.ctx))[0]).toMatchObject({ state: 'on', percent: 88, charging: true })
    send(dev, [0x09, 0x57])
    await settle()
    expect(r.changes.n).toBe(3)
    expect((await r.driver.read([W1], r.ctx))[0]).toMatchObject({ state: 'on', percent: 87, charging: false })
  })

  it('reports the mouse as quiet once nothing came for a while, and as back when it speaks again', async () => {
    const dev = w1()
    const r = w1Rig([W1], { 'w1-mi3': dev })
    await r.driver.read([W1], r.ctx)
    // The first question is over before the mouse speaks.
    await settle()
    send(dev, [0x09, 0x58])
    await settle()
    r.clock.t += W1_FRESH_MS
    expect((await r.driver.read([W1], r.ctx))[0]).toMatchObject({ state: 'on', percent: 88 })
    r.clock.t += 1
    expect((await r.driver.read([W1], r.ctx))[0]).toMatchObject({ state: 'silent', percent: null })
    // The same level again after the silence is news: the page must leave "quiet".
    send(dev, [0x09, 0x58])
    await settle()
    expect(r.changes.n).toBe(2)
    expect((await r.driver.read([W1], r.ctx))[0]).toMatchObject({ state: 'on', percent: 88 })
  })

  it('ignores reports that are not a status', async () => {
    const dev = w1()
    const r = w1Rig([W1], { 'w1-mi3': dev })
    await r.driver.read([W1], r.ctx)
    send(dev, [0x01, 0x58])
    send(dev, [0x09, 0x7f])
    await settle()
    expect(r.changes.n).toBe(0)
    expect((await r.driver.read([W1], r.ctx))[0]).toMatchObject({ state: 'silent' })
  })

  it("waits for the 8F echo when Wraith's own service is asking something else at the same moment", async () => {
    let gets = 0
    const dev: FakeDevice = { inputs: [], held: true, feature: (last) => (++gets < 3 ? [0x09, 0x86, 0x00, 0x01, 0, 0, 0, 0, 0] : w1Feature(last)) }
    const r = w1Rig([W1], { 'w1-mi3': dev })
    expect((await r.driver.read([W1], r.ctx))[0]).toMatchObject({ name: 'Wraith W1' })
    expect(r.log.filter((l) => l === 'get 09').length).toBe(3)
  })

  it("leaves another brand's mouse on the same USB ids alone after one question, until it is plugged in again", async () => {
    const other = (last: number[] | null): number[] => (last?.[1] === 0x8f ? [0x09, 0x8f, 0x03, 0x05, 0, 0, 0, 0, 0] : [0x09, 0, 0, 0, 0, 0, 0, 0, 0])
    const r = w1Rig([W1], { 'w1-mi3': { inputs: [[0x09, 0x58]], feature: other, held: true } })
    expect(await r.driver.read([W1], r.ctx)).toEqual([])
    expect(r.log).toEqual(['open w1-mi3', 'set 09 8f', 'get 09', 'close w1-mi3'])
    r.log.length = 0
    expect(await r.driver.read([W1], r.ctx)).toEqual([])
    expect(r.log).toEqual([])
    // Pulled out and plugged in again: it is asked once more.
    await r.driver.read([], r.ctx)
    await r.driver.read([W1], r.ctx)
    expect(r.log).toEqual(['open w1-mi3', 'set 09 8f', 'get 09', 'close w1-mi3'])
  })

  it('asks a device that did not answer the W1 question again at the next round (the mouse may be asleep)', async () => {
    const r = w1Rig([W1], { 'w1-mi3': { inputs: [], held: true } })
    expect(await r.driver.read([W1], r.ctx)).toEqual([])
    expect(r.log.at(-1)).toBe('close w1-mi3')
    r.log.length = 0
    await r.driver.read([W1], r.ctx)
    expect(r.log[0]).toBe('open w1-mi3')
  })

  it('asks a mouse that stays quiet the way its driver does, then leaves a sleeping one alone for five minutes', async () => {
    const dev = w1()
    const r = w1Rig([W1], { 'w1-mi3': dev })
    const opened = r.clock.t
    await r.driver.read([W1], r.ctx)
    await settle()
    // It got a moment to speak by itself first.
    expect(r.clock.t - opened).toBeGreaterThanOrEqual(W1_FIRST_WAIT_MS)
    expect(asks(r.log)).toEqual(['set 09 86 00', 'set 09 86 01', 'set 09 86 02', 'set 09 86 04', 'set 09 86 03'])
    r.log.length = 0
    r.clock.t += 60_000
    await r.driver.read([W1], r.ctx)
    await settle()
    expect(asks(r.log)).toEqual([])
    r.clock.t += W1_ASK_AGAIN_MS
    await r.driver.read([W1], r.ctx)
    await settle()
    expect(asks(r.log).length).toBe(5)
    expect(r.log.some((l) => l.startsWith('close'))).toBe(false)
  })

  it('does not ask a mouse that already spoke, and stops asking as soon as it answers', async () => {
    const chatty = w1()
    chatty.inputs.push([0x09, 0x58])
    const a = w1Rig([W1], { 'w1-mi3': chatty })
    await a.driver.read([W1], a.ctx)
    await settle()
    expect(asks(a.log)).toEqual([])

    const dev = w1()
    const b = w1Rig([W1], { 'w1-mi3': dev })
    const open = b.ctx.bus.open
    let sets = 0
    b.ctx.bus.open = (c) => {
      const port = open(c)
      return {
        ...port,
        setFeature: async (bytes) => {
          await port.setFeature(bytes)
          // The second question wakes it up.
          if (bytes[1] === 0x86 && ++sets === 2) send(dev, [0x09, 0x41])
        }
      }
    }
    await b.driver.read([W1], b.ctx)
    await settle()
    expect(asks(b.log)).toEqual(['set 09 86 00', 'set 09 86 01'])
    expect((await b.driver.read([W1], b.ctx))[0]).toMatchObject({ state: 'on', percent: 65 })
  })

  it('is one mouse when the cable and the receiver are both plugged in, read through whichever spoke last', async () => {
    const receiver = w1()
    const cable = w1()
    const r = w1Rig([W1, W1_CABLE], { 'w1-mi3': receiver, 'w1-cable-mi3': cable })
    await r.driver.read([W1, W1_CABLE], r.ctx)
    send(cable, [0x09, 0xb2])
    await settle()
    expect(await r.driver.read([W1, W1_CABLE], r.ctx)).toEqual([{ id: 'wraith-w1', name: 'Wraith W1', kind: 'mouse', link: 'USB cable', state: 'on', percent: 50, charging: true }])
    send(receiver, [0x09, 0x33])
    await settle()
    expect((await r.driver.read([W1, W1_CABLE], r.ctx))[0]).toMatchObject({ link: '2.4 GHz receiver', percent: 51, charging: false })
  })

  it('asks a quiet mouse on its cable every minute, so the level is seen rising while it charges', async () => {
    const cable = w1()
    const r = w1Rig([W1_CABLE], { 'w1-cable-mi3': cable })
    await r.driver.read([W1_CABLE], r.ctx)
    await settle()
    r.log.length = 0
    r.clock.t += W1_ASK_AGAIN_CABLE_MS
    expect((await r.driver.read([W1_CABLE], r.ctx))[0]).toMatchObject({ link: 'USB cable', state: 'silent' })
    await settle()
    expect(asks(r.log).length).toBe(5)
  })

  it('says "not charging any more" the moment the cable is pulled, before the mouse says anything on its receiver', async () => {
    const receiver = w1()
    const cable = w1()
    const r = w1Rig([W1, W1_CABLE], { 'w1-mi3': receiver, 'w1-cable-mi3': cable })
    await r.driver.read([W1, W1_CABLE], r.ctx)
    send(cable, [0x09, 0xb2])
    await settle()
    expect(r.changes.n).toBe(1)
    // The cable is pulled: the read that was waiting on it fails, which is news by itself.
    breakRead(cable)
    await settle()
    expect(r.changes.n).toBe(2)
    expect(r.log).toContain('close w1-cable-mi3')
    expect(await r.driver.read([W1], r.ctx)).toEqual([{ id: 'wraith-w1', name: 'Wraith W1', kind: 'mouse', link: '2.4 GHz receiver', state: 'on', percent: 50, charging: false }])
  })

  it('says the same when the round is what notices the cable is gone', async () => {
    const receiver = w1()
    const cable = w1()
    const r = w1Rig([W1, W1_CABLE], { 'w1-mi3': receiver, 'w1-cable-mi3': cable })
    await r.driver.read([W1, W1_CABLE], r.ctx)
    send(cable, [0x09, 0xe4])
    await settle()
    expect((await r.driver.read([W1], r.ctx))[0]).toMatchObject({ link: '2.4 GHz receiver', state: 'on', percent: 100, charging: false })
    expect(r.log).toContain('close w1-cable-mi3')
  })

  it('has nothing to say once everything of the mouse is unplugged', async () => {
    const dev = w1()
    const r = w1Rig([W1], { 'w1-mi3': dev })
    await r.driver.read([W1], r.ctx)
    send(dev, [0x09, 0x58])
    await settle()
    expect(await r.driver.read([], r.ctx)).toEqual([])
    expect(r.log.at(-1)).toBe('close w1-mi3')
    // Plugged in again: opened and checked again, and the old level is not shown as if it were new.
    r.log.length = 0
    expect((await r.driver.read([W1], r.ctx))[0]).toMatchObject({ state: 'silent', percent: null })
    expect(r.log.slice(0, 2)).toEqual(['open w1-mi3', 'set 09 8f'])
  })

  it('raises a read failure of a device that is still plugged in, once, and opens it again', async () => {
    const dev = w1()
    const r = w1Rig([W1], { 'w1-mi3': dev })
    await r.driver.read([W1], r.ctx)
    breakRead(dev)
    await settle()
    expect(r.changes.n).toBe(1)
    await expect(r.driver.read([W1], r.ctx)).rejects.toThrow(/Reading from the device failed/)
    // It was opened again in that same round.
    expect(r.log.filter((l) => l === 'open w1-mi3').length).toBe(2)
    expect((await r.driver.read([W1], r.ctx))[0]).toMatchObject({ state: 'silent' })
  })

  it('closes what it holds open when it is stopped', async () => {
    const r = w1Rig([W1, W1_CABLE], { 'w1-mi3': w1(), 'w1-cable-mi3': w1() })
    await r.driver.read([W1, W1_CABLE], r.ctx)
    r.driver.stop?.()
    await settle()
    expect(r.log.filter((l) => l.startsWith('close')).sort()).toEqual(['close w1-cable-mi3', 'close w1-mi3'])
    expect(r.changes.n).toBe(0)
  })
})

describe('One round over every reader', () => {
  const drivers = (): BatteryDriver[] => [nova5Driver, createW1Driver(() => undefined)]

  it('reads the devices that are plugged in', async () => {
    const r = rig([NOVA], { 'nova-mi3': { inputs: [[0x00, 0xb0, 0x03, 0x02, 0x50, 0x01]] } })
    const out = await readAllDevices(r.ctx, drivers())
    expect(out.problems).toEqual([])
    expect(out.readings).toEqual([{ id: 'arctis-nova-5', name: 'Arctis Nova 5', kind: 'headset', link: '2.4 GHz receiver', state: 'on', percent: 80, charging: true }])
  })
  it('reports a device that could not be asked and still reads the others', async () => {
    const dev = w1()
    dev.inputs.push([0x09, 0x58])
    const r = rig([NOVA, W1], { 'nova-mi3': { inputs: [], failOpen: true }, 'w1-mi3': dev })
    const all = drivers()
    await readAllDevices(r.ctx, all)
    await settle()
    const out = await readAllDevices(r.ctx, all)
    expect(out.problems).toEqual(['Arctis Nova 5 could not be asked: Windows refused to open the device'])
    expect(out.readings).toMatchObject([{ id: 'wraith-w1', state: 'on', percent: 88 }])
  })
  it('calls every reader at every round with only its own collections, also when it has none (so it can let go)', async () => {
    const seen: string[][] = []
    const spy = (vid: number, pid: number): BatteryDriver => ({
      id: 'spy',
      label: 'Spy',
      ids: [{ vid, pid }],
      read: (cols) => {
        seen.push(cols.map((c) => c.path))
        return Promise.resolve([])
      }
    })
    await readAllDevices(rig([NOVA, W1, W1_CONFIG], {}).ctx, [spy(0x093a, 0x522c), spy(0x1234, 0x5678)])
    expect(seen).toEqual([['w1-mi3', 'w1-mi2'], []])
  })
  it('has a mark of what is plugged in that changes when a cable is plugged in or pulled out', () => {
    const cols = [NOVA, W1]
    const r = rig(cols, {})
    const all = drivers()
    const before = presenceMark(r.ctx.bus, all)
    expect(presenceMark(r.ctx.bus, all)).toBe(before)
    cols.push(W1_CABLE)
    const plugged = presenceMark(r.ctx.bus, all)
    expect(plugged).not.toBe(before)
    cols.pop()
    expect(presenceMark(r.ctx.bus, all)).toBe(before)
  })
})
