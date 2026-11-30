/* eslint-disable @typescript-eslint/no-non-null-assertion -- test file: values are known to exist */
/** Pre-game forecast: each risk on and off, thin history, ordering, one report per cause, wording. */
import { describe, expect, it } from 'vitest'
import { composeForecast, culpritRecord, type ForecastInput, type ForecastItem } from '../src/shared/forecast'
import type { HealthItem } from '../src/shared/health'
import type { JournalEntry } from '../src/shared/restore'
import type { SessionRecord } from '../src/shared/sessions'
import type { WifiSnapshot } from '../src/shared/wifi'
import type { GateGameRow, DriverRow } from '../src/shared/acgate'
import type { ChangeFact } from '../src/shared/regression'
import { ForecastService } from '../src/main/forecast/service'
import { i18nFor } from '../src/shared/i18n'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const NOW = new Date('2026-10-15T12:00:00.000Z')

interface SOpts {
  daysAgo: number
  driver?: string
  os?: string
  throttle?: { share: number; dominant: 'thermal' | 'power-limit' | null }
  suspects?: string[]
  noFrames?: boolean
  minutes?: number
  clockWarning?: boolean
}
let seq = 0
function sess(o: SOpts): SessionRecord {
  const start = NOW.getTime() - o.daysAgo * DAY
  const dur = (o.minutes ?? 60) * MIN
  const incidents = o.suspects
    ? [
        {
          id: `i-${seq}`,
          at: new Date(start).toISOString(),
          kind: 'frametime',
          value: 80,
          normal: 16,
          seconds: 1,
          verdict: 'probable',
          headline: 'x',
          details: [],
          causes: [],
          suspects: o.suspects.map((name) => ({ name, what: 'cpu', share: 30 })),
          suggestion: null,
          timeline: { startOffset: 0, frametimeMs: [], fps: [], pingMs: [], cpu: [], gpu: [], disk: [] }
        }
      ]
    : undefined
  const rec = {
    id: `s-${seq++}`,
    gameId: 'cs2',
    gameName: 'Counter-Strike 2',
    exe: 'cs2.exe',
    startedAt: new Date(start).toISOString(),
    endedAt: new Date(start + dur).toISOString(),
    durationMs: dur,
    applied: { bypass: null, boost: false, gamma: null, crosshair: false, overlay: false },
    restore: 'clean',
    endReason: 'game-exited',
    problems: [],
    notes: [],
    clockWarning: o.clockWarning ?? false,
    summary: o.noFrames
      ? null
      : {
          frames: 100000,
          avgFps: 100,
          low1Fps: 60,
          low01Fps: null,
          spikes: 1,
          maxFrametimeMs: 40,
          avgCpuLoad: null,
          avgGpuLoad: null,
          ...(o.throttle
            ? {
                throttle: {
                  v: 1,
                  playSec: 600,
                  throttledSec: Math.round(600 * o.throttle.share),
                  share: o.throttle.share,
                  bySec: { thermal: 0, powerLimit: 0, powerMode: 0, unknown: 0, driverManaged: 0, powerSaving: 0 },
                  unreadSec: 0,
                  dominant: o.throttle.dominant,
                  worst: null
                }
              }
            : {})
        },
    ...(incidents ? { incidents } : {}),
    context: { ...(o.driver ? { gpuDriver: o.driver } : {}), ...(o.os ? { osBuild: o.os } : {}) }
  }
  return rec as unknown as SessionRecord
}

function many(n: number, o: Omit<SOpts, 'daysAgo'> = {}): SessionRecord[] {
  return Array.from({ length: n }, (_, k) => sess({ daysAgo: n - k + 1, driver: '32.0.1', os: '10.0.26100', ...o }))
}

function base(over: Partial<ForecastInput> = {}): ForecastInput {
  return {
    i18n: i18nFor('en'),
    gameId: 'cs2',
    gameName: 'Counter-Strike 2',
    now: NOW,
    sessions: many(6),
    currentDriver: '32.0.1',
    currentOsBuild: '10.0.26100',
    health: { at: NOW.toISOString(), items: [spaceItem('D', 'ok')] },
    gameDrive: 'D',
    gameDrives: ['D'],
    runningPrograms: ['explorer.exe'],
    memory: { freeBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
    journal: [],
    gameRunning: false,
    regression: { points: [] } as never,
    changes: [],
    wifi: { state: 'wired', headline: 'Wired', detail: '', recommendations: [] } as unknown as WifiSnapshot,
    anticheat: null,
    ...over
  }
}

function spaceItem(letter: string, verdict: HealthItem['verdict']): HealthItem {
  return {
    id: `space-${letter}`,
    group: 'space',
    title: `Free space on ${letter}:`,
    verdict,
    reading: `${letter}: has 4 GB free of 500 GB (1%).`,
    meaning: 'Games load and patch slowly on a nearly full drive.',
    todo: 'Free up space.',
    needsAdmin: false
  }
}

function tempItem(verdict: HealthItem['verdict']): HealthItem {
  return { id: 'temperature', group: 'temperature', title: 'Board temperature', verdict, reading: 'Board sensor 88 C.', meaning: 'Hot.', todo: null, needsAdmin: false }
}

function journalEntry(over: Partial<JournalEntry> = {}): JournalEntry {
  return {
    id: 'j1',
    at: '2026-10-12T20:00:00.000Z',
    source: 'boost',
    what: 'Raised the game priority',
    target: 'cs2.exe',
    before: 'normal',
    after: 'high',
    reversible: 'yes',
    persistent: false,
    status: 'applied',
    ...over
  } as JournalEntry
}

const byCause = (f: { items: ForecastItem[] }, cause: string): ForecastItem | undefined => f.items.find((x) => x.cause === cause && x.level !== 'fine')
const fineCause = (f: { items: ForecastItem[] }, cause: string): boolean => f.items.some((x) => x.cause === cause && x.level === 'fine')

describe('forecast: quiet PC', () => {
  it('says likely fine and lists what was checked', () => {
    const f = composeForecast(base())
    expect(f.worst).toBe('fine')
    expect(f.headline).toBe('Likely fine')
    expect(f.items.every((x) => x.level === 'fine')).toBe(true)
    expect(fineCause(f, 'space')).toBe(true)
    expect(fineCause(f, 'driver')).toBe(true)
    expect(f.thin).toBe(false)
    expect(f.thinNote).toBeNull()
  })

  it('has no number that predicts frame rate', () => {
    const f = JSON.stringify(composeForecast(base({ health: { at: NOW.toISOString(), items: [spaceItem('D', 'act')] } })))
    expect(f).not.toMatch(/predict|expected fps|will run at/i)
    expect(Object.keys(composeForecast(base()))).not.toContain('score')
  })
})

describe('forecast: each risk on and off', () => {
  it('free space: act is fix, watch is watch, ok is fine, other drive is ignored', () => {
    expect(byCause(composeForecast(base({ health: { at: 'x', items: [spaceItem('D', 'act')] } })), 'space')?.level).toBe('fix')
    expect(byCause(composeForecast(base({ health: { at: 'x', items: [spaceItem('D', 'watch')] } })), 'space')?.level).toBe('watch')
    expect(byCause(composeForecast(base({ health: { at: 'x', items: [spaceItem('D', 'ok'), spaceItem('C', 'act')] } })), 'space')).toBeUndefined()
    const sp = byCause(composeForecast(base({ health: { at: 'x', items: [spaceItem('D', 'act')] } })), 'space')!
    expect(sp.title).toContain('D:')
    expect(sp.evidence[0]).toContain('4 GB free')
    expect(sp.link).toEqual({ label: 'Free up space in Tools', page: 'tools', withGame: false })
  })

  it('free space: when the game drive is unknown, a full drive that holds games counts and says so', () => {
    const f = composeForecast(base({ gameDrive: null, gameDrives: ['E'], health: { at: 'x', items: [spaceItem('E', 'act'), spaceItem('C', 'act')] } }))
    expect(byCause(f, 'space')?.title).toContain('a drive that holds your games')
    expect(byCause(f, 'space')?.evidence.join(' ')).toContain('E:')
    expect(byCause(f, 'space')?.evidence.join(' ')).not.toContain('C:')
  })

  it('graphics driver changed since the last session', () => {
    const f = composeForecast(base({ currentDriver: '32.0.2' }))
    const it = byCause(f, 'driver')!
    expect(it.level).toBe('watch')
    expect(it.evidence[0]).toContain('32.0.1')
    expect(it.evidence[0]).toContain('32.0.2')
    expect(it.link?.page).toBe('sessions')
    expect(it.link?.withGame).toBe(true)
    expect(fineCause(f, 'driver')).toBe(false)
  })

  it('driver: the Black Box saw an update after the last session, even when the start facts match', () => {
    const fact: ChangeFact = { at: new Date(NOW.getTime() - 0.5 * DAY).toISOString(), kind: 'driver', text: 'Graphics driver 32.0.1 -> 32.0.2', source: 'black-box' }
    const f = composeForecast(base({ changes: [fact] }))
    expect(byCause(f, 'driver')?.evidence[0]).toContain('32.0.2')
  })

  it('driver: an old Black Box update before the last session is not a risk', () => {
    const fact: ChangeFact = { at: new Date(NOW.getTime() - 20 * DAY).toISOString(), kind: 'driver', text: 'old', source: 'black-box' }
    expect(byCause(composeForecast(base({ changes: [fact] })), 'driver')).toBeUndefined()
  })

  it('driver: reuses the regression finder sentence and the GPU reset reading, once', () => {
    const regression = {
      points: [{ overall: 'worse', facts: [{ kind: 'driver' }], sentence: 'Play got worse around the driver change on 2026-08-01.' }]
    } as never
    const f = composeForecast(
      base({
        currentDriver: '32.0.2',
        regression,
        health: { at: 'x', items: [spaceItem('D', 'ok'), { id: 'gpu-resets', group: 'gpu', title: 'Graphics driver resets', verdict: 'watch', reading: '3 in 30 days', meaning: '', todo: null, needsAdmin: false }] }
      })
    )
    const drivers = f.items.filter((x) => x.cause === 'driver')
    expect(drivers).toHaveLength(1)
    expect(drivers[0]!.evidence.join('\n')).toContain('Play got worse around the driver change')
    expect(drivers[0]!.evidence.join('\n')).toContain('3 in 30 days')
  })

  it('windows build changed', () => {
    const f = composeForecast(base({ currentOsBuild: '10.0.26200' }))
    expect(byCause(f, 'windows')?.level).toBe('watch')
    expect(byCause(f, 'driver')).toBeUndefined()
  })

  it('heat: two of the last five sessions held back by heat', () => {
    const s = [...many(3), sess({ daysAgo: 2, driver: '32.0.1', os: '10.0.26100', throttle: { share: 0.4, dominant: 'thermal' } }), sess({ daysAgo: 1, driver: '32.0.1', os: '10.0.26100', throttle: { share: 0.3, dominant: 'thermal' } })]
    const it = byCause(composeForecast(base({ sessions: s })), 'heat')!
    expect(it.level).toBe('watch')
    expect(it.evidence[0]).toContain('2 of your last 5')
    expect(it.evidence[1]).toContain('Clocks were held back')
  })

  it('heat: one hot session is not enough; small shares are ignored', () => {
    const one = [...many(4), sess({ daysAgo: 1, driver: '32.0.1', os: '10.0.26100', throttle: { share: 0.5, dominant: 'thermal' } })]
    expect(byCause(composeForecast(base({ sessions: one })), 'heat')).toBeUndefined()
    const small = many(5, { throttle: { share: 0.1, dominant: 'thermal' } })
    expect(byCause(composeForecast(base({ sessions: small })), 'heat')).toBeUndefined()
  })

  it('heat: a hot board temperature merges with throttle history into one item, fix when act', () => {
    const s = many(5, { throttle: { share: 0.4, dominant: 'thermal' } })
    const f = composeForecast(base({ sessions: s, health: { at: 'x', items: [spaceItem('D', 'ok'), tempItem('act')] } }))
    const heat = f.items.filter((x) => x.cause === 'heat')
    expect(heat).toHaveLength(1)
    expect(heat[0]!.level).toBe('fix')
    expect(heat[0]!.evidence.join('\n')).toContain('Board sensor 88 C.')
    expect(heat[0]!.evidence.join('\n')).toContain('of your last 5')
  })

  it('background: a program that slowed this game before and is running now', () => {
    const s = [...many(3), ...many(3, { suspects: ['chrome.exe'] }).map((x, k) => ({ ...x, id: `c${k}` }))]
    const f = composeForecast(base({ sessions: s, runningPrograms: ['Chrome.exe', 'explorer.exe'] }))
    const it = byCause(f, 'background')!
    expect(it.title).toContain('chrome.exe')
    expect(it.level).toBe('fix') // 3 of 3 sessions with lag
    expect(it.link).toEqual({ label: 'Close it automatically in the boost', page: 'boost', withGame: true })
    // not running: nothing
    expect(byCause(composeForecast(base({ sessions: s, runningPrograms: ['explorer.exe'] })), 'background')).toBeUndefined()
  })

  it('background: named in only one session is not enough; two is a watch when it is a minority', () => {
    const one = [...many(5), ...many(1, { suspects: ['chrome.exe'] })]
    expect(byCause(composeForecast(base({ sessions: one, runningPrograms: ['chrome.exe'] })), 'background')).toBeUndefined()
    const two = [...many(5), ...many(2, { suspects: ['chrome.exe'] }), ...many(3, { suspects: ['other.exe'] })]
    const it = byCause(composeForecast(base({ sessions: two, runningPrograms: ['chrome.exe'] })), 'background')!
    expect(it.level).toBe('watch')
  })

  it('culprit record counts a program once per session', () => {
    const s = sess({ daysAgo: 1, suspects: ['a.exe', 'a.exe'] })
    expect(culpritRecord([s]).get('a.exe')?.sessions).toBe(1)
  })

  it('memory: little free memory right now', () => {
    const it = byCause(composeForecast(base({ memory: { freeBytes: 1 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 } })), 'memory')!
    expect(it.level).toBe('watch')
    expect(it.evidence[0]).toContain('1.0 GB free of 16.0 GB')
  })

  it('journal: leftovers are fix; persistent entries and restored ones are not; a running game is not asked', () => {
    const f = composeForecast(base({ journal: [journalEntry(), journalEntry({ id: 'j2', persistent: true, status: 'persistent' }), journalEntry({ id: 'j3', status: 'restored' })] }))
    const it = byCause(f, 'journal')!
    expect(it.level).toBe('fix')
    expect(it.text).toContain('1 change')
    expect(it.evidence[0]).toContain('Raised the game priority')
    expect(it.link?.page).toBe('doctor')
    expect(byCause(composeForecast(base({ journal: [journalEntry()], gameRunning: true })), 'journal')).toBeUndefined()
    expect(byCause(composeForecast(base({ journal: [journalEntry({ status: 'failed', failedAt: 'restore' })] })), 'journal')?.text).toContain('putting back failed')
  })

  it('wifi: weak signal is a watch with the shield wording; wired is fine; not measured is not checked', () => {
    const w = (over: Partial<WifiSnapshot>): WifiSnapshot =>
      ({
        state: 'connected',
        headline: 'Connected',
        detail: '',
        measuring: true,
        current: { at: 1, ssidMask: 'a', bssidMask: 'b', band: '5', channel: 36, radio: null, signalPercent: 30, rxMbps: 100, txMbps: 100 },
        rssiDbm: -85,
        correlation: { status: 'no-spikes', readings: 30, spikes: 0, causes: [], text: '' },
        recommendations: [{ id: 'signal', text: 'The signal is weak or unstable.', link: 'quality' }],
        ...over
      }) as WifiSnapshot
    const it = byCause(composeForecast(base({ wifi: w({}) })), 'wifi')!
    expect(it.level).toBe('watch')
    expect(it.evidence.join('\n')).toContain('The signal is weak or unstable.')
    expect(it.link?.page).toBe('network')
    expect(fineCause(composeForecast(base({ wifi: w({ state: 'wired', recommendations: [] }) })), 'wifi')).toBe(true)
    const nc = composeForecast(base({ wifi: w({ state: 'waiting', recommendations: [] }) }))
    expect(nc.notChecked.join(' ')).toContain('Wi-Fi')
    expect(byCause(nc, 'wifi')).toBeUndefined()
    expect(fineCause(nc, 'wifi')).toBe(false)
  })

  it('anti-cheat: only for kernel anti-cheat games; a risky feature or a flagged driver is a watch', () => {
    const row = (over: Partial<GateGameRow>): GateGameRow => ({ gameName: 'g', anticheat: 'Vanguard, kernel-level', kernel: true, mode: 'warn', stopBypass: false, risky: [], ...over })
    const drv: DriverRow = { id: 'rtcore', label: 'RTCore driver', state: 'found', detail: 'driver RTCore64 (running)', why: '', affects: '', gccText: '', source: '', reviewed: '', attention: true }
    expect(byCause(composeForecast(base({ anticheat: { row: row({}), scan: [] } })), 'anticheat')).toBeUndefined()
    const a = byCause(composeForecast(base({ anticheat: { row: row({}), scan: [drv] } })), 'anticheat')!
    expect(a.level).toBe('watch')
    expect(a.evidence.join('\n')).toContain('RTCore driver: driver RTCore64 (running)')
    expect(byCause(composeForecast(base({ anticheat: { row: row({ risky: ['overlay'] }), scan: [] } })), 'anticheat')?.evidence.join('\n')).toContain('overlay')
    expect(byCause(composeForecast(base({ anticheat: { row: row({ kernel: false, risky: ['overlay'] }), scan: [drv] } })), 'anticheat')).toBeUndefined()
    // a block-mode game skips risky features itself: that is not a risk to report
    expect(byCause(composeForecast(base({ anticheat: { row: row({ mode: 'block', risky: ['overlay'] }), scan: [] } })), 'anticheat')).toBeUndefined()
    expect(composeForecast(base({ anticheat: { row: row({}), scan: null } })).notChecked.join(' ')).toContain('anti-cheat driver scan')
  })

  it('baseline: no frame data lately, or a very old last session', () => {
    expect(byCause(composeForecast(base({ sessions: many(5, { noFrames: true }) })), 'baseline')?.evidence[0]).toContain('None of the last 5 sessions has frame data')
    const old = Array.from({ length: 4 }, (_, k) => sess({ daysAgo: 200 + k, driver: '32.0.1', os: '10.0.26100' }))
    expect(byCause(composeForecast(base({ sessions: old })), 'baseline')?.evidence[0]).toContain('days ago')
    expect(byCause(composeForecast(base()), 'baseline')).toBeUndefined()
  })
})

describe('forecast: thin history', () => {
  it('fewer than three sessions: honest note, only current-state items', () => {
    const s = [sess({ daysAgo: 3, driver: '32.0.1', os: '10.0.26100', throttle: { share: 0.5, dominant: 'thermal' }, suspects: ['chrome.exe'] }), sess({ daysAgo: 2, driver: '32.0.1', throttle: { share: 0.5, dominant: 'thermal' }, suspects: ['chrome.exe'] })]
    const f = composeForecast(
      base({
        sessions: s,
        currentDriver: '32.0.9',
        currentOsBuild: '10.0.99999',
        runningPrograms: ['chrome.exe'],
        health: { at: 'x', items: [spaceItem('D', 'act')] },
        journal: [journalEntry()],
        memory: { freeBytes: 1024 ** 3, totalBytes: 16 * 1024 ** 3 }
      })
    )
    expect(f.thin).toBe(true)
    expect(f.sessions).toBe(2)
    expect(f.thinNote).toContain('Not enough history yet')
    expect(f.thinNote).toContain('2 sessions of Counter-Strike 2')
    const causes = f.items.filter((x) => x.level !== 'fine').map((x) => x.cause)
    expect(causes).toEqual(['journal', 'space', 'memory'])
    expect(causes).not.toContain('driver')
    expect(causes).not.toContain('heat')
    expect(causes).not.toContain('background')
    expect(causes).not.toContain('baseline')
  })

  it('no sessions at all says so', () => {
    const f = composeForecast(base({ sessions: [] }))
    expect(f.thinNote).toContain('no session of Counter-Strike 2')
  })

  it('short sessions and clock-warning sessions do not count toward the three', () => {
    const f = composeForecast(base({ sessions: [...many(2), sess({ daysAgo: 1, minutes: 2 }), sess({ daysAgo: 1, clockWarning: true })] }))
    expect(f.sessions).toBe(2)
    expect(f.thin).toBe(true)
  })

  it("other games' sessions are ignored", () => {
    const other = many(5).map((s) => ({ ...s, gameId: 'valorant' }))
    expect(composeForecast(base({ sessions: other })).thin).toBe(true)
  })
})

describe('forecast: order, no double reporting, not checked', () => {
  it('lists fix, then watch, then fine, and each cause at most once', () => {
    const s = [...many(3), ...many(3, { suspects: ['chrome.exe'], throttle: { share: 0.4, dominant: 'thermal' } })]
    const f = composeForecast(
      base({
        sessions: s,
        currentDriver: '32.0.2',
        currentOsBuild: '10.0.26200',
        runningPrograms: ['chrome.exe'],
        journal: [journalEntry()],
        health: { at: 'x', items: [spaceItem('D', 'act'), tempItem('watch')] },
        memory: { freeBytes: 512 * 1024 ** 2, totalBytes: 16 * 1024 ** 3 }
      })
    )
    const rank = { fix: 0, watch: 1, fine: 2 } as const
    const levels = f.items.map((x) => rank[x.level])
    expect([...levels].sort()).toEqual(levels)
    const firstWatch = f.items.findIndex((x) => x.level === 'watch')
    expect(f.items.slice(0, firstWatch).map((x) => x.cause)).toEqual(['journal', 'space', 'background'])
    const keys = f.items.filter((x) => x.level !== 'fine').map((x) => `${x.cause}:${x.title}`)
    expect(new Set(keys).size).toBe(keys.length)
    expect(f.items.filter((x) => x.cause === 'heat')).toHaveLength(1)
    expect(f.worst).toBe('fix')
    expect(f.headline).toMatch(/^3 things to fix before playing, \d+ to watch$/)
  })

  it('a cause that is a risk is never also listed as fine', () => {
    const f = composeForecast(base({ health: { at: 'x', items: [spaceItem('D', 'act')] }, currentDriver: '32.0.2', journal: [journalEntry()] }))
    for (const c of ['space', 'driver', 'journal']) {
      expect(f.items.filter((x) => x.cause === c).map((x) => x.level)).not.toContain('fine')
    }
  })

  it('unread sources are listed as not checked, never as fine', () => {
    const f = composeForecast(base({ health: null, runningPrograms: null, memory: null, currentDriver: null }))
    expect(f.notChecked.join('\n')).toContain('Drive health and free space have not been read yet')
    expect(f.notChecked.join('\n')).toContain('running programs could not be read')
    expect(f.notChecked.join('\n')).toContain('Free memory could not be read')
    expect(f.notChecked.join('\n')).toContain('graphics driver version could not be read')
    expect(fineCause(f, 'space')).toBe(false)
    expect(fineCause(f, 'memory')).toBe(false)
    expect(fineCause(f, 'driver')).toBe(false)
    expect(f.headline).toBe('Nothing found; some things could not be checked')
  })

  it('every link goes to an existing page and nothing is automatic', () => {
    const pages = new Set(['doctor', 'tools', 'sessions', 'boost', 'network', 'games', 'overlay'])
    const f = composeForecast(
      base({
        sessions: [...many(3), ...many(3, { suspects: ['chrome.exe'], throttle: { share: 0.4, dominant: 'thermal' } })],
        currentDriver: '32.0.2',
        runningPrograms: ['chrome.exe'],
        journal: [journalEntry()],
        health: { at: 'x', items: [spaceItem('D', 'act')] }
      })
    )
    for (const it of f.items) if (it.link) expect(pages.has(it.link.page)).toBe(true)
    expect(JSON.stringify(f)).not.toMatch(/"(run|apply|invoke)"/)
  })
})

describe('forecast service: cached reads', () => {
  it('makes one live read set per minute across games and one scan; caches the forecast', async () => {
    let now = NOW.getTime()
    let live = 0
    let scan = 0
    const svc = new ForecastService({
      now: () => new Date(now),
      game: (id) => ({ id, name: id }),
      stored: (id) => ({
        sessions: many(4).map((s) => ({ ...s, gameId: id })),
        currentDriver: '32.0.1',
        currentOsBuild: '10.0.26100',
        health: null,
        gameDrive: null,
        gameDrives: [],
        journal: [],
        gameRunning: false,
        regression: null,
        changes: [],
        wifi: null,
        anticheat: { row: { gameName: id, anticheat: 'EAC', kernel: true, mode: 'warn', stopBypass: false, risky: [] } }
      }),
      live: () => {
        live++
        return Promise.resolve({ runningPrograms: [], memory: null })
      },
      scan: () => {
        scan++
        return Promise.resolve([])
      },
      log: () => undefined
    })
    await Promise.all([svc.get('a'), svc.get('b')])
    await svc.get('a')
    expect(live).toBe(1)
    expect(scan).toBe(1)
    now += 61_000
    await svc.get('a')
    expect(live).toBe(2)
  })

  it('a game that is gone raises', async () => {
    const svc = new ForecastService({
      now: () => NOW,
      game: () => undefined,
      stored: () => {
        throw new Error('no')
      },
      live: () => Promise.resolve({ runningPrograms: null, memory: null }),
      scan: () => Promise.resolve(null),
      log: () => undefined
    })
    await expect(svc.get('zzz')).rejects.toThrow('no longer on the Games page')
  })

  it('a failing scan becomes not checked, not an error', async () => {
    const svc = new ForecastService({
      now: () => NOW,
      game: (id) => ({ id, name: 'Counter-Strike 2' }),
      stored: (id) => ({
        sessions: many(4).map((s) => ({ ...s, gameId: id })),
        currentDriver: '32.0.1',
        currentOsBuild: '10.0.26100',
        health: null,
        gameDrive: null,
        gameDrives: [],
        journal: [],
        gameRunning: false,
        regression: null,
        changes: [],
        wifi: null,
        anticheat: { row: { gameName: 'g', anticheat: 'EAC', kernel: true, mode: 'warn', stopBypass: false, risky: [] } }
      }),
      live: () => Promise.resolve({ runningPrograms: [], memory: null }),
      scan: () => Promise.reject(new Error('driverquery failed')),
      log: () => undefined
    })
    const f = await svc.get('cs2')
    expect(f.notChecked.join(' ')).toContain('anti-cheat driver scan')
  })
})
