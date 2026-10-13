import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InvalidDataFileError } from '../src/main/json-file'
import { NETQ_FILE, NetqStore, migrateNetqFile } from '../src/main/netq/store'
import { DEFAULT_NETQ_TARGETS, defaultNetqFile, netqFileSchema, netqTargetInputSchema } from '../src/shared/netq'

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-netq-store-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('NetqStore', () => {
  it('returns the defaults when there is no file, and does not create one by reading', () => {
    const store = new NetqStore(dir)
    expect(store.read()).toEqual(defaultNetqFile())
    expect(fs.existsSync(path.join(dir, NETQ_FILE))).toBe(false)
  })

  it('defaults are three TCP targets and the setting is off', () => {
    const d = defaultNetqFile()
    expect(d.targets).toHaveLength(3)
    expect(d.targets.every((t) => t.method === 'tcp' && t.port === 443)).toBe(true)
    expect(d.settings.monitorWhileGame).toBe(false)
    expect(netqFileSchema.safeParse(d).success).toBe(true)
    expect(DEFAULT_NETQ_TARGETS.map((t) => t.host)).toEqual(['1.1.1.1', '8.8.8.8', '9.9.9.9'])
  })

  it('round-trips a file', () => {
    const store = new NetqStore(dir)
    const f = defaultNetqFile()
    f.gameServers = { 'my-game': [{ host: 'game.example.com', port: 27015 }, { host: '10.0.0.5', port: null }] }
    f.settings.monitorWhileGame = true
    store.write(f)
    expect(new NetqStore(dir).read()).toEqual(f)
  })

  it('refuses to write something that does not match the schema', () => {
    const store = new NetqStore(dir)
    const f = defaultNetqFile()
    f.targets = []
    expect(() => store.write(f)).toThrow()
    expect(fs.existsSync(path.join(dir, NETQ_FILE))).toBe(false)
  })

  it('raises, and leaves the file alone, for a file that is not valid', () => {
    const file = path.join(dir, NETQ_FILE)
    fs.writeFileSync(file, '{ not json')
    expect(() => new NetqStore(dir).read()).toThrow(InvalidDataFileError)
    fs.writeFileSync(file, JSON.stringify({ version: 1, targets: [], gameServers: {}, settings: { monitorWhileGame: false } }))
    expect(() => new NetqStore(dir).read()).toThrow(/targets/)
    expect(fs.readFileSync(file, 'utf8')).toContain('"targets": []'.replace(': ', ':'))
  })

  it('says a newer app wrote the file instead of dropping its data', () => {
    expect(() => migrateNetqFile({ version: 2 }, 'netq.json')).toThrow(/newer version/)
  })

  it('rejects a missing or odd version', () => {
    expect(() => migrateNetqFile({}, 'netq.json')).toThrow(/version/)
    expect(() => migrateNetqFile({ version: 0 }, 'netq.json')).toThrow(/version/)
    expect(() => migrateNetqFile([], 'netq.json')).toThrow(/not an object/)
  })

  it('rejects unknown keys and duplicate target ids', () => {
    const f = defaultNetqFile()
    expect(netqFileSchema.safeParse({ ...f, extra: 1 }).success).toBe(false)
    expect(netqFileSchema.safeParse({ ...f, targets: [...f.targets, f.targets[0]] }).success).toBe(false)
  })
})

describe('target input schema', () => {
  it('needs a port for TCP and none for ICMP', () => {
    expect(netqTargetInputSchema.safeParse({ label: 'x', host: 'a.example', method: 'tcp', port: 443 }).success).toBe(true)
    expect(netqTargetInputSchema.safeParse({ label: 'x', host: 'a.example', method: 'icmp', port: null }).success).toBe(true)
    expect(netqTargetInputSchema.safeParse({ label: 'x', host: 'a b', method: 'icmp', port: null }).success).toBe(false)
    expect(netqTargetInputSchema.safeParse({ label: 'x', host: 'a.example', method: 'tcp', port: 70000 }).success).toBe(false)
  })
  it('the stored target refuses a TCP target without a port', () => {
    const f = defaultNetqFile()
    f.targets = [{ id: 'x', label: 'x', host: 'a.example', method: 'tcp', port: null }]
    expect(netqFileSchema.safeParse(f).success).toBe(false)
    f.targets = [{ id: 'x', label: 'x', host: 'a.example', method: 'icmp', port: 80 }]
    expect(netqFileSchema.safeParse(f).success).toBe(false)
  })
})
