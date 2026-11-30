import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { helperCommandSchema, LineSplitter, MAX_LINE_BYTES } from '../src/main/helper/protocol'
import { listenForHelper, tokensEqual, type HelperListener } from '../src/main/helper/host'
import { HelperLog, redact } from '../src/main/helper/log'
import { connectToApp } from '../src/helper/link'
import { runHelper } from '../src/helper/main'
import {
  buildElevationArgs,
  buildHelperArguments,
  buildHelperTaskXml,
  buildInstallScript,
  buildUninstallScript,
  encodePowerShell,
  parseWhoamiSid,
  psQuote,
  quoteArg,
  xmlEscape,
  type HelperLaunchSpec
} from '../src/main/helper/setup'
import { newSession, takeSession, writeSession } from '../src/main/helper/session'
import { isElevatedFromWhoami, parseHelperArgs } from '../src/helper/args'
import { verifyPinnedWinws } from '../src/helper/handlers'
import { winwsExePath } from '../src/main/bypass/winws-args'
import { HELPER_TASK_NAME } from '../src/shared/app'

describe('helper command schema (the allow-list)', () => {
  const ok = (c: unknown): boolean => helperCommandSchema.safeParse(c).success

  it('accepts the fixed commands', () => {
    expect(ok({ type: 'hello' })).toBe(true)
    expect(ok({ type: 'winws.start', args: ['--wf-tcp=443'] })).toBe(true)
    expect(ok({ type: 'power.setActive', guid: '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c' })).toBe(true)
    expect(ok({ type: 'process.setPriority', pid: 1234, level: 'high' })).toBe(true)
    expect(ok({ type: 'dns.set', interfaceIndex: 3, servers: ['1.1.1.1'] })).toBe(true)
    expect(ok({ type: 'dns.reset', interfaceIndex: 3 })).toBe(true)
  })

  it('rejects anything else', () => {
    expect(ok({ type: 'exec', command: 'cmd.exe' })).toBe(false)
    expect(ok({ type: 'hello', extra: 1 })).toBe(false) // strict objects
    expect(ok({ type: 'power.setActive', guid: 'x & calc' })).toBe(false)
    expect(ok({ type: 'process.setPriority', pid: 4, level: 'high' })).toBe(false) // System
    expect(ok({ type: 'process.setPriority', pid: 1234, level: 'realtime' })).toBe(false)
    expect(ok({ type: 'dns.set', interfaceIndex: 3, servers: ['not-an-ip'] })).toBe(false)
    expect(ok({ type: 'winws.start', args: [] })).toBe(false)
  })

  it('LineSplitter splits and limits line length', () => {
    const s = new LineSplitter()
    expect(s.feed('a\nb')).toEqual(['a'])
    expect(s.feed('c\n')).toEqual(['bc'])
    expect(() => s.feed('x'.repeat(MAX_LINE_BYTES + 1))).toThrow(/too long/)
  })

  it('tokensEqual compares in constant time and handles length mismatch', () => {
    expect(tokensEqual('abc', 'abc')).toBe(true)
    expect(tokensEqual('abc', 'abd')).toBe(false)
    expect(tokensEqual('abc', 'abcd')).toBe(false)
  })
})

/** A pretend helper: connects to the app's pipe like the real one does, with whatever token/messages the test wants. */
class FakeHelper {
  readonly socket: net.Socket
  readonly received: Record<string, unknown>[] = []
  closed = false
  private buf = ''
  constructor(pipe: string) {
    this.socket = net.connect(pipe)
    this.socket.setEncoding('utf8')
    this.socket.on('data', (d: string) => {
      this.buf += d
      let i: number
      while ((i = this.buf.indexOf('\n')) >= 0) {
        this.received.push(JSON.parse(this.buf.slice(0, i)) as Record<string, unknown>)
        this.buf = this.buf.slice(i + 1)
      }
    })
    this.socket.on('close', () => (this.closed = true))
    this.socket.on('error', () => undefined)
  }
  send(msg: unknown): void {
    this.socket.write(JSON.stringify(msg) + '\n')
  }
  async waitFor(pred: () => boolean, ms = 2000): Promise<void> {
    const end = Date.now() + ms
    while (!pred()) {
      if (Date.now() > end) throw new Error('timed out waiting for the fake helper')
      await new Promise((r) => setTimeout(r, 10))
    }
  }
}

const pipeName = (): string => `\\\\.\\pipe\\gcc-test-${crypto.randomBytes(6).toString('hex')}`

describe('app side of the helper pipe (the app listens, the helper connects)', () => {
  const listeners: HelperListener[] = []
  const fakes: FakeHelper[] = []
  afterEach(async () => {
    for (const f of fakes.splice(0)) f.socket.destroy()
    for (const l of listeners.splice(0)) await l.close()
  })

  const start = async (): Promise<{ pipe: string; token: string; listener: HelperListener; log: string[] }> => {
    const pipe = pipeName()
    const token = crypto.randomBytes(32).toString('hex')
    const log: string[] = []
    const listener = await listenForHelper({ pipePath: pipe, token, authTimeoutMs: 300, log: (l) => log.push(l) })
    listeners.push(listener)
    return { pipe, token, listener, log }
  }
  const fake = (pipe: string): FakeHelper => {
    const f = new FakeHelper(pipe)
    fakes.push(f)
    return f
  }

  it('accepts the helper that sends the right token first, answers auth-ok, and runs requests', async () => {
    const { pipe, token, listener } = await start()
    const h = fake(pipe)
    h.send({ kind: 'auth', token })
    const client = await listener.helper
    await h.waitFor(() => h.received.some((m) => m['kind'] === 'auth-ok'))

    const answer = client.request({ type: 'hello' })
    await h.waitFor(() => h.received.some((m) => m['kind'] === 'request'))
    const req = h.received.find((m) => m['kind'] === 'request') as { id: number; command: unknown }
    expect(req.command).toEqual({ type: 'hello' })
    h.send({ kind: 'response', id: req.id, ok: true, result: { elevated: true } })
    expect(await answer).toEqual({ elevated: true })

    const failing = client.request({ type: 'winws.stop' })
    await h.waitFor(() => h.received.filter((m) => m['kind'] === 'request').length === 2)
    h.send({ kind: 'response', id: req.id + 1, ok: false, error: 'nothing to stop' })
    await expect(failing).rejects.toThrow('helper: nothing to stop')
  })

  it('drops a wrong token and keeps waiting for the real helper', async () => {
    const { pipe, token, listener, log } = await start()
    const bad = fake(pipe)
    bad.send({ kind: 'auth', token: 'f'.repeat(64) })
    await bad.waitFor(() => bad.closed)
    expect(bad.received).toEqual([]) // no auth-ok
    const good = fake(pipe)
    good.send({ kind: 'auth', token })
    await listener.helper
    expect(log.join('\n')).toContain('not the right token')
    expect(log.join('\n')).not.toContain(token)
  })

  it('drops a connection whose first message is not the token, and one that never speaks', async () => {
    const { pipe } = await start()
    const a = fake(pipe)
    a.send({ kind: 'request', id: 1, command: { type: 'hello' } })
    await a.waitFor(() => a.closed)
    const b = fake(pipe)
    b.socket.write('this is not json\n')
    await b.waitFor(() => b.closed)
    const c = fake(pipe)
    await c.waitFor(() => c.closed) // auth timeout
  })

  it('accepts exactly one helper: afterwards the pipe is gone and extra connections are refused', async () => {
    const { pipe, token, listener } = await start()
    const first = fake(pipe)
    first.send({ kind: 'auth', token })
    const client = await listener.helper
    await new Promise((r) => setTimeout(r, 50))
    // The server no longer listens. A second helper either cannot connect (error, or Windows
    // holds the connect while the one pipe instance is busy) or is dropped; it is never answered.
    const second = new FakeHelper(pipe)
    fakes.push(second)
    second.send({ kind: 'auth', token })
    await new Promise((r) => setTimeout(r, 400))
    expect(second.received).toEqual([])
    expect(client.isOpen()).toBe(true)
    expect(first.closed).toBe(false)
  })

  it('forwards events and tells the helper "bye" on close', async () => {
    const { pipe, token, listener } = await start()
    const h = fake(pipe)
    h.send({ kind: 'auth', token })
    const client = await listener.helper
    const got = new Promise((resolve) => client.on('event', resolve))
    h.send({ kind: 'event', event: { type: 'winws.output', stream: 'stdout', line: 'hello from winws' } })
    expect(await got).toEqual({ type: 'winws.output', stream: 'stdout', line: 'hello from winws' })
    client.close()
    await h.waitFor(() => h.received.some((m) => m['kind'] === 'bye'))
    await h.waitFor(() => h.closed)
    expect(client.isOpen()).toBe(false)
  })

  it('drops a helper that sends a malformed message after authenticating', async () => {
    const { pipe, token, listener } = await start()
    const h = fake(pipe)
    h.send({ kind: 'auth', token })
    const client = await listener.helper
    h.send({ kind: 'response', id: 1, ok: true, bogus: 1 })
    await h.waitFor(() => h.closed)
    await new Promise((r) => setTimeout(r, 50))
    expect(client.isOpen()).toBe(false)
  })

  it('close() before any helper connected rejects the wait and removes the pipe', async () => {
    const { pipe, listener } = await start()
    const waiting = listener.helper
    await listener.close()
    await expect(waiting).rejects.toThrow(/stopped waiting/)
    const code = await new Promise<string>((resolve) => {
      const s = net.connect(pipe)
      s.once('connect', () => resolve('connected'))
      s.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'))
    })
    expect(code).not.toBe('connected')
  })
})

/** A pretend app: a pipe server that behaves the way the real app side does. */
async function fakeApp(token: string, pipe: string = pipeName()): Promise<{ pipe: string; sockets: net.Socket[]; lines: Record<string, unknown>[]; close(): Promise<void> }> {
  const sockets: net.Socket[] = []
  const lines: Record<string, unknown>[] = []
  const server = net.createServer((s) => {
    sockets.push(s)
    s.setEncoding('utf8')
    let buf = ''
    s.on('data', (d: string) => {
      buf += d
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, i)) as Record<string, unknown>
        buf = buf.slice(i + 1)
        lines.push(msg)
        if (msg['kind'] === 'auth') {
          if (msg['token'] === token) s.write(JSON.stringify({ kind: 'auth-ok' }) + '\n')
          else s.destroy()
        }
      }
    })
    s.on('error', () => undefined)
  })
  await new Promise<void>((r) => server.listen(pipe, r))
  return {
    pipe,
    sockets,
    lines,
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy()
        server.close(() => r())
      })
  }
}

describe('helper side of the pipe (the helper connects and authenticates)', () => {
  const token = 'a'.repeat(64)

  it('sends the token first, waits for auth-ok, answers a request, rejects commands outside the allow-list, ends on bye', async () => {
    const app = await fakeApp(token)
    const log: string[] = []
    const handled: string[] = []
    const link = await connectToApp({
      pipePath: app.pipe,
      token,
      handle: async (c) => {
        handled.push(c.type)
        return { echoed: c.type }
      },
      log: (l) => log.push(l)
    })
    expect(app.lines[0]).toEqual({ kind: 'auth', token })
    const s = app.sockets[0] as net.Socket
    s.write(JSON.stringify({ kind: 'request', id: 7, command: { type: 'winws.status' } }) + '\n')
    s.write(JSON.stringify({ kind: 'request', id: 8, command: { type: 'exec', command: 'cmd.exe' } }) + '\n')
    await vi.waitFor(() => expect(app.lines.filter((m) => m['kind'] === 'response')).toHaveLength(2))
    const responses = app.lines.filter((m) => m['kind'] === 'response')
    expect(responses.find((m) => m['id'] === 7)).toMatchObject({ ok: true, result: { echoed: 'winws.status' } })
    const rejected = responses.find((m) => m['id'] === 8)
    expect(rejected).toMatchObject({ ok: false })
    expect(String((rejected as { error: string }).error)).toMatch(/rejected command/)
    expect(handled).toEqual(['winws.status'])
    s.write(JSON.stringify({ kind: 'bye' }) + '\n')
    expect(await link.closed).toMatch(/asked the helper to exit/)
    expect(log.join('\n')).not.toContain(token)
    await app.close()
  })

  it('gives up with a clear error when the app refuses the token', async () => {
    const app = await fakeApp('b'.repeat(64))
    await expect(
      connectToApp({ pipePath: app.pipe, token, handle: async () => ({}), log: () => undefined, connectTimeoutMs: 400, retryDelayMs: 50 })
    ).rejects.toThrow(/could not connect to the app's pipe/)
    await app.close()
  })

  it('retries while the pipe is missing, logs each error code, and gives up with a clear message', async () => {
    const log: string[] = []
    const err = await connectToApp({
      pipePath: pipeName(),
      token,
      handle: async () => ({}),
      log: (l) => log.push(l),
      connectTimeoutMs: 300,
      retryDelayMs: 50
    }).then(
      () => null,
      (e: unknown) => e as Error
    )
    expect(err?.message).toMatch(/could not connect to the app's pipe after \d+ attempts \(last error: ENOENT\)/)
    expect(log.filter((l) => l.includes('ENOENT')).length).toBeGreaterThan(1)
  })

  it('connects once the app creates the pipe late', async () => {
    const pipe = pipeName()
    const connecting = connectToApp({ pipePath: pipe, token, handle: async () => ({}), log: () => undefined, connectTimeoutMs: 3000, retryDelayMs: 40 })
    await new Promise((r) => setTimeout(r, 150))
    const server = net.createServer((s) => {
      s.setEncoding('utf8')
      s.on('data', () => s.write(JSON.stringify({ kind: 'auth-ok' }) + '\n'))
      s.on('error', () => undefined)
    })
    await new Promise<void>((r) => server.listen(pipe, r))
    const link = await connecting
    link.close()
    await link.closed
    await new Promise<void>((r) => server.close(() => r()))
  })
})

describe('runHelper with a fake app and fake handlers', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })
  const fakeActions = (stops: string[] = []): (() => { handle: () => Promise<unknown>; stopAll: () => Promise<void> }) => {
    return () => ({
      handle: async () => ({}),
      stopAll: async () => {
        stops.push('stopAll')
      }
    })
  }
  const setup = (): { dir: string; argv: string[]; log: HelperLog } => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-runhelper-'))
    dirs.push(dir)
    const argv = ['x.exe', '--admin-helper', `--data-dir=${dir}`, `--zapret-dir=${dir}`, `--winws-sha256=${'c'.repeat(64)}`]
    return { dir, argv, log: new HelperLog(path.join(dir, 'helper.log'), 'helper') }
  }

  it('exits 0 and stops what it started when the app disconnects', async () => {
    const { dir, argv, log } = setup()
    const session = newSession()
    const app = await fakeApp(session.token, session.pipe)
    writeSession(dir, session)
    const stops: string[] = []
    const exited = new Promise<number>((resolve) => {
      void runHelper(argv, resolve, { log, isElevated: async () => true, createActions: fakeActions(stops) })
    })
    await vi.waitFor(() => expect(app.lines[0]).toMatchObject({ kind: 'auth' }))
    expect(fs.existsSync(path.join(dir, 'helper-session.json'))).toBe(false) // read once, deleted
    app.sockets[0]?.destroy() // the app goes away
    expect(await exited).toBe(0)
    expect(stops).toEqual(['stopAll'])
    await app.close()
    const text = fs.readFileSync(path.join(dir, 'helper.log'), 'utf8')
    expect(text).toContain('helper starting')
    expect(text).toContain('pipe connect attempt 1: connected')
    expect(text).toContain('helper exiting with code 0')
    expect(text).not.toContain(session.token)
  })

  it('exits 1 with a logged reason when the app never creates the pipe', async () => {
    const { dir, argv, log } = setup()
    writeSession(dir, newSession())
    const exited = new Promise<number>((resolve) => {
      void runHelper(argv, resolve, { log, isElevated: async () => true, createActions: fakeActions(), connectTimeoutMs: 300 })
    })
    expect(await exited).toBe(1)
    const text = fs.readFileSync(path.join(dir, 'helper.log'), 'utf8')
    expect(text).toMatch(/could not connect to the app's pipe/)
    expect(text).toContain('ENOENT')
  })

  it('exits 1 when there is no session file', async () => {
    const { dir, argv, log } = setup()
    const exited = new Promise<number>((resolve) => {
      void runHelper(argv, resolve, { log, isElevated: async () => true, createActions: fakeActions() })
    })
    expect(await exited).toBe(1)
    expect(fs.readFileSync(path.join(dir, 'helper.log'), 'utf8')).toMatch(/no helper session file/)
  })
})

describe('helper log', () => {
  it('rotates at its size limit and never writes a 64-digit hex token', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-log-'))
    try {
      const file = path.join(dir, 'helper.log')
      const log = new HelperLog(file, 'app', 400)
      log.info(`token ${'d'.repeat(64)} should be masked`)
      expect(fs.readFileSync(file, 'utf8')).toContain('<hex64>')
      expect(fs.readFileSync(file, 'utf8')).not.toContain('d'.repeat(64))
      for (let i = 0; i < 20; i++) log.info(`line ${i} ${'x'.repeat(40)}`)
      expect(fs.existsSync(`${file}.1`)).toBe(true)
      expect(fs.statSync(file).size).toBeLessThan(800)
      expect(redact('a'.repeat(63))).toBe('a'.repeat(63))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('first-run setup command builder', () => {
  const spec: HelperLaunchSpec = {
    exePath: 'C:\\Program Files\\Game Control Center\\Game Control Center.exe',
    appPath: null,
    dataDir: 'C:\\Users\\Owner\\AppData\\Roaming\\game-control-center',
    zapretDir: 'C:\\zapret-v72.10',
    winwsSha256: 'a'.repeat(64)
  }
  const sid = 'S-1-5-21-2195970716-2979504007-4125265674-1001'

  it('quotes arguments the way Windows parses them', () => {
    expect(quoteArg('plain')).toBe('plain')
    expect(quoteArg('with space')).toBe('"with space"')
    expect(quoteArg('C:\\dir with space\\')).toBe('"C:\\dir with space\\\\"')
    expect(quoteArg('say "hi"')).toBe('"say \\"hi\\""')
    expect(psQuote("it's")).toBe("'it''s'")
    expect(xmlEscape('<a & "b">')).toBe('&lt;a &amp; &quot;b&quot;&gt;')
  })

  it('builds the helper command line', () => {
    expect(buildHelperArguments({ ...spec, dataDir: 'C:\\Users\\Owner Name\\AppData\\Roaming\\game-control-center' })).toBe(
      '--admin-helper "--data-dir=C:\\Users\\Owner Name\\AppData\\Roaming\\game-control-center" --zapret-dir=C:\\zapret-v72.10 --winws-sha256=' +
        'a'.repeat(64)
    )
    expect(buildHelperArguments({ ...spec, appPath: 'C:\\dev\\gcc' }).startsWith('C:\\dev\\gcc --admin-helper')).toBe(true)
  })

  it('builds a task XML with highest privileges, no trigger and no time limit', () => {
    const xml = buildHelperTaskXml(spec, sid)
    expect(xml).toContain('<RunLevel>HighestAvailable</RunLevel>')
    expect(xml).toContain(`<UserId>${sid}</UserId>`)
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>')
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>')
    expect(xml).not.toContain('<Triggers>')
    expect(xml).toContain('<Command>C:\\Program Files\\Game Control Center\\Game Control Center.exe</Command>')
    expect(xml).toContain('--admin-helper')
    expect(() => buildHelperTaskXml(spec, 'S-1-5-18')).toThrow(/SID/)
    expect(() => buildHelperTaskXml({ ...spec, winwsSha256: 'nope' }, sid)).toThrow(/hash/)
    expect(() => buildHelperTaskXml({ ...spec, winwsSha256: null }, sid)).toThrow(/together/)
    expect(() => buildHelperTaskXml({ ...spec, zapretDir: null }, sid)).toThrow(/together/)
  })

  it('builds a task without Zapret: no Zapret folder and no winws pin in its arguments', () => {
    const xml = buildHelperTaskXml({ ...spec, zapretDir: null, winwsSha256: null }, sid)
    expect(xml).toContain('<RunLevel>HighestAvailable</RunLevel>')
    expect(xml).toContain('--admin-helper')
    expect(xml).not.toContain('--zapret-dir')
    expect(xml).not.toContain('--winws-sha256')
  })

  it('builds the elevated install script around schtasks /create /xml', () => {
    const script = buildInstallScript(buildHelperTaskXml(spec, sid), '0123456789abcdef')
    expect(script).toContain(`schtasks.exe /create /tn '${HELPER_TASK_NAME}' /xml $path /f`)
    expect(script).toContain('$env:SystemRoot')
    expect(script).toContain('Remove-Item')
    expect(() => buildInstallScript('<x/>', 'bad')).toThrow(/nonce/)
    expect(buildUninstallScript()).toContain(`schtasks.exe /delete /tn '${HELPER_TASK_NAME}' /f`)
  })

  it('wraps it in Start-Process -Verb RunAs with an encoded command', () => {
    const args = buildElevationArgs('exit 0')
    const cmd = args[args.length - 1] as string
    expect(cmd).toContain('Start-Process')
    expect(cmd).toContain('-Verb RunAs')
    expect(cmd).toContain('-Wait')
    expect(cmd).toContain(encodePowerShell('exit 0'))
    expect(Buffer.from(encodePowerShell('exit 0'), 'base64').toString('utf16le')).toBe('exit 0')
  })

  it('reads the user SID from whoami', () => {
    expect(parseWhoamiSid(`"desktop\\owner","${sid}"\r\n`)).toBe(sid)
    expect(() => parseWhoamiSid('nothing')).toThrow()
  })
})

describe('helper session handoff and arguments', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })

  it('writes a fresh pipe + token, and the helper takes it exactly once', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-session-'))
    dirs.push(dir)
    const s = newSession()
    expect(s.token).toMatch(/^[0-9a-f]{64}$/)
    expect(newSession().token).not.toBe(s.token)
    writeSession(dir, s)
    expect(takeSession(dir)).toEqual(s)
    expect(() => takeSession(dir)).toThrow(/no helper session file/)
  })

  it('rejects stale session files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-session-'))
    dirs.push(dir)
    writeSession(dir, newSession(new Date('2020-01-01T00:00:00Z')))
    expect(() => takeSession(dir)).toThrow(/stale/)
  })

  it('parses helper arguments strictly', () => {
    const argv = ['x.exe', '--admin-helper', '--data-dir=C:\\d', '--zapret-dir=C:\\z', `--winws-sha256=${'B'.repeat(64)}`]
    expect(parseHelperArgs(argv)).toEqual({ dataDir: 'C:\\d', zapretDir: 'C:\\z', winwsSha256: 'b'.repeat(64) })
    // Set up without Zapret: no pin at all is allowed; half a pin is not.
    expect(parseHelperArgs(argv.slice(0, 3))).toEqual({ dataDir: 'C:\\d', zapretDir: null, winwsSha256: null })
    expect(() => parseHelperArgs(argv.slice(0, 4))).toThrow(/together, or neither/)
    expect(() => parseHelperArgs([...argv.slice(0, 3), argv[4] as string])).toThrow(/together, or neither/)
    expect(() => parseHelperArgs(argv.slice(1).filter((a) => !a.startsWith('--data-dir')))).toThrow(/data-dir/)
    expect(() => parseHelperArgs([...argv, '--data-dir=C:\\e'])).toThrow(/exactly one/)
    expect(() => parseHelperArgs([...argv, `--winws-sha256=${'c'.repeat(64)}`])).toThrow(/exactly one/)
    expect(() => parseHelperArgs(argv.map((a) => (a.startsWith('--data-dir') ? '--data-dir=relative' : a)))).toThrow(/absolute/)
  })

  it('detects elevation from whoami /groups', () => {
    expect(isElevatedFromWhoami('"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""')).toBe(true)
    expect(isElevatedFromWhoami('"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""')).toBe(false)
  })
})

describe('winws.exe check when a bypass starts (against the pin in the helper task)', () => {
  const made: string[] = []
  afterEach(() => {
    for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })
  const zapretWith = (content: string | null): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-pin-'))
    made.push(dir)
    if (content !== null) {
      const exe = winwsExePath(dir)
      fs.mkdirSync(path.dirname(exe), { recursive: true })
      fs.writeFileSync(exe, content)
    }
    return dir
  }
  const sha = (text: string): string => crypto.createHash('sha256').update(text).digest('hex')

  it('a file that matches the pin passes and the pinned folder is what winws runs from', () => {
    const dir = zapretWith('imported winws')
    expect(verifyPinnedWinws(dir, sha('imported winws'))).toBe(dir)
  })

  it('a file that differs from the pin is refused', () => {
    const dir = zapretWith('swapped by another program')
    expect(() => verifyPinnedWinws(dir, sha('imported winws'))).toThrow(/differs from the file pinned in the admin helper/)
  })

  it('no pin (helper set up without Zapret) refuses and points to the Zapret import', () => {
    expect(() => verifyPinnedWinws(null, null)).toThrow(/No winws\.exe is pinned.*Import Zapret on the Bypass page/)
    // half a pin is never trusted either
    expect(() => verifyPinnedWinws(zapretWith('x'), null)).toThrow(/No winws\.exe is pinned/)
  })

  it('a pinned file that is gone is refused with its path', () => {
    const dir = zapretWith(null)
    expect(() => verifyPinnedWinws(dir, sha('imported winws'))).toThrow(winwsExePath(dir))
  })
})
