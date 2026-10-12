// Smoke test of the REAL helper process without the scheduled task:
// this script plays the APP. It creates the named pipe (as the real app does),
// writes a session file, then starts the built exe in --admin-helper mode (NOT
// elevated, started by this script). The helper connects as a client and sends
// the token; the script answers auth-ok, sends only harmless commands (hello,
// winws.status, and one command outside the allow-list that must be rejected),
// then says "bye" and checks the helper exits by itself. If it does not, it is
// stopped by its PID. Nothing here starts winws or changes the system.
// Run: pnpm build:app && node scripts/helper-smoke.mjs
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
// --exe <path> tests a packaged build (no app folder argument needed).
const exeArg = process.argv.indexOf('--exe')
const packagedExe = exeArg >= 0 ? process.argv[exeArg + 1] : undefined
const electronExe = packagedExe ?? path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const appArgs = packagedExe ? [] : [root]
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-helper-smoke-'))
const zapretDir = dataDir // never touched; only echoed back by hello
const token = crypto.randomBytes(32).toString('hex')
const pipe = `\\\\.\\pipe\\game-control-center-${crypto.randomBytes(8).toString('hex')}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`)
  if (!ok) failures++
}

// ---- the app side: the pipe server -----------------------------------------
let sock = null
let buf = ''
const waiters = []
const server = net.createServer((s) => {
  if (sock) {
    s.destroy()
    return
  }
  sock = s
  s.setEncoding('utf8')
  s.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      waiters.shift()?.(JSON.parse(line))
    }
  })
  s.on('error', () => undefined)
})
await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(pipe, resolve)
})
const next = (ms = 15000) =>
  Promise.race([new Promise((resolve) => waiters.push(resolve)), sleep(ms).then(() => ({ kind: 'timeout' }))])
const send = (msg) => sock.write(JSON.stringify(msg) + '\n')

fs.writeFileSync(path.join(dataDir, 'helper-session.json'), JSON.stringify({ pipe, token, createdAt: new Date().toISOString() }))
const fakeHash = 'a'.repeat(64) // never used: this test does not start winws
const child = spawn(electronExe, [...appArgs, '--admin-helper', `--data-dir=${dataDir}`, `--zapret-dir=${zapretDir}`, `--winws-sha256=${fakeHash}`], {
  stdio: 'ignore',
  windowsHide: true,
  // Windows' own whoami.exe must win over a Git-for-Windows one when this runs from Git Bash.
  env: (() => {
    const env = {}
    let oldPath = ''
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toLowerCase() === 'path') oldPath = v ?? ''
      else env[k] = v
    }
    env.Path = `${path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32')};${oldPath}`
    return env
  })()
})
console.log('helper started, PID', child.pid)
const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))

try {
  const auth = await next()
  if (auth.kind === 'timeout') throw new Error('the helper never connected to the app pipe')
  check('helper connects to the app pipe and sends the token first', auth.kind === 'auth' && auth.token === token)
  send({ kind: 'auth-ok' })
  await sleep(300)
  check('session file was consumed', !fs.existsSync(path.join(dataDir, 'helper-session.json')))

  send({ kind: 'request', id: 1, command: { type: 'hello' } })
  const hello = await next()
  check('hello answers', hello.ok === true, JSON.stringify(hello.result))
  check('reports NOT elevated (started without the task)', hello.result?.elevated === false)

  send({ kind: 'request', id: 2, command: { type: 'winws.status' } })
  const st = await next()
  check('winws.status: nothing started by this helper', st.ok === true && st.result.running === false)

  send({ kind: 'request', id: 3, command: { type: 'exec', command: 'cmd.exe' } })
  const bad = await next()
  check('rejects a command outside the allow-list', bad.ok === false && /rejected command/.test(bad.error), bad.error)

  send({ kind: 'bye' })
  const code = await Promise.race([exited, sleep(8000).then(() => 'timeout')])
  check('helper exits by itself when the app says bye', code === 0, `exit code ${code}`)

  const log = fs.readFileSync(path.join(dataDir, 'helper.log'), 'utf8')
  check('helper.log was written and holds no token', log.includes('helper starting') && !log.includes(token))
} finally {
  if (child.exitCode === null && child.pid) {
    process.kill(child.pid) // only the helper this script started
    console.log('stopped helper, PID', child.pid)
  }
  sock?.destroy()
  server.close()
  const logFile = path.join(dataDir, 'helper.log')
  if ((failures > 0 || !sock) && fs.existsSync(logFile)) {
    console.log('--- helper.log ---')
    console.log(fs.readFileSync(logFile, 'utf8'))
  }
  fs.rmSync(dataDir, { recursive: true, force: true })
}
process.exit(failures === 0 ? 0 : 1)
