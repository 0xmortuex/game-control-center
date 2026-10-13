import { describe, expect, it } from 'vitest'
import { GAME_INTERVAL_MS, PAGE_INTERVAL_MS, QualityMonitor, type MonitorTarget } from '../src/main/netq/monitor'
import type { Scheduler } from '../src/main/processes/watcher'

class FakeScheduler implements Scheduler {
  active = new Map<number, { fn: () => void; ms: number }>()
  private next = 1
  setInterval(fn: () => void, ms: number): unknown {
    const h = this.next++
    this.active.set(h, { fn, ms })
    return h
  }
  clearInterval(h: unknown): void {
    this.active.delete(h as number)
  }
  get count(): number {
    return this.active.size
  }
}

const target = (id: string, host = '127.0.0.1'): MonitorTarget => ({ id, label: id, host, method: 'tcp', port: 9, source: 'custom', gameName: null })

function make(answers: (t: MonitorTarget, n: number) => Promise<number | null> | number | null, extra: { maxSamples?: number } = {}) {
  const scheduler = new FakeScheduler()
  const calls: string[] = []
  let n = 0
  const m = new QualityMonitor({
    scheduler,
    now: () => 1000,
    maxSamples: extra.maxSamples,
    probe: async (t) => {
      calls.push(t.id)
      return answers(t, n++)
    }
  })
  return { m, scheduler, calls }
}

describe('QualityMonitor demand', () => {
  it('has no timer until someone asks, and none after they stop', () => {
    const { m, scheduler } = make(() => 5)
    m.setTargets([target('a')])
    expect(scheduler.count).toBe(0)
    expect(m.isRunning()).toBe(false)
    m.setDemand({ page: true, game: false })
    expect(scheduler.count).toBe(1)
    expect([...scheduler.active.values()][0]?.ms).toBe(PAGE_INTERVAL_MS)
    expect(m.reason()).toBe('page')
    m.setDemand({ page: false, game: false })
    expect(scheduler.count).toBe(0)
    expect(m.reason()).toBeNull()
  })

  it('uses the slower interval for game-only demand and switches when the page opens', () => {
    const { m, scheduler } = make(() => 5)
    m.setTargets([target('a')])
    m.setDemand({ page: false, game: true })
    expect([...scheduler.active.values()].map((x) => x.ms)).toEqual([GAME_INTERVAL_MS])
    expect(m.reason()).toBe('game')
    m.setDemand({ page: true, game: true })
    expect(scheduler.count).toBe(1)
    expect([...scheduler.active.values()].map((x) => x.ms)).toEqual([PAGE_INTERVAL_MS])
    m.setDemand({ page: false, game: true }) // page left, game still running
    expect(scheduler.count).toBe(1)
    expect(m.reason()).toBe('game')
  })

  it('never leaves two timers when demand is set repeatedly', () => {
    const { m, scheduler } = make(() => 5)
    m.setTargets([target('a')])
    for (let i = 0; i < 5; i++) m.setDemand({ page: true, game: false })
    expect(scheduler.count).toBe(1)
  })

  it('dispose stops the timer, and twice is fine', () => {
    const { m, scheduler } = make(() => 5)
    m.setTargets([target('a')])
    m.setDemand({ page: true, game: true })
    m.dispose()
    m.dispose()
    expect(scheduler.count).toBe(0)
    expect(m.isRunning()).toBe(false)
  })
})

describe('QualityMonitor samples', () => {
  it('records answers and lost samples and reports stats and a verdict', async () => {
    const seq = [10, 12, null, 11]
    const { m } = make((_t, n) => (n < seq.length ? (seq[n] as number | null) : 10))
    m.setTargets([target('a')])
    for (let i = 0; i < 4; i++) await m.tick()
    const d = m.data()[0]
    expect(d?.samples.map((s) => s.ms)).toEqual([10, 12, null, 11])
    expect(d?.stats.lossPercent).toBe(25)
    expect(d?.verdict.kind).toBe('unknown') // too few samples
    expect(d?.error).toBeNull()
  })

  it('keeps memory bounded: only the newest samples stay', async () => {
    const { m } = make((_t, n) => n, { maxSamples: 5 })
    m.setTargets([target('a')])
    for (let i = 0; i < 40; i++) await m.tick()
    expect(m.data()[0]?.samples.map((s) => s.ms)).toEqual([35, 36, 37, 38, 39])
  })

  it('drops the buffers of targets that were removed', async () => {
    const { m } = make(() => 1)
    m.setTargets([target('a'), target('b')])
    await m.tick()
    m.setTargets([target('b')])
    expect(m.data().map((d) => d.id)).toEqual(['b'])
    m.setTargets([target('a'), target('b')])
    expect(m.data().find((d) => d.id === 'a')?.samples).toEqual([])
  })

  it('shows a probe that could not run as an error, not as loss, and clears it on the next answer', async () => {
    let fail = true
    const { m } = make(() => {
      if (fail) throw new Error('Connection refused: nothing is listening on 127.0.0.1:9.')
      return 3
    })
    m.setTargets([target('a')])
    await m.tick()
    expect(m.data()[0]?.samples).toEqual([])
    expect(m.data()[0]?.error).toMatch(/nothing is listening/)
    fail = false
    await m.tick()
    expect(m.data()[0]?.error).toBeNull()
    expect(m.data()[0]?.samples.map((s) => s.ms)).toEqual([3])
  })

  it('does not stack probes: a target still waiting is skipped', async () => {
    let release: (v: number) => void = () => undefined
    const { m, calls } = make(() => new Promise<number>((r) => (release = r)))
    m.setTargets([target('a')])
    const first = m.tick()
    await m.tick() // returns at once: 'a' is in flight
    expect(calls).toEqual(['a'])
    release(7)
    await first
    expect(m.data()[0]?.samples.map((s) => s.ms)).toEqual([7])
  })

  it('throws instead of silently holding too many targets', () => {
    const { m } = make(() => 1)
    const many = Array.from({ length: 40 }, (_, i) => target(`t${i}`))
    expect(() => m.setTargets(many)).toThrow(/at most/)
  })

  it('ignores an answer for a target that was removed while it waited', async () => {
    let release: (v: number) => void = () => undefined
    const { m } = make(() => new Promise<number>((r) => (release = r)))
    m.setTargets([target('a')])
    const p = m.tick()
    m.setTargets([])
    release(9)
    await p
    expect(m.data()).toEqual([])
    m.setTargets([target('a')])
    expect(m.data()[0]?.samples).toEqual([])
  })
})
