import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { helperCommandSchema, LineSplitter, MAX_LINE_BYTES, type HelperCommand } from '../src/main/helper/protocol'
import { startHelperServer, tokensEqual, type HelperServer } from '../src/main/helper/server'
import { HelperClient } from '../src/main/helper/client'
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

describe('helper pipe server + client', () => {
  let server: HelperServer | null = null
  afterEach(async () => {
    await server?.close()
    server = null
  })

  const start = async (onGone: () => void = () => undefined): Promise<{ pipe: string; token: string; seen: HelperCommand[] }> => {
    const pipe = `\\\\.\\pipe\\gcc-test-${crypto.randomBytes(6).toString('hex')}`
    const token = crypto.randomBytes(32).toString('hex')
    const seen: HelperCommand[] = []
    server = await startHelperServer({
      pipePath: pipe,
      token,
      handle: async (cmd) => {
        seen.push(cmd)
        if (cmd.type === 'winws.stop') throw new Error('nothing to stop')
        return { echoed: cmd.type }
      },
      onClientGone: onGone,
      authTimeoutMs: 500
    })
    return { pipe, token, seen }
  }

  it('runs allowed commands for a client with the right token', async () => {
    const { pipe, token, seen } = await start()
    const client = await HelperClient.connect(pipe, token)
    const r = await client.request({ type: 'hello' })
    expect(r).toEqual({ echoed: 'hello' })
    expect(seen).toEqual([{ type: 'hello' }])
    await expect(client.request({ type: 'winws.stop' })).rejects.toThrow('helper: nothing to stop')
    client.close()
  })

  it('refuses a wrong token', async () => {
    const { pipe } = await start()
    await expect(HelperClient.connect(pipe, 'f'.repeat(64))).rejects.toThrow(/refused|closed/)
  })

  it('rejects commands outside the allow-list without running them', async () => {
    const { pipe, token, seen } = await start()
    const client = await HelperClient.connect(pipe, token)
    // Bypass the typed API on purpose to send an arbitrary command.
    const bad = { type: 'exec', command: 'cmd.exe /c calc' } as unknown as HelperCommand
    await expect(client.request(bad)).rejects.toThrow(/rejected command/)
    expect(seen).toEqual([])
    client.close()
  })

  it('accepts only one client per session', async () => {
    const { pipe, token } = await start()
    const first = await HelperClient.connect(pipe, token)
    await expect(HelperClient.connect(pipe, token)).rejects.toThrow()
    first.close()
  })

  it('drops connections that never authenticate, and garbage', async () => {
    const { pipe } = await start()
    const closed = await new Promise<boolean>((resolve) => {
      const s = net.connect(pipe)
      s.on('close', () => resolve(true))
      s.on('error', () => undefined)
      s.write('this is not json\n')
    })
    expect(closed).toBe(true)
  })

  it('tells the helper when the client goes away and forwards events', async () => {
    let gone = false
    const { pipe, token } = await start(() => {
      gone = true
    })
    const client = await HelperClient.connect(pipe, token)
    const got = new Promise((resolve) => client.on('event', resolve))
    server?.emit({ type: 'winws.output', stream: 'stdout', line: 'hello from winws' })
    expect(await got).toEqual({ type: 'winws.output', stream: 'stdout', line: 'hello from winws' })
    client.close()
    await new Promise((r) => setTimeout(r, 100))
    expect(gone).toBe(true)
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
    expect(() => parseHelperArgs(argv.slice(0, 3))).toThrow(/zapret-dir/)
    expect(() => parseHelperArgs([...argv, '--data-dir=C:\\e'])).toThrow(/exactly one/)
    expect(() => parseHelperArgs(argv.map((a) => (a.startsWith('--data-dir') ? '--data-dir=relative' : a)))).toThrow(/absolute/)
  })

  it('detects elevation from whoami /groups', () => {
    expect(isElevatedFromWhoami('"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""')).toBe(true)
    expect(isElevatedFromWhoami('"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""')).toBe(false)
  })
})
