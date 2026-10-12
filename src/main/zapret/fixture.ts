/**
 * Screenshot/demo fixture (GCC_ZAPRET_FIXTURE, honoured only in safe mode):
 * a JSON file that stands in for this PC's scheduled tasks, startup items,
 * Run keys and winws processes, so the "other bypass starters" panel and the
 * autostart status can be shown without reading the real machine.
 */
import fs from 'node:fs'
import { z } from 'zod'
import { ExecError, type ExecResult } from '../exec'
import { BYPASS_TASK_NAME } from '../../shared/zapret'
import type { CommandRunner } from './autostart'
import type { LegacyProbe } from './legacy'

const fixtureSchema = z.object({
  tasksXml: z.string(),
  startupItems: z.array(z.object({ file: z.string(), dir: z.string(), content: z.string().nullable() })),
  runKeys: z.array(z.object({ hive: z.enum(['HKCU', 'HKLM']), key: z.string(), name: z.string(), value: z.string() })),
  winwsProcesses: z.array(
    z.object({
      pid: z.number().int(),
      parentPid: z.number().int().nullable(),
      parentName: z.string().nullable(),
      parentCommandLine: z.string().nullable(),
      commandLine: z.string().nullable(),
      path: z.string().nullable()
    })
  ),
  files: z.record(z.string(), z.string()),
  autostartXml: z.string().nullable(),
  goodbyeDpiPids: z.array(z.number().int())
})
export type ZapretFixture = z.infer<typeof fixtureSchema>

export function loadZapretFixture(file: string): ZapretFixture {
  return fixtureSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')))
}

export function fixtureProbe(f: ZapretFixture): LegacyProbe {
  return {
    tasksXml: () => Promise.resolve(f.tasksXml),
    readTextFile: (file) => Promise.resolve(f.files[file] ?? null),
    startupItems: () => Promise.resolve(f.startupItems),
    runKeys: () => Promise.resolve(f.runKeys),
    winwsProcesses: () => Promise.resolve(f.winwsProcesses)
  }
}

/** Answers `schtasks /query /tn "<bypass task>" /xml` from the fixture; anything else is refused. */
export function fixtureRunner(f: ZapretFixture): CommandRunner {
  return (file, args): Promise<ExecResult> => {
    if (file === 'schtasks.exe' && args[0] === '/query' && args[2] === BYPASS_TASK_NAME) {
      if (f.autostartXml === null) return Promise.reject(new ExecError('task not found', 1, '', ''))
      return Promise.resolve({ stdout: f.autostartXml, stderr: '' })
    }
    return Promise.reject(new Error(`fixture runner refuses ${file} ${args.join(' ')}`))
  }
}
