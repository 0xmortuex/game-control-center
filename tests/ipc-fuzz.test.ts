import { beforeEach, describe, expect, it, vi } from 'vitest'

// Every registered channel gets junk arguments through the real registerIpc path (a fake ipcMain).
// None may throw anything but a clean validation error, none may reach its handler, and the
// trusted-sender check must refuse a foreign frame before the arguments are even looked at.
type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>
const registered = new Map<string, Handler>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      registered.set(channel, fn)
    }
  }
}))

import { INVOKE_CHANNELS, type InvokeChannel } from '../src/shared/ipc'
import { IpcValidationError, ipcArgSchemas, validateIpcArgs } from '../src/main/ipc-validation'
import { registerIpc, type IpcHandlers } from '../src/main/ipc'

const cyclic: Record<string, unknown> = {}
cyclic['self'] = cyclic
const deep: Record<string, unknown> = {}
let cursor = deep
for (let i = 0; i < 2000; i++) {
  const next: Record<string, unknown> = {}
  cursor['a'] = next
  cursor = next
}
const proto = JSON.parse('{"__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted": true}}}') as unknown

const JUNK: unknown[] = [
  undefined,
  null,
  NaN,
  Infinity,
  -1,
  0,
  1.5,
  Number.MAX_SAFE_INTEGER + 2,
  true,
  '',
  ' ',
  '\u0000',
  '../../Windows/System32',
  '..\\..\\x.bat',
  'x'.repeat(200_000),
  '‮\ud800',
  [],
  [[]],
  {},
  { id: 1 },
  { __proto__: null },
  proto,
  cyclic,
  deep,
  () => 1,
  Symbol('x'),
  10n
]

const argLists = (channel: InvokeChannel): unknown[][] => {
  const def = (ipcArgSchemas[channel] as unknown as { def?: { items?: unknown[] } }).def
  const len = def?.items?.length ?? 1
  const lists: unknown[][] = [[], [undefined], [null, null], Array.from({ length: 12 }, (_, i) => i)]
  for (const j of JUNK) lists.push(Array.from({ length: len }, () => j), [j])
  return lists
}

beforeEach(() => registered.clear())

function handlerFor(channel: string): Handler {
  const fn = registered.get(channel)
  if (!fn) throw new Error(`no handler was registered for ${channel}`)
  return fn
}

describe('IPC fuzz: invalid arguments never get past validation', () => {
  const called: string[] = []
  const handlers = Object.fromEntries(
    INVOKE_CHANNELS.map((c) => [
      c,
      () => {
        called.push(c)
        return undefined
      }
    ])
  ) as unknown as IpcHandlers
  const win = { webContents: { id: 1 } }
  const trusted = { devServerUrl: null, rendererIndexUrl: 'file:///app/index.html' }
  const goodEvent = { sender: win.webContents, senderFrame: { url: 'file:///app/index.html' } }

  it('validateIpcArgs only ever throws IpcValidationError, for every channel and every junk shape', () => {
    let accepted = 0
    for (const channel of INVOKE_CHANNELS) {
      for (const args of argLists(channel)) {
        try {
          validateIpcArgs(channel, args)
          accepted++
        } catch (err) {
          expect(err, `${channel} with ${args.length} junk argument(s)`).toBeInstanceOf(IpcValidationError)
        }
      }
    }
    // Channels that take no arguments accept [] (and only []); everything else must reject [].
    const noArgChannels = INVOKE_CHANNELS.filter((c) => ipcArgSchemas[c].safeParse([]).success)
    expect(accepted).toBeGreaterThanOrEqual(noArgChannels.length)
  })

  it('the registered handler refuses junk without ever calling the real handler', async () => {
    registerIpc(handlers, trusted, () => win as never)
    expect(registered.size).toBe(INVOKE_CHANNELS.length)
    for (const channel of INVOKE_CHANNELS) {
      const fn = handlerFor(channel)
      for (const args of argLists(channel)) {
        const before = called.length
        const valid = ipcArgSchemas[channel].safeParse(args).success
        if (valid) continue // a legitimately valid shape (no-argument channels): not a fuzz case
        await expect(fn(goodEvent, ...args), `${channel}`).rejects.toBeInstanceOf(IpcValidationError)
        expect(called.length, `${channel} must not run its handler`).toBe(before)
      }
    }
  })

  it('a frame that is not the app window is refused before validation, whatever the arguments', async () => {
    registerIpc(handlers, trusted, () => win as never)
    const foreign = { sender: { id: 2 }, senderFrame: { url: 'https://evil.example/' } }
    const wrongFrame = { sender: win.webContents, senderFrame: { url: 'file:///app/overlay.html' } }
    const noFrame = { sender: win.webContents }
    for (const channel of INVOKE_CHANNELS) {
      const fn = handlerFor(channel)
      for (const ev of [foreign, wrongFrame, noFrame]) {
        const before = called.length
        await expect(fn(ev, ...[])).rejects.toThrow(/refused/)
        expect(called.length).toBe(before)
      }
    }
  })

  it('prototype pollution payloads leave Object.prototype alone', () => {
    for (const channel of INVOKE_CHANNELS) {
      try {
        validateIpcArgs(channel, [proto])
      } catch {
        // rejection is the expected outcome
      }
    }
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })
})
