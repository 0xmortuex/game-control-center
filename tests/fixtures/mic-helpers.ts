import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { EngineChild, EngineManagerOptions, LaunchSpec } from '../../src/main/mic/engine-manager'

export const FAKE_ENGINE = path.join(__dirname, 'fake-mic-engine.mjs')

export function tempDir(prefix = 'gcc-mic-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** Spawns the fake engine (node + the script) with extra flags. The real pipes are used; no audio exists. */
export function fakeSpawn(flags: string[], settingsFile?: string, spawned?: number[]): (spec: LaunchSpec) => EngineChild {
  return () => {
    const args = [FAKE_ENGINE, ...flags]
    if (settingsFile) args.push('--settings', settingsFile)
    const child = spawn(process.execPath, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    if (child.pid !== undefined) spawned?.push(child.pid)
    return child as unknown as EngineChild
  }
}

export const FAST: Partial<EngineManagerOptions> = {
  backoffMs: [20, 20, 20],
  requestTimeoutMs: 3000,
  quitGraceMs: 2000,
  staleMs: 0,
  stableMs: 60000,
  meterMinIntervalMs: 45
}

export async function waitFor(cond: () => boolean, ms = 5000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
