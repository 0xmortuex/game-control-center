// Smoke test of the REAL helper process without the scheduled task:
// starts the built app in --admin-helper mode (NOT elevated, started by this
// script), hands it a session file, connects over the named pipe with the
// token and sends only harmless commands (hello, winws.status, and one
// command outside the allow-list that must be rejected). Then it disconnects
// and checks the helper exits by itself; if not, it is stopped by its PID.
// Nothing here starts winws or changes the system.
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
const zapretDir = 'C:\\zapret-v72.10'
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-helper-smoke-'))
const token = crypto.randomBytes(32).toString('hex')
const pipe = `\\\\.\\pipe\\game-control-center-${crypto.randomBytes(8).toString('hex')}`
fs.writeFileSync(path.join(dataDir, 'helper-session.json'), JSON.stringify({ pipe, token, createdAt: new Date().toISOString() }))

const fakeHash = 'a'.repeat(64) // never used: this test does not start winws
const child = spawn(electronExe, [...appArgs, '--admin-helper', `--data-dir=${dataDir}`, `--zapret-dir=${zapretDir}`, `--winws-sha256=${fakeHash}`], {
  stdio: 'ignore',
  windowsHide: true
})
console.log('helper started, PID', child.pid)
const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      return await new Promise((resolve, reject) => {
        const s = net.connect(pipe)
        s.once('connect', () => resolve(s))
        s.once('error', reject)
      })
    } catch {
      await sleep(250)
    }
  }
  throw new Error('helper pipe never appeared')
}

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`)
  if (!ok) failures++
}

try {
  const sock = await connect()
  sock.setEncoding('utf8')
  let buf = ''
  const waiters = []
  sock.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      waiters.shift()?.(JSON.parse(line))
    }
  })
  const next = () => new Promise((resolve) => waiters.push(resolve))
  const send = (msg) => sock.write(JSON.stringify(msg) + '\n')

  send({ kind: 'auth', token })
  const auth = await next()
  check('authenticates with the session token', auth.kind === 'auth-ok')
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

  sock.end()
  const code = await Promise.race([exited, sleep(8000).then(() => 'timeout')])
  check('helper exits by itself when the app disconnects', code !== 'timeout', `exit code ${code}`)

  // A second helper must refuse a wrong token.
  fs.writeFileSync(path.join(dataDir, 'helper-session.json'), JSON.stringify({ pipe, token, createdAt: new Date().toISOString() }))
  const child2 = spawn(electronExe, [...appArgs, '--admin-helper', `--data-dir=${dataDir}`, `--zapret-dir=${zapretDir}`, `--winws-sha256=${fakeHash}`], { stdio: 'ignore', windowsHide: true })
  const exited2 = new Promise((resolve) => child2.once('exit', resolve))
  const s2 = await connect()
  s2.setEncoding('utf8')
  const closed = new Promise((resolve) => s2.once('close', () => resolve(true)))
  s2.on('error', () => undefined)
  s2.write(JSON.stringify({ kind: 'auth', token: 'f'.repeat(64) }) + '\n')
  check('wrong token: connection dropped', await Promise.race([closed, sleep(4000).then(() => false)]))
  if (child2.pid && (await Promise.race([exited2.then(() => true), sleep(500).then(() => false)])) === false) {
    process.kill(child2.pid)
    console.log('stopped second helper, PID', child2.pid)
  }
} finally {
  if (child.exitCode === null && child.pid) {
    process.kill(child.pid)
    console.log('stopped helper, PID', child.pid)
  }
  fs.rmSync(dataDir, { recursive: true, force: true })
}
process.exit(failures === 0 ? 0 : 1)
