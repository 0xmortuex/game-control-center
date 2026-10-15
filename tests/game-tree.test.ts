/**
 * A game is a process tree: a launcher or stub entry (Marvel.exe) starts the program that draws
 * the game (Marvel-Win64-Shipping.exe). Frame matching, the boost plan and the advanced tweaks
 * follow that child, and never an unrelated program.
 */
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { PresentMonCapture, type CaptureChild, type CaptureSink } from '../src/helper/fps-capture'
import { describeLogmanFailure } from '../src/helper/handlers'
import { ExecError, explainWindowsCode } from '../src/main/exec'
import { executeBoost, restoreBoost, type BoostOps, type PriorityLevel } from '../src/main/boost/executor'
import { buildBoostPlan, PROTECTED_EXES } from '../src/main/boost/plan'
import { buildAdvancedPlan, playingExePath, type PlanEnv, type ProcRow } from '../src/main/boost2/logic'
import { defaultGameConfig } from '../src/shared/boost2'
import { noFramesVerdict, shapeTestResult } from '../src/main/overlay/fps-diag'
import { ancestorRoot, findGameChildren, MAX_TREE_DEPTH, TreeMatcher, type CreatedAt, type TreeProcess } from '../src/main/processes/game-tree'
import { libraryHint } from '../src/shared/game-tree'
import type { FpsCaptureStats, FpsTestRaw } from '../src/shared/fps-diag'
import type { GameProfile } from '../src/shared/schemas'

// ---- the process list of the real PC (Marvel Rivals) -----------------------------------------------

const STUB = 21432
const SHIP = 27020
const procs: TreeProcess[] = [
  { pid: 4, ppid: 0, name: 'System' },
  { pid: 1000, ppid: 4, name: 'explorer.exe' },
  { pid: STUB, ppid: 1000, name: 'Marvel.exe' },
  { pid: SHIP, ppid: STUB, name: 'Marvel-Win64-Shipping.exe' },
  { pid: 5000, ppid: 1000, name: 'obs64.exe' },
  { pid: 6000, ppid: 1000, name: 'WindowsTerminal.exe' },
  { pid: 7000, ppid: 4, name: 'dwm.exe' }
]
/** Start times: a parent always starts before its child here. */
const started = new Map<number, number>([
  [1000, 10],
  [STUB, 100],
  [SHIP, 200],
  [5000, 50],
  [6000, 60],
  [7000, 5]
])
const createdAt: CreatedAt = (pid) => started.get(pid) ?? null

describe('ancestorRoot', () => {
  const parents = new Map(procs.map((p) => [p.pid, p.ppid] as const))

  it('finds the stub as the parent of the real game process', () => {
    expect(ancestorRoot(SHIP, new Set([STUB]), parents, createdAt)).toEqual({ root: STUB, depth: 1 })
  })

  it('follows a grandchild', () => {
    const more = new Map(parents).set(31000, SHIP)
    const t = new Map(started).set(31000, 300)
    expect(ancestorRoot(31000, new Set([STUB]), more, (p) => t.get(p) ?? null)).toEqual({ root: STUB, depth: 2 })
  })

  it('is not an ancestor of itself and ignores unrelated programs', () => {
    expect(ancestorRoot(STUB, new Set([STUB]), parents, createdAt)).toBeNull()
    for (const pid of [5000, 6000, 7000]) expect(ancestorRoot(pid, new Set([STUB]), parents, createdAt)).toBeNull()
  })

  it('refuses a parent PID that was reused by a program started after the child', () => {
    // The recorded parent of 31000 is PID 21432, but that PID now belongs to a program started later than the child.
    const reused = new Map(parents).set(31000, STUB)
    const t = new Map(started).set(31000, 50) // the child started BEFORE the current Marvel.exe (start 100)
    expect(ancestorRoot(31000, new Set([STUB]), reused, (p) => t.get(p) ?? null)).toBeNull()
  })

  it('refuses a step whose start time cannot be read', () => {
    expect(ancestorRoot(SHIP, new Set([STUB]), parents, (pid) => (pid === STUB ? null : (started.get(pid) ?? null)))).toBeNull()
  })

  it('stops at the depth limit and at a cycle', () => {
    const chain = new Map<number, number>()
    const t = new Map<number, number>()
    for (let i = 0; i <= MAX_TREE_DEPTH + 1; i++) {
      chain.set(100 + i + 1, 100 + i)
      t.set(100 + i, i)
      t.set(100 + i + 1, i + 1)
    }
    const bottom = 100 + MAX_TREE_DEPTH + 1
    expect(ancestorRoot(bottom, new Set([100]), chain, (p) => t.get(p) ?? null)).toBeNull()
    expect(ancestorRoot(100 + MAX_TREE_DEPTH, new Set([100]), chain, (p) => t.get(p) ?? null)).toEqual({ root: 100, depth: MAX_TREE_DEPTH })
    const loop = new Map([
      [10, 11],
      [11, 10]
    ])
    expect(ancestorRoot(10, new Set([99]), loop, () => 1)).toBeNull()
  })
})

describe('TreeMatcher', () => {
  function matcher(list: () => readonly TreeProcess[], now: () => number, reads: { n: number }): TreeMatcher {
    return new TreeMatcher({
      read: () => {
        reads.n++
        return list()
      },
      createdAt,
      now,
      isGameName: (n) => n.toLowerCase() === 'marvel.exe',
      knownPids: [STUB]
    })
  }

  it('matches the child, not the unrelated presenters, and reads the process list once per 2 s', () => {
    let t = 0
    const reads = { n: 0 }
    const m = matcher(() => procs, () => t, reads)
    expect(m.match(SHIP)).toBe(STUB)
    expect(m.match(5000)).toBeNull()
    expect(m.match(6000)).toBeNull()
    expect(m.match(7000)).toBeNull()
    for (let i = 0; i < 100; i++) m.match(SHIP)
    expect(reads.n).toBe(1)
    t = 2500
    m.match(SHIP)
    expect(reads.n).toBe(2)
  })

  it('picks up a child that starts after the first look, once the cache is old', () => {
    let t = 0
    const list = [...procs]
    const reads = { n: 0 }
    const m = matcher(() => list, () => t, reads)
    expect(m.match(31000)).toBeNull()
    list.push({ pid: 31000, ppid: STUB, name: 'Child.exe' })
    started.set(31000, 300)
    t = 2100
    expect(m.match(31000)).toBe(STUB)
    started.delete(31000)
  })

  it('does not treat the game itself as its own child', () => {
    const m = matcher(() => procs, () => 0, { n: 0 })
    expect(m.match(STUB)).toBeNull()
  })
})

// ---- frame matching in the helper's capture ---------------------------------------------------------

const HEADER =
  'Application,ProcessID,SwapChainAddress,PresentRuntime,SyncInterval,PresentFlags,AllowsTearing,PresentMode,FrameType,CPUStartTime,FrameTime,CPUBusy,CPUWait,GPULatency,GPUTime,GPUBusy,GPUWait,VideoBusy,DisplayLatency,DisplayedTime'
const row = (app: string, pid: number, ms: number, chain = '0x0000A1'): string =>
  `${app},${pid},${chain},DXGI,0,0,1,Hardware: Independent Flip,Application,1.5,${ms},3.2,0.1,5.0,10.2,10.0,0.2,0,20.1,16.7`

class FakeChild extends EventEmitter implements CaptureChild {
  stdout = new PassThrough()
  stderr = new PassThrough()
  pid = 777
  kill(): boolean {
    setImmediate(() => {
      this.stdout.end()
      this.stderr.end()
      this.emit('exit', null)
      this.emit('close', null)
    })
    return true
  }
  out(...lines: string[]): void {
    this.stdout.write(lines.join('\n') + '\n')
  }
}

const settle = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms))

function startCapture(tree: boolean): { child: FakeChild; cap: PresentMonCapture; frames: { pid: number; swapChain: string; frametimesMs: number[] }[]; logs: string[]; stats: FpsCaptureStats[] } {
  const child = new FakeChild()
  const frames: { pid: number; swapChain: string; frametimesMs: number[] }[] = []
  const logs: string[] = []
  const stats: FpsCaptureStats[] = []
  const sink: CaptureSink = { frames: (f) => frames.push(...f.map((s) => ({ ...s, frametimesMs: [...s.frametimesMs] }))), stats: (s) => stats.push(s), log: (l) => logs.push(l), exit: () => undefined }
  const matcher = new TreeMatcher({ read: () => procs, createdAt, now: () => 0, isGameName: (n) => n.toLowerCase() === 'marvel.exe', knownPids: [STUB] })
  const cap = new PresentMonCapture(child, { target: 'Marvel.exe', targetPid: STUB, sink, flushMs: 10, statsMs: 10, ...(tree ? { tree: matcher } : {}) })
  return { child, cap, frames, logs, stats }
}

describe('capture: the game is its process tree', () => {
  it('counts the frames of the one child that presents, logs it once and ignores obs64, dwm and the terminal', async () => {
    const t = startCapture(true)
    t.child.out(HEADER)
    for (let i = 0; i < 20; i++) t.child.out(row('Marvel-Win64-Shipping.exe', SHIP, 7.0))
    for (let i = 0; i < 5; i++) t.child.out(row('obs64.exe', 5000, 16.6, '0x0000B1'), row('dwm.exe', 7000, 16.6, '0x0000C1'), row('WindowsTerminal.exe', 6000, 16.6, '0x0000D1'))
    await settle()
    t.cap.stop()
    const last = t.cap.stats()
    expect(last.rows).toBe(35)
    expect(last.matchedRows).toBe(20)
    expect(last.usableFrames).toBe(20)
    expect(last.followed).toEqual([{ pid: SHIP, name: 'Marvel-Win64-Shipping.exe', parentName: 'Marvel.exe', rows: 20 }])
    expect(new Set(t.frames.map((f) => f.pid))).toEqual(new Set([SHIP]))
    const said = t.logs.filter((l) => /frames come from/.test(l))
    expect(said).toEqual(['frames come from Marvel-Win64-Shipping.exe (a child of Marvel.exe); using it for FPS'])
    expect(t.cap.averageFps()).toBeCloseTo(1000 / 7, 3)
  })

  it('without the tree the same rows are "frames, but not from the game"', async () => {
    const t = startCapture(false)
    t.child.out(HEADER, row('Marvel-Win64-Shipping.exe', SHIP, 7.0))
    await settle()
    t.cap.stop()
    expect(t.cap.stats().matchedRows).toBe(0)
    expect(t.cap.stats().followed).toBeUndefined()
  })

  it('says it once more when a second child presents, and keeps both streams apart', async () => {
    const t = startCapture(true)
    const list: TreeProcess[] = [...procs, { pid: 31000, ppid: STUB, name: 'Other.exe' }]
    started.set(31000, 300)
    const child = new FakeChild()
    const logs: string[] = []
    const cap = new PresentMonCapture(child, {
      target: 'Marvel.exe',
      targetPid: STUB,
      sink: { frames: () => undefined, stats: () => undefined, log: (l) => logs.push(l), exit: () => undefined },
      flushMs: 10,
      statsMs: 10,
      tree: new TreeMatcher({ read: () => list, createdAt, now: () => 0, isGameName: (n) => n.toLowerCase() === 'marvel.exe', knownPids: [STUB] })
    })
    child.out(HEADER, row('Marvel-Win64-Shipping.exe', SHIP, 7), row('Other.exe', 31000, 16, '0x0000E1'))
    await settle()
    cap.stop()
    t.cap.stop()
    started.delete(31000)
    expect(logs.filter((l) => /frames (also )?come from/.test(l))).toHaveLength(2)
    expect(cap.stats().followed?.map((f) => f.name).sort()).toEqual(['Marvel-Win64-Shipping.exe', 'Other.exe'])
  })

  it('a parent PID that was reused is not followed', async () => {
    const reusedProcs: TreeProcess[] = [...procs, { pid: 31000, ppid: STUB, name: 'Stranger.exe' }]
    started.set(31000, 20) // started before Marvel.exe (100): its recorded parent cannot be this Marvel.exe
    const child = new FakeChild()
    const cap = new PresentMonCapture(child, {
      target: 'Marvel.exe',
      targetPid: STUB,
      sink: { frames: () => undefined, stats: () => undefined, log: () => undefined, exit: () => undefined },
      flushMs: 10,
      statsMs: 10,
      tree: new TreeMatcher({ read: () => reusedProcs, createdAt, now: () => 0, isGameName: (n) => n.toLowerCase() === 'marvel.exe', knownPids: [STUB] })
    })
    child.out(HEADER, row('Stranger.exe', 31000, 16))
    await settle()
    cap.stop()
    started.delete(31000)
    expect(cap.stats().matchedRows).toBe(0)
  })

  it('an unreadable process list is said once and the capture goes on without the tree', async () => {
    const child = new FakeChild()
    const logs: string[] = []
    const cap = new PresentMonCapture(child, {
      target: 'Marvel.exe',
      targetPid: STUB,
      sink: { frames: () => undefined, stats: () => undefined, log: (l) => logs.push(l), exit: () => undefined },
      flushMs: 10,
      statsMs: 10,
      tree: {
        match: () => {
          throw new Error('CreateToolhelp32Snapshot failed (Win32 error 5)')
        }
      }
    })
    child.out(HEADER, row('Marvel-Win64-Shipping.exe', SHIP, 7), row('Marvel-Win64-Shipping.exe', SHIP, 7))
    await settle()
    cap.stop()
    expect(logs.filter((l) => /could not read the process tree/.test(l))).toHaveLength(1)
    expect(cap.stats().rows).toBe(2)
  })
})

// ---- the wording -------------------------------------------------------------------------------------

describe('wording', () => {
  const stats: FpsCaptureStats = {
    rows: 865,
    bytes: 1,
    headerSeen: true,
    matchedRows: 0,
    usableFrames: 0,
    apps: [{ name: 'Marvel-Win64-Shipping.exe', rows: 865 }],
    appsOther: 0
  }

  it('the no-match advice names the stub case and the manual fix', () => {
    const v = noFramesVerdict({ exe: 'Marvel.exe', sinceStartMs: 30000, stats })
    expect(v.reason.stage).toBe('no-match')
    expect(v.reason.long).toMatch(/none from Marvel\.exe or from a program Marvel\.exe started/)
    expect(v.todo).toMatch(/launcher or a stub/)
    expect(v.todo).toMatch(/follows a program only when the entry itself started it/)
    expect(v.todo).toMatch(/Edit the game in your library/)
  })

  const raw = (over: Partial<FpsTestRaw> = {}): FpsTestRaw => ({
    exe: 'Marvel.exe',
    targetPid: STUB,
    seconds: 5,
    spawned: true,
    startError: null,
    endedEarly: false,
    exitCode: null,
    stderr: [],
    preamble: [],
    stats,
    avgFps: null,
    ...over
  })

  it('the test result for a stub still says no-match, and says what was not followed', () => {
    const r = shapeTestResult(raw(), true)
    expect(r.verdict).toBe('no-match')
    expect(r.summary).toMatch(/None came from Marvel\.exe or from a program it started/)
    expect(r.todo).toMatch(/launcher or a stub/)
  })

  it('the test result for a followed child names the child and its starter', () => {
    const r = shapeTestResult(
      raw({
        avgFps: 142,
        stats: { ...stats, matchedRows: 865, usableFrames: 865, followed: [{ pid: SHIP, name: 'Marvel-Win64-Shipping.exe', parentName: 'Marvel.exe', rows: 865 }] }
      }),
      true
    )
    expect(r.verdict).toBe('ok')
    expect(r.summary).toMatch(/865 frames from Marvel-Win64-Shipping\.exe \(started by Marvel\.exe\)/)
  })

  it('the library suggestion is one line that names both programs', () => {
    expect(libraryHint('Marvel.exe', 'Marvel-Win64-Shipping.exe')).toBe(
      'Marvel.exe starts Marvel-Win64-Shipping.exe, which is the program that draws the game. GCC now follows it automatically; you can also add it to the entry.'
    )
  })

  it('logman exit code 2147946600 is translated and no other claim is made', () => {
    expect(explainWindowsCode(2147946600)).toBe('2147946600 = 0x80071068 is Windows error 4200: "The GUID passed was not recognized as valid by a WMI data provider."')
    expect(explainWindowsCode(5)).toBe('5 is Windows error 5: "Access is denied."')
    expect(explainWindowsCode(2147500037)).toBeNull()
    const err = new ExecError('logman.exe query -ets failed', 2147946600, '', '')
    const text = describeLogmanFailure(err)
    expect(text).toMatch(/exited with code 2147946600 = 0x80071068 is Windows error 4200/)
    expect(describeLogmanFailure(new ExecError('x', 77, '', 'weird'))).toMatch(/code 77 \(no text for this code is known to this app\); it printed: weird/)
    expect(describeLogmanFailure(new Error('spawn logman.exe ENOENT'))).toBe('spawn logman.exe ENOENT')
  })
})

// ---- boost: the priority goes to the program that plays ---------------------------------------------

const marvel: GameProfile = {
  id: 'marvel',
  name: 'Marvel Rivals',
  exe: 'Marvel.exe',
  bypassProfileId: null,
  boost: { enabled: true, auto: false, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: false },
  gammaPreset: 'off',
  overlay: false
}
const listed = [
  { name: 'Marvel.exe', pid: STUB },
  { name: 'Marvel-Win64-Shipping.exe', pid: SHIP },
  { name: 'obs64.exe', pid: 5000 }
]
const tree = procs.map((p) => ({ ...p }))

describe('boost plan targeting', () => {
  const children = findGameChildren({
    procs: tree,
    rootPids: [STUB],
    presenting: new Set([SHIP, 5000, 7000]),
    windowPids: new Set([6000]),
    createdAt,
    protectedNames: PROTECTED_EXES
  })

  it('findGameChildren returns only descendants that present or own a window', () => {
    expect(children).toEqual([{ pid: SHIP, name: 'Marvel-Win64-Shipping.exe', parentPid: STUB, parentName: 'Marvel.exe', via: ['frames'] }])
  })

  it('a descendant that does neither is not a target, and a protected name never is', () => {
    expect(findGameChildren({ procs: tree, rootPids: [STUB], presenting: new Set(), windowPids: new Set(), createdAt, protectedNames: PROTECTED_EXES })).toEqual([])
    expect(findGameChildren({ procs: tree, rootPids: [STUB], presenting: new Set([SHIP]), windowPids: new Set(), createdAt, protectedNames: new Set(['marvel-win64-shipping.exe']) })).toEqual([])
  })

  it('raises the stub and the child, and shows which process each change goes to', () => {
    const plan = buildBoostPlan(marvel, listed, [], new Set(), children)
    expect(plan.priority?.pids).toEqual([STUB, SHIP])
    expect(plan.priority?.targets).toEqual([
      { pid: STUB, name: 'Marvel.exe', startedBy: null },
      { pid: SHIP, name: 'Marvel-Win64-Shipping.exe', startedBy: 'Marvel.exe' }
    ])
  })

  it('without children the plan is what it was', () => {
    const plan = buildBoostPlan(marvel, listed, [], new Set())
    expect(plan.priority).toEqual({ pids: [STUB], to: 'high' })
  })

  it('when the gate skips the priority step, neither the stub nor the child is raised', () => {
    // The controller turns raisePriority off for a skipped feature before it builds the plan.
    const gated: GameProfile = { ...marvel, boost: { ...marvel.boost, raisePriority: false } }
    expect(buildBoostPlan(gated, listed, [], new Set(), children).priority).toBeNull()
  })

  it('does not target a child that left the process list or is this app', () => {
    expect(buildBoostPlan(marvel, [{ name: 'Marvel.exe', pid: STUB }], [], new Set(), children).priority).toEqual({ pids: [STUB], to: 'high' })
    expect(buildBoostPlan(marvel, listed, [], new Set([SHIP]), children).priority?.pids).toEqual([STUB])
  })

  it('applies to both and restores exactly those PIDs to what they were', async () => {
    const level = new Map<number, PriorityLevel>([
      [STUB, 'normal'],
      [SHIP, 'aboveNormal']
    ])
    const sets: string[] = []
    const ops: BoostOps = {
      getProcessPaths: async () => new Map(),
      getPriority: (pid) => level.get(pid) as PriorityLevel,
      setPriority: async (pid, l) => {
        sets.push(`${pid}:${l}`)
        level.set(pid, l)
      },
      setPowerPlan: async () => undefined,
      closeProcess: async () => undefined,
      suspendProcess: () => undefined,
      resumeProcess: () => undefined,
      isAlive: () => true,
      launch: async () => undefined
    }
    const plan = buildBoostPlan(marvel, listed, [], new Set(), children)
    const saved: unknown[] = []
    const session = await executeBoost(plan, ops, (s) => saved.push(structuredClone(s)))
    expect(session.priorities).toEqual([
      { pid: STUB, previous: 'normal' },
      { pid: SHIP, previous: 'aboveNormal' }
    ])
    expect(level.get(SHIP)).toBe('high')
    const result = await restoreBoost(session, ops)
    expect(result.errors).toEqual([])
    expect(level.get(STUB)).toBe('normal')
    expect(level.get(SHIP)).toBe('aboveNormal')
    expect(sets).toEqual([`${STUB}:high`, `${SHIP}:high`, `${STUB}:normal`, `${SHIP}:aboveNormal`])
  })

  it('a refusal on the child is reported with the child name and does not stop the stub', async () => {
    const ops: BoostOps = {
      getProcessPaths: async () => new Map(),
      getPriority: () => 'normal',
      setPriority: async (pid) => {
        if (pid === SHIP) throw new Error('Access is denied')
      },
      setPowerPlan: async () => undefined,
      closeProcess: async () => undefined,
      suspendProcess: () => undefined,
      resumeProcess: () => undefined,
      isAlive: () => true,
      launch: async () => undefined
    }
    const session = await executeBoost(buildBoostPlan(marvel, listed, [], new Set(), children), ops, () => undefined)
    expect(session.priorities).toEqual([{ pid: STUB, previous: 'normal' }])
    expect(session.errors).toEqual([`Priority of Marvel-Win64-Shipping.exe (PID ${SHIP}): Access is denied`])
  })
})

// ---- the advanced tweaks follow the child too --------------------------------------------------------

describe('advanced tweaks on a stub entry', () => {
  const rows: ProcRow[] = [
    { pid: 1000, ppid: 4, name: 'explorer.exe', path: 'C:\\Windows\\explorer.exe' },
    { pid: STUB, ppid: 1000, name: 'Marvel.exe', path: 'D:\\Marvel\\Marvel.exe' },
    { pid: SHIP, ppid: STUB, name: 'Marvel-Win64-Shipping.exe', path: 'D:\\Marvel\\MarvelGame\\Marvel\\Binaries\\Win64\\Marvel-Win64-Shipping.exe' },
    { pid: 5000, ppid: 1000, name: 'obs64.exe', path: 'C:\\OBS\\obs64.exe' }
  ]
  const game = { id: 'marvel', name: 'Marvel Rivals', exe: 'Marvel.exe' }
  const baseEnv = (children: PlanEnv['children']): PlanEnv => ({
    procs: rows,
    ownPids: new Set([999]),
    activeScheme: null,
    power: {},
    registry: {},
    layer: { value: null },
    hybrid: { hybrid: false, reliable: true, pCoreIds: [], pCores: 8, eCores: 0, note: '' },
    ...(children ? { children } : {})
  })
  const child = [{ pid: SHIP, name: 'Marvel-Win64-Shipping.exe', parentPid: STUB, parentName: 'Marvel.exe', via: ['frames' as const] }]

  it('efficiency mode is forced off on the stub and on the child that plays', () => {
    const config = { ...defaultGameConfig(), tweaks: ['game.ecoQosOff' as const] }
    const plan = buildAdvancedPlan(game, config, baseEnv(child))
    expect(plan.steps.map((s) => s.text)).toEqual([
      `Marvel.exe (PID ${STUB}): efficiency mode forced off`,
      `Marvel-Win64-Shipping.exe (started by Marvel.exe) (PID ${SHIP}): efficiency mode forced off`
    ])
  })

  it('without a child only the listed program is touched', () => {
    const config = { ...defaultGameConfig(), tweaks: ['game.ecoQosOff' as const] }
    const plan = buildAdvancedPlan(game, config, baseEnv(undefined))
    expect(plan.steps.map((s) => (s.spec.kind === 'throttle' ? s.spec.pid : -1))).toEqual([STUB])
  })

  it('the fullscreen flag goes to the file of the program that plays', () => {
    expect(playingExePath(rows, 'Marvel.exe', new Set(), child)).toBe(rows[2]?.path)
    expect(playingExePath(rows, 'Marvel.exe', new Set(), [])).toBe(rows[1]?.path)
  })
})
