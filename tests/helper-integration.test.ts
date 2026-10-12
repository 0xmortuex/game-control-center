/**
 * Runs the REAL helper entry point as a separate, NON-elevated process against
 * the real app-side pipe server over a real named pipe on this PC (random
 * test name). This exercises the reversed connect path (helper = client).
 * It needs no admin rights and starts nothing on the system: only hello,
 * winws.status and a rejected command are sent.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listenForHelper } from '../src/main/helper/host'
import { newSession, writeSession } from '../src/main/helper/session'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
let workDir = ''
let runnerFile = ''
const started: ChildProcess[] = []

beforeAll(async () => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-helper-int-'))
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    ssr: { noExternal: true },
    build: {
      ssr: path.join(root, 'tests', 'fixtures', 'helper-runner.ts'),
      outDir: workDir,
      emptyOutDir: false,
      minify: false,
      target: 'node22',
      rollupOptions: { output: { format: 'cjs', entryFileNames: 'helper-runner.cjs' } }
    }
  })
  runnerFile = path.join(workDir, 'helper-runner.cjs')
  expect(fs.existsSync(runnerFile)).toBe(true)
}, 60000)

afterAll(() => {
  for (const c of started) if (c.exitCode === null && c.pid) process.kill(c.pid) // only processes this test started
  fs.rmSync(workDir, { recursive: true, force: true })
})

/** Windows' own whoami.exe must win over a Git-for-Windows one when this test runs from Git Bash. */
function helperEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  let oldPath = ''
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === 'path') oldPath = v ?? ''
    else env[k] = v
  }
  env['Path'] = `${path.join(process.env['SystemRoot'] ?? 'C:/Windows', 'System32')};${oldPath}`
  return env
}

function spawnHelper(dataDir: string): { child: ChildProcess; exited: Promise<number | null> } {
  const child = spawn(
    process.execPath,
    [runnerFile, '--admin-helper', `--data-dir=${dataDir}`, `--zapret-dir=${dataDir}`, `--winws-sha256=${'a'.repeat(64)}`],
    { stdio: 'ignore', windowsHide: true, env: helperEnv() }
  )
  started.push(child)
  return { child, exited: new Promise((resolve) => child.once('exit', (code) => resolve(code))) }
}

describe('real helper process, non-elevated, over a real named pipe', () => {
  it('connects to the app pipe, authenticates, answers commands, and exits when the app closes it', async () => {
    const dataDir = fs.mkdtempSync(path.join(workDir, 'data-'))
    const session = newSession()
    const logLines: string[] = []
    const listener = await listenForHelper({ pipePath: session.pipe, token: session.token, log: (l) => logLines.push(l) })
    writeSession(dataDir, session)
    const { exited } = spawnHelper(dataDir)

    const client = await Promise.race([
      listener.helper,
      new Promise<never>((_r, reject) => setTimeout(() => reject(new Error(`helper did not connect; app log: ${logLines.join(' / ')}`)), 20000))
    ])
    await listener.close()
    expect(fs.existsSync(path.join(dataDir, 'helper-session.json'))).toBe(false) // taken once and deleted

    const hello = await client.request({ type: 'hello' })
    expect(hello.elevated).toBe(false) // started by the test, not by the elevated task
    const status = await client.request({ type: 'winws.status' })
    expect(status).toMatchObject({ running: false, pid: null })
    const bad = { type: 'exec', command: 'cmd.exe' } as unknown as Parameters<typeof client.request>[0]
    await expect(client.request(bad)).rejects.toThrow(/rejected command/)

    client.close() // sends "bye": the helper stops what it started and exits
    expect(await exited).toBe(0)

    const log = fs.readFileSync(path.join(dataDir, 'helper.log'), 'utf8')
    expect(log).toContain('pipe connect attempt 1: connected')
    expect(log).toContain('command winws.status: ok')
    expect(log).toContain('helper exiting with code 0')
    expect(log).not.toContain(session.token)
  }, 40000)

  it('exits 1 and says why when the app never creates the pipe', async () => {
    const dataDir = fs.mkdtempSync(path.join(workDir, 'data-'))
    writeSession(dataDir, newSession())
    const { exited } = spawnHelper(dataDir)
    expect(await exited).toBe(1)
    const log = fs.readFileSync(path.join(dataDir, 'helper.log'), 'utf8')
    expect(log).toMatch(/could not connect to the app's pipe/)
  }, 40000)
})
