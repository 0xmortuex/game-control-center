/**
 * The battery readers: one per device family. Each finds its device among the plugged-in HID collections and reads
 * the level with the read-only query the device's own driver uses. No setting is ever written.
 *
 *  - SteelSeries Arctis Nova 5 (receiver 1038:2232): asked at every round with the output report `00 B0`; the reply
 *    starts with `B0`. Protocol as documented by HeadsetControl (github.com/Sapd/HeadsetControl).
 *  - Wraith W1 / W1 Freestyle (receiver 093A:522C, cable 093A:622C): the mouse SENDS its status (input report 09),
 *    so its collections are kept open and listened to all the time; a change is passed on at once. Other mice share
 *    these USB ids, so the device-info query `09 8F` must name a W1 first. A mouse that stays quiet is asked with the
 *    read-only button query `09 86`, the way Wraith's driver does. Protocol as documented by HaloBattery
 *    (github.com/HeyOkay/HaloBattery, MIT) from Wraith's own driver.
 *
 * Both were checked on the real devices.
 */
// battery: begin
import { parseNova5Reply, parseW1Model, parseW1Status, W1_MODEL_COMMAND, W1_REPORT, W1_STATUS_COMMAND, type BatteryReading } from '../../shared/battery'
import type { HidBus, HidCollection, HidId, HidPort } from './hid'
import { t } from '../i18n'

export interface DriverContext {
  bus: HidBus
  sleep: (ms: number) => Promise<void>
  now: () => number
}

export interface BatteryDriver {
  id: string
  /** What the page calls it when it cannot be asked. */
  label: string
  ids: readonly HidId[]
  /** The devices found among `cols` (already narrowed to `ids`), each with what it answered. Raises on an I/O failure. */
  read(cols: readonly HidCollection[], ctx: DriverContext): Promise<BatteryReading[]>
  /** Close what the reader keeps open between rounds. */
  stop?(): void
}

// ---- SteelSeries Arctis Nova 5 --------------------------------------------------------------------------------

const NOVA5: HidId = { vid: 0x1038, pid: 0x2232 }
const NOVA5_REPLY_MS = 1000

export const nova5Driver: BatteryDriver = {
  id: 'arctis-nova-5',
  label: 'Arctis Nova 5',
  ids: [NOVA5],
  async read(cols, ctx) {
    // The status query goes to the vendor collection FFC0 on interface 3.
    const col = cols.find((c) => c.usagePage === 0xffc0 && c.iface === 3 && c.outLen >= 2 && c.inLen >= 6)
    if (!col) return []
    const base = { id: 'arctis-nova-5', name: 'Arctis Nova 5', kind: 'headset', link: '2.4 GHz receiver' } as const
    const port = ctx.bus.open(col)
    try {
      await port.write([0x00, 0xb0])
      const until = ctx.now() + NOVA5_REPLY_MS
      for (let left = NOVA5_REPLY_MS; left > 0; left = until - ctx.now()) {
        const r = await port.read(left)
        if (r === null) break
        // Byte 0 is the report id (0); other reports (volume, mute) are not the answer.
        const parsed = r[0] === 0x00 ? parseNova5Reply(r.subarray(1)) : null
        if (parsed) return [{ ...base, state: parsed.state, percent: parsed.percent, charging: parsed.charging }]
      }
      return [{ ...base, state: 'silent', percent: null, charging: false }]
    } finally {
      port.close()
    }
  }
}

// ---- Wraith W1 --------------------------------------------------------------------------------------------------

const W1_RECEIVER: HidId = { vid: 0x093a, pid: 0x522c }
const W1_CABLE: HidId = { vid: 0x093a, pid: 0x622c }
const W1_PAGE = 0xff05
const W1_MODEL_TRIES = 20
/** The read-only "which function has this button" queries, in the order Wraith's driver sends them. */
const W1_BUTTONS = [0, 1, 2, 4, 3] as const
const W1_AFTER_QUERY_MS = 400
/**
 * A status counts as "now" this long. Measured on a W1: one report every 6 seconds while it is being moved, whether
 * or not anything is asked, and none within seconds of lying still. After this the mouse is reported as quiet (the
 * page keeps it "on" for QUIET_GRACE_MS after its last level, see shared/battery.ts).
 */
export const W1_FRESH_MS = 20_000
/** One wait of the listener; it simply waits again. */
const W1_LISTEN_MS = 60_000
/** How often the listener looks whether a report came. A report every 6 seconds does not need more. */
const W1_LISTEN_POLL_MS = 200
/** A newly opened mouse gets this long to send its status by itself before it is asked. */
export const W1_FIRST_WAIT_MS = 1500
/** A mouse on its receiver that stays quiet is asleep or off: it is asked only this often. */
export const W1_ASK_AGAIN_MS = 5 * 60_000
/** On its cable the mouse has power, so a quiet one is asked more often (the level rises while it charges). */
export const W1_ASK_AGAIN_CABLE_MS = 60_000

interface W1Port {
  col: HidCollection
  link: string
  name: string
  port: HidPort
  /** False once the port is closed: the listener and a running question stop. */
  alive: boolean
  openedAt: number
  heardAt: number | null
  askedAt: number
  asking: boolean
}

/**
 * The W1's name; '' when the device answered and is another mouse; null when it did not answer the question at all
 * (asked again next time: the mouse may only be asleep).
 */
async function w1Model(port: HidPort, ctx: DriverContext): Promise<string | null> {
  await port.setFeature([W1_REPORT, W1_MODEL_COMMAND])
  for (let i = 0; i < W1_MODEL_TRIES; i++) {
    const r = await port.getFeature(W1_REPORT)
    // Wraith's own service may be asking something else at the same moment: only the 8F echo is the answer.
    if (r[1] === W1_MODEL_COMMAND) return parseW1Model(r) ?? ''
    await ctx.sleep(25)
  }
  return null
}

/**
 * The W1 reader. It keeps the mouse's collections open between rounds and listens; `onChange` is called when the
 * level or the charging state changed, or the mouse was unplugged, so the caller can run a round at once.
 */
export function createW1Driver(onChange: () => void): BatteryDriver {
  const ports = new Map<string, W1Port>()
  /** Collections that answered as another brand's mouse: left alone until they are unplugged. */
  const others = new Set<string>()
  /** A failure on a collection, raised at the next round if the device is still plugged in (else it was the unplugging). */
  const failures = new Map<string, Error>()
  let last: { percent: number; charging: boolean; at: number; path: string } | null = null

  const drop = (p: W1Port, now: number): void => {
    if (!p.alive) return
    p.alive = false
    p.port.close()
    ports.delete(p.col.path)
    if (last?.path !== p.col.path) return
    // The level came through what was just unplugged. A cable that is pulled means "not charging any more": the mouse
    // goes back to its receiver and may say nothing until it is moved, so that much is passed on now.
    const receiver = [...ports.values()].find((x) => x.col.pid === W1_RECEIVER.pid)
    last = p.col.pid === W1_CABLE.pid && receiver ? { percent: last.percent, charging: false, at: now, path: receiver.col.path } : null
  }

  const ask = async (p: W1Port, ctx: DriverContext): Promise<void> => {
    if (p.asking || !p.alive) return
    p.asking = true
    p.askedAt = ctx.now()
    const heardBefore = p.heardAt
    try {
      for (const button of W1_BUTTONS) {
        if (!p.alive || p.heardAt !== heardBefore) break
        await p.port.setFeature([W1_REPORT, W1_STATUS_COMMAND, button])
        await ctx.sleep(150)
        if (!p.alive) break
        await p.port.getFeature(W1_REPORT)
        await ctx.sleep(W1_AFTER_QUERY_MS)
      }
    } catch (err) {
      if (p.alive) failures.set(p.col.path, err as Error)
    } finally {
      p.asking = false
    }
  }

  const listen = async (p: W1Port, ctx: DriverContext): Promise<void> => {
    try {
      while (p.alive) {
        const r = await p.port.read(W1_LISTEN_MS, W1_LISTEN_POLL_MS)
        if (!p.alive) return
        const status = r === null ? null : parseW1Status(r)
        if (!status) continue
        const now = ctx.now()
        const changed = last === null || last.path !== p.col.path || last.percent !== status.percent || last.charging !== status.charging || now - last.at > W1_FRESH_MS
        p.heardAt = now
        last = { ...status, at: now, path: p.col.path }
        if (changed) onChange()
      }
    } catch (err) {
      // Usually the unplugging itself. If the device is still there at the next round, the failure is raised then.
      if (!p.alive) return
      failures.set(p.col.path, err as Error)
      drop(p, ctx.now())
      onChange()
    }
  }

  const firstQuestion = async (p: W1Port, ctx: DriverContext): Promise<void> => {
    await ctx.sleep(W1_FIRST_WAIT_MS)
    if (p.alive && p.heardAt === null) await ask(p, ctx)
  }

  return {
    id: 'wraith-w1',
    label: 'Wraith W1',
    ids: [W1_RECEIVER, W1_CABLE],
    async read(cols, ctx) {
      const now = ctx.now()
      const usable = cols.filter((c) => c.usagePage === W1_PAGE && c.featLen >= 9 && c.inLen >= 2)
      for (const p of [...ports.values()]) if (!usable.some((c) => c.path === p.col.path)) drop(p, now)
      for (const path of [...others]) if (!usable.some((c) => c.path === path)) others.delete(path)
      let failure: Error | null = null
      for (const [path, err] of [...failures]) {
        failures.delete(path)
        if (usable.some((c) => c.path === path)) failure ??= err
      }

      for (const col of usable) {
        if (ports.has(col.path) || others.has(col.path)) continue
        const port = ctx.bus.open(col)
        let name: string | null
        try {
          name = await w1Model(port, ctx)
        } catch (err) {
          port.close()
          throw err
        }
        if (name === null || name === '') {
          port.close()
          // "Not a W1" is remembered, so another brand's mouse is asked exactly once.
          if (name === '') others.add(col.path)
          continue
        }
        const p: W1Port = { col, link: col.pid === W1_CABLE.pid ? 'USB cable' : '2.4 GHz receiver', name, port, alive: true, openedAt: now, heardAt: null, askedAt: now, asking: false }
        ports.set(col.path, p)
        void listen(p, ctx)
        void firstQuestion(p, ctx)
      }
      if (failure) throw failure
      if (ports.size === 0) return []

      for (const p of ports.values()) {
        const every = p.col.pid === W1_CABLE.pid ? W1_ASK_AGAIN_CABLE_MS : W1_ASK_AGAIN_MS
        if (now - (p.heardAt ?? p.openedAt) >= every && now - p.askedAt >= every) void ask(p, ctx)
      }

      // The mouse on its cable and its receiver can both be plugged in: that is one mouse, read through whichever spoke last.
      const source = last ? ports.get(last.path) : undefined
      if (last && source && now - last.at <= W1_FRESH_MS) {
        return [{ id: 'wraith-w1', name: source.name, kind: 'mouse', link: source.link, state: 'on', percent: last.percent, charging: last.charging }]
      }
      const any = [...ports.values()].find((p) => p.col.pid === W1_CABLE.pid) ?? ([...ports.values()][0] as W1Port)
      return [{ id: 'wraith-w1', name: any.name, kind: 'mouse', link: any.link, state: 'silent', percent: null, charging: false }]
    },
    stop() {
      for (const p of [...ports.values()]) {
        p.alive = false
        p.port.close()
      }
      ports.clear()
      last = null
    }
  }
}

/** Every reader. `onChange` is called when a device that is listened to reports a change between two rounds. */
export function createBatteryDrivers(onChange: () => void): BatteryDriver[] {
  return [nova5Driver, createW1Driver(onChange)]
}

export interface RoundResult {
  readings: BatteryReading[]
  /** One sentence per device family that could not be asked. */
  problems: string[]
}

/** Ask every known device family once. A failure of one does not stop the others; it is reported in `problems`. */
export async function readAllDevices(ctx: DriverContext, drivers: readonly BatteryDriver[]): Promise<RoundResult> {
  const cols = ctx.bus.list(drivers.flatMap((d) => d.ids))
  const readings: BatteryReading[] = []
  const problems: string[] = []
  for (const d of drivers) {
    // A reader that keeps a device open must also hear that it is gone, so every reader is called at every round.
    const own = cols.filter((c) => d.ids.some((i) => i.vid === c.vid && i.pid === c.pid))
    try {
      readings.push(...(await d.read(own, ctx)))
    } catch (err) {
      problems.push(t('battery.problemAsk', { device: d.label, error: (err as Error).message }))
    }
  }
  return { readings, problems }
}

/** A cheap "what is plugged in" mark: it changes when one of the readers' devices is plugged in or pulled out. */
export function presenceMark(bus: HidBus, drivers: readonly BatteryDriver[]): string {
  return bus
    .list(drivers.flatMap((d) => d.ids))
    .map((c) => c.path)
    .sort()
    .join('|')
}
// battery: end
