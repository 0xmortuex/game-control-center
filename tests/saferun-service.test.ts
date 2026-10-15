/* eslint-disable @typescript-eslint/no-non-null-assertion */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_RUNS } from '../src/shared/saferun'
import { fakeLauncher } from '../src/main/saferun/platform'
import { SafeRunService, type SafeRunDeps, type SandboxHandle } from '../src/main/saferun/service'
import type { FeatureStatus } from '../src/shared/saferun'

const READY: FeatureStatus = { state: 'ready', edition: 'Professional', exePath: 'C:\\Windows\\System32\\WindowsSandbox.exe', message: 'ready', steps: [], problems: [] }
const OFF: FeatureStatus = { state: 'not-enabled', edition: 'Professional', exePath: null, message: 'not turned on', steps: ['x'], problems: [] }

let root: string
let fixture: string
let sample: string
let seq = 0
let clock = 1_800_000_000_000

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'saferun-test-'))
  fixture = path.join(root, 'fixture')
  fs.mkdirSync(fixture)
  fs.writeFileSync(path.join(fixture, 'events.jsonl'), JSON.stringify({ t: 1, kind: 'sample-start', pid: 1, command: 'x' }) + '\n' + JSON.stringify({ t: 2, kind: 'runkey', key: 'HKCU:\\Run', name: 'n', value: 'v' }) + '\n')
  fs.writeFileSync(path.join(fixture, 'done.json'), JSON.stringify({ finished: true, elapsedSec: 5, sampleExited: true, exitCode: 0 }))
  sample = path.join(root, 'tool.cmd')
  fs.writeFileSync(sample, '@echo off\r\necho hi\r\n')
  seq = 0
  clock = 1_800_000_000_000
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

interface Opts {
  feature?: FeatureStatus
  launch?: SafeRunDeps['launch']
  saveTo?: string | null
}

function make(o: Opts = {}): { svc: SafeRunService; launched: string[] } {
  const launched: string[] = []
  const fake = fakeLauncher(fixture, 'normal', 15)
  const svc = new SafeRunService({
    rootDir: path.join(root, 'saferun'),
    filePath: path.join(root, 'saferun.json'),
    safeMode: true,
    now: () => new Date(clock),
    newId: () => `sr-test-${(seq++).toString(36)}`,
    sleep: async (ms) => {
      clock += ms
      // let the fake launcher's timers run
      await new Promise((r) => setTimeout(r, 5))
    },
    detect: async () => o.feature ?? READY,
    choosePath: async () => sample,
    hashFile: async () => 'A'.repeat(64),
    readSignature: async () => ({ status: 'NotSigned', subject: null }),
    launch: (wsb) => {
      launched.push(wsb)
      return (o.launch ?? fake)(wsb)
    },
    redact: (t) => t.replace(os.userInfo().username, '<user>'),
    chooseSavePath: async () => o.saveTo ?? null,
    bootGraceSec: 5
  })
  return { svc, launched }
}

describe('Safe Run service', () => {
  it('refuses to start when the sandbox is off, and does nothing else', async () => {
    const { svc, launched } = make({ feature: OFF })
    await svc.pick()
    await expect(svc.start({ allowInternet: false, limitSec: 60 })).rejects.toThrow(/not turned on/)
    expect(launched).toEqual([])
    expect(fs.existsSync(path.join(root, 'saferun'))).toBe(false)
  })

  it('runs through the fake launcher, writes a read-only mapping and a report', async () => {
    const { svc, launched } = make()
    const picked = await svc.pick()
    expect(picked?.name).toBe('tool.cmd')
    await svc.start({ allowInternet: false, limitSec: 60 })
    await svc.whenIdle()
    const snap = await svc.snapshot()
    expect(snap.active).toBeNull()
    expect(snap.runs).toHaveLength(1)
    expect(snap.runs[0]!.state).toBe('finished')
    expect(snap.runs[0]!.notableCount).toBe(1)
    const wsb = fs.readFileSync(launched[0]!, 'utf8')
    expect(wsb).toContain('<Networking>Disable</Networking>')
    expect(wsb).toMatch(/<ReadOnly>true<\/ReadOnly>/)
    const dir = path.dirname(launched[0]!)
    expect(fs.existsSync(path.join(dir, 'guest', 'sample', 'tool.cmd'))).toBe(true)
    expect(fs.readFileSync(sample, 'utf8')).toContain('echo hi')
    const view = svc.report(snap.runs[0]!.id)
    expect(view.report.verdicts.find((v) => v.id === 'startup')!.level).toBe('notable')
    const file = JSON.parse(fs.readFileSync(path.join(root, 'saferun.json'), 'utf8')) as { version: number }
    expect(file.version).toBe(1)
  })

  it('closes only its own handle at the time limit when the sandbox never finishes', async () => {
    let killed = 0
    const hang: SandboxHandle = {
      error: null,
      exited: false,
      kill() {
        killed++
        ;(this as { exited: boolean }).exited = true
      }
    }
    const { svc } = make({ launch: () => hang })
    await svc.pick()
    await svc.start({ allowInternet: false, limitSec: 60 })
    await svc.whenIdle()
    expect(killed).toBe(1)
    expect((await svc.snapshot()).runs[0]!.state).toBe('time-limit-closed')
  })

  it('records a start failure and raises', async () => {
    const { svc } = make({
      launch: () => {
        throw new Error('no sandbox here')
      }
    })
    await svc.pick()
    await expect(svc.start({ allowInternet: false, limitSec: 60 })).rejects.toThrow(/no sandbox here/)
    const run = (await svc.snapshot()).runs[0]!
    expect(run.state).toBe('failed')
    expect(run.error).toMatch(/no sandbox here/)
  })

  it('keeps at most 20 runs and deletes the oldest folders', async () => {
    const { svc } = make()
    await svc.pick()
    for (let i = 0; i < MAX_RUNS + 3; i++) {
      clock += 60_000
      await svc.start({ allowInternet: false, limitSec: 60 })
      await svc.whenIdle()
    }
    const snap = await svc.snapshot()
    expect(snap.runs).toHaveLength(MAX_RUNS)
    expect(fs.readdirSync(path.join(root, 'saferun'))).toHaveLength(MAX_RUNS)
  })

  it('deletes a run and its folder, and refuses a bad id', async () => {
    const { svc } = make()
    await svc.pick()
    await svc.start({ allowInternet: true, limitSec: 60 })
    await svc.whenIdle()
    const id = (await svc.snapshot()).runs[0]!.id
    await svc.remove(id)
    expect(fs.existsSync(path.join(root, 'saferun', id))).toBe(false)
    expect((await svc.snapshot()).runs).toHaveLength(0)
    expect(() => svc.report('../../x')).toThrow()
  })

  it('exports a masked text report', async () => {
    const out = path.join(root, 'out.txt')
    const { svc } = make({ saveTo: out })
    await svc.pick()
    await svc.start({ allowInternet: false, limitSec: 60 })
    await svc.whenIdle()
    const id = (await svc.snapshot()).runs[0]!.id
    expect(await svc.exportText(id)).toBe(out)
    expect(fs.readFileSync(out, 'utf8')).toMatch(/does not prove a file is safe/)
  })

  it('refuses a results file that is a folder instead of reading it', async () => {
    const { svc } = make({
      launch: (wsb) => {
        const results = path.join(path.dirname(wsb), 'results')
        fs.mkdirSync(path.join(results, 'done.json'))
        fs.writeFileSync(path.join(results, 'events.jsonl'), '')
        return fakeLauncher(fixture, 'hang')(wsb)
      }
    })
    await svc.pick()
    await svc.start({ allowInternet: false, limitSec: 60 })
    await svc.whenIdle()
    const run = (await svc.snapshot()).runs[0]!
    expect(run.error ?? '').toMatch(/not a plain file/)
  })
})
