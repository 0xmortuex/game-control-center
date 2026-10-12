import { describe, expect, it } from 'vitest'
import { IpcValidationError, ipcArgSchemas, isTrustedSenderUrl, validateIpcArgs } from '../src/main/ipc-validation'
import { INVOKE_CHANNELS, EVENT_CHANNELS } from '../src/shared/ipc'
import { createDefaultData } from '../src/main/store'

describe('IPC allow-list and argument validation', () => {
  it('has exactly one schema per allowed channel', () => {
    expect(Object.keys(ipcArgSchemas).sort()).toEqual([...INVOKE_CHANNELS].sort())
    expect(new Set(INVOKE_CHANNELS).size).toBe(INVOKE_CHANNELS.length)
    expect(new Set(EVENT_CHANNELS).size).toBe(EVENT_CHANNELS.length)
  })

  it('rejects unknown channels', () => {
    expect(() => validateIpcArgs('shell:exec' as never, [])).toThrow(/unknown IPC channel/)
  })

  it('rejects extra or missing arguments', () => {
    expect(() => validateIpcArgs('data:get', [1])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('bypass:start', [])).toThrow(IpcValidationError)
    expect(validateIpcArgs('data:get', [])).toEqual([])
  })

  it('validates ids, enums and numbers', () => {
    expect(validateIpcArgs('bypass:start', ['roblox'])).toEqual(['roblox'])
    expect(() => validateIpcArgs('bypass:start', ['../../evil'])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('gamma:apply', ['blinding'])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('network:setDns', [3, 'evil-dns'])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('network:setDns', [-3, 'google'])).toThrow(IpcValidationError)
    expect(validateIpcArgs('network:setDns', [3, 'quad9'])).toEqual([3, 'quad9'])
  })

  it('only reads .bat files by bare name', () => {
    expect(validateIpcArgs('bypass:readBat', ['roblox.bat'])).toEqual(['roblox.bat'])
    expect(() => validateIpcArgs('bypass:readBat', ['..\\..\\Windows\\x.bat'])).toThrow()
    expect(() => validateIpcArgs('bypass:readBat', ['C:\\x.bat'])).toThrow()
    expect(() => validateIpcArgs('bypass:readBat', ['notes.txt'])).toThrow()
  })

  it('validates whole objects strictly', () => {
    const game = createDefaultData().games[0]
    expect(validateIpcArgs('games:save', [game as never])).toEqual([game])
    expect(() => validateIpcArgs('games:save', [{ ...game, sneaky: true } as never])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('settings:update', [{ theme: 'neon' } as never])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('settings:update', [{ unknownKey: 1 } as never])).toThrow(IpcValidationError)
    expect(validateIpcArgs('settings:update', [{ theme: 'light' }])).toEqual([{ theme: 'light' }])
  })
})

describe('trusted sender check', () => {
  it('accepts only the app page', () => {
    const prod = { devServerUrl: null, rendererIndexUrl: 'file:///C:/app/out/renderer/index.html' }
    expect(isTrustedSenderUrl('file:///C:/app/out/renderer/index.html', prod)).toBe(true)
    expect(isTrustedSenderUrl('file:///C:/app/out/renderer/index.html#/games', prod)).toBe(true)
    expect(isTrustedSenderUrl('file:///C:/app/out/renderer/overlay.html', prod)).toBe(false)
    expect(isTrustedSenderUrl('https://evil.example/', prod)).toBe(false)
    const dev = { devServerUrl: 'http://localhost:5173', rendererIndexUrl: '' }
    expect(isTrustedSenderUrl('http://localhost:5173/', dev)).toBe(true)
    expect(isTrustedSenderUrl('http://localhost:5173/overlay.html', dev)).toBe(false)
    expect(isTrustedSenderUrl('http://localhost:5174/', dev)).toBe(false)
  })
})
