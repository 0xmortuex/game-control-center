/**
 * The parts of Safe Run that touch the system: reading whether Windows Sandbox is available
 * (without admin rights and without changing anything), starting WindowsSandbox.exe, and a stand-in
 * launcher that safe mode can use for probes.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { interpretFeature, SafeRunError, type FeatureFacts, type FeatureStatus } from '../../shared/saferun'
import { runFile } from '../exec'
import type { SandboxHandle } from './service'

// saferun: begin

/** `reg query ... /v EditionID` prints "    EditionID    REG_SZ    Professional". */
export function parseEditionId(output: string): string | null {
  const m = /EditionID\s+REG_SZ\s+(\S+)/i.exec(output)
  return m?.[1] ?? null
}

export interface FeatureReaderDeps {
  platform: string
  windir: string
  exists: (file: string) => boolean
  run: (file: string, args: string[]) => Promise<{ stdout: string }>
}

/**
 * Reads the facts and interprets them. The feature is "on" when System32\WindowsSandbox.exe is
 * there: Windows only installs it when the optional feature is turned on, and looking for a file
 * needs no admin rights (Get-WindowsOptionalFeature does).
 */
export async function readFeatureStatus(d: FeatureReaderDeps): Promise<FeatureStatus> {
  const exe = path.win32.join(d.windir, 'System32', 'WindowsSandbox.exe')
  const facts: FeatureFacts = { platform: d.platform, windir: d.windir, exeExists: d.exists(exe), edition: null, editionProblem: null }
  if (d.platform === 'win32') {
    try {
      const out = await d.run('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', '/v', 'EditionID'])
      facts.edition = parseEditionId(out.stdout)
      if (facts.edition === null) facts.editionProblem = 'The Windows edition could not be read from the registry (no EditionID in the answer).'
    } catch (err) {
      facts.editionProblem = `The Windows edition could not be read: ${(err as Error).message}`
    }
  }
  return interpretFeature(facts)
}

export function realFeatureReader(): () => Promise<FeatureStatus> {
  return () =>
    readFeatureStatus({
      platform: process.platform,
      windir: process.env['SystemRoot'] ?? process.env['windir'] ?? 'C:\\Windows',
      exists: (f) => fs.existsSync(f),
      run: (file, args) => runFile(file, args, 8000)
    })
}

/** Starts WindowsSandbox.exe with the .wsb file. The returned handle closes exactly that child. */
export function realLauncher(exePath: () => string | null): (wsbPath: string) => SandboxHandle {
  return (wsbPath) => {
    const exe = exePath()
    if (exe === null) throw new SafeRunError('Windows Sandbox is not available, so nothing was started.')
    const child = spawn(exe, [wsbPath], { stdio: 'ignore', windowsHide: false, detached: false })
    let error: string | null = null
    let exited = false
    child.on('error', (err) => {
      error = `Windows Sandbox could not be started: ${err.message}`
      exited = true
    })
    child.on('exit', () => {
      exited = true
    })
    return {
      get error() {
        return error
      },
      get exited() {
        return exited
      },
      kill() {
        if (!exited) child.kill()
      }
    }
  }
}

export type FakeMode = 'normal' | 'hang' | 'fail'

/**
 * Safe-mode stand-in (GCC_SAFERUN_FAKE=<fixture folder>): reads the .wsb it is given, and after a
 * moment copies the fixture's recorder output into that file's results folder, as the sandbox would.
 * "hang" never finishes (to test the host-side limit); "fail" reports a start failure.
 */
export function fakeLauncher(fixtureDir: string, mode: FakeMode, delayMs = 1500): (wsbPath: string) => SandboxHandle {
  return (wsbPath) => {
    const wsb = fs.readFileSync(wsbPath, 'utf8')
    const folders = [...wsb.matchAll(/<HostFolder>([^<]*)<\/HostFolder>/g)].map((m) => (m[1] ?? '').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&'))
    const results = folders[1]
    if (!results) throw new SafeRunError('The fake launcher found no results folder in the .wsb file.')
    let exited = false
    let error: string | null = null
    if (mode === 'fail') {
      error = 'Windows Sandbox could not be started: (stand-in) the launcher failed.'
    } else if (mode === 'normal') {
      const timer = setTimeout(() => {
        for (const name of fs.readdirSync(fixtureDir)) {
          const from = path.join(fixtureDir, name)
          if (fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(results, name))
        }
        setTimeout(() => {
          exited = true
        }, Math.min(500, delayMs)).unref()
      }, delayMs)
      timer.unref()
    }
    return {
      get error() {
        return error
      },
      get exited() {
        return exited
      },
      kill() {
        exited = true
      }
    }
  }
}

// saferun: end
