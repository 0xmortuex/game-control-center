import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExtraStore } from '../src/main/zapret/extra-store'
import {
  applyOp,
  coveredBy,
  HostlistError,
  HostlistService,
  MAX_EDITABLE_BYTES,
  normalizeHostInput,
  parseHostlist,
  robloxCoverage,
  searchLines,
  splitInputs
} from '../src/main/zapret/hostlist'
import { HOSTLIST_HISTORY_LIMIT } from '../src/shared/zapret'

describe('host input validation', () => {
  it('lower-cases and accepts plain domains', () => {
    expect(normalizeHostInput('Roblox.COM')).toEqual({ host: 'roblox.com' })
    expect(normalizeHostInput('  cdn.discordapp.com  ')).toEqual({ host: 'cdn.discordapp.com' })
    expect(normalizeHostInput('xn--e1afmkfd.xn--p1ai')).toEqual({ host: 'xn--e1afmkfd.xn--p1ai' })
  })

  it('takes the host out of an address the owner typed', () => {
    expect(normalizeHostInput('https://www.Example.com/some/path?x=1#y')).toEqual({ host: 'www.example.com' })
    expect(normalizeHostInput('example.org:8443/login')).toEqual({ host: 'example.org' })
    expect(normalizeHostInput('*.example.net')).toEqual({ host: 'example.net' })
    expect(normalizeHostInput('example.net.')).toEqual({ host: 'example.net' })
  })

  it('rejects what is not a domain, with the reason', () => {
    const reason = (s: string): string => {
      const r = normalizeHostInput(s)
      if (!('reason' in r)) throw new Error(`"${s}" was accepted as ${r.host}`)
      return r.reason
    }
    expect(reason('')).toBe('empty')
    expect(reason('two words.com')).toMatch(/space/)
    expect(reason('192.168.1.1')).toMatch(/IP address/)
    expect(reason('localhost')).toMatch(/needs a dot/)
    expect(reason('bad_host.example.com')).toMatch(/not a valid domain/)
    expect(reason('-bad.example.com')).toMatch(/not a valid domain/)
    expect(reason('example.c0m')).toMatch(/top-level/)
    expect(reason('https://user:pw@example.com/')).toMatch(/user name/)
  })

  it('splits pasted text, dropping comments', () => {
    expect(splitInputs('# my sites\nroblox.com, rbxcdn.com\n  discord.com # chat\n\n')).toEqual(['roblox.com', 'rbxcdn.com', 'discord.com'])
  })
})

describe('parsing and editing text', () => {
  const sample = '# Roblox\nroblox.com\n\nrbxcdn.com\n'

  it('classifies lines and keeps their text', () => {
    const lines = parseHostlist('# note\n\nRoblox.com\n$odd line\n10.0.0.1\n')
    expect(lines.map((l) => l.kind)).toEqual(['comment', 'blank', 'host', 'other', 'other'])
    expect(lines[2]).toMatchObject({ host: 'roblox.com', text: 'Roblox.com' })
  })

  it('adds new domains at the end, de-duplicated and lower-cased, keeping comments and blank lines', () => {
    const r = applyOp(sample, { kind: 'add', inputs: ['NEW.example.com', 'roblox.com', 'new.example.com', 'bad host', 'https://Other.example.org/x'] })
    expect(r.added).toEqual(['new.example.com', 'other.example.org'])
    expect(r.alreadyThere).toEqual(['roblox.com', 'new.example.com'])
    expect(r.rejected).toEqual([{ input: 'bad host', reason: 'contains a space' }])
    expect(r.text).toBe('# Roblox\nroblox.com\n\nrbxcdn.com\nnew.example.com\nother.example.org\n')
  })

  it('does not rewrite anything when nothing was added', () => {
    const r = applyOp(sample, { kind: 'add', inputs: ['roblox.com'] })
    expect(r.text).toBe(sample)
    expect(r.added).toEqual([])
  })

  it('preserves CRLF line endings, a missing final newline and a byte-order mark', () => {
    expect(applyOp('a.example.com\r\nb.example.com\r\n', { kind: 'add', inputs: ['c.example.com'] }).text).toBe('a.example.com\r\nb.example.com\r\nc.example.com\r\n')
    expect(applyOp('a.example.com\nb.example.com', { kind: 'add', inputs: ['c.example.com'] }).text).toBe('a.example.com\nb.example.com\nc.example.com\n')
    expect(applyOp('\uFEFFa.example.com\n', { kind: 'add', inputs: ['c.example.com'] }).text).toBe('\uFEFFa.example.com\nc.example.com\n')
    expect(applyOp('', { kind: 'add', inputs: ['c.example.com'] }).text).toBe('c.example.com\n')
  })

  it('removes domains (any case), leaving every other line untouched', () => {
    const text = '# keep me\nA.example.com\nb.example.com\n\n$special\nA.EXAMPLE.com\n'
    const r = applyOp(text, { kind: 'remove', hosts: ['a.example.com', 'zzz.example.com'] })
    expect(r.removed).toEqual(['a.example.com'])
    expect(r.notFound).toEqual(['zzz.example.com'])
    expect(r.text).toBe('# keep me\nb.example.com\n\n$special\n')
  })
})

describe('search, coverage and the Roblox preset', () => {
  it('searches lines case-insensitively', () => {
    const lines = parseHostlist('# Discord\ndiscord.com\nroblox.com\n')
    expect(searchLines(lines, 'DISCORD').map((l) => l.text)).toEqual(['# Discord', 'discord.com'])
    expect(searchLines(lines, '  ')).toHaveLength(3)
  })

  it('a parent domain covers its subdomains, the way winws applies a hostlist', () => {
    expect(coveredBy(['roblox.com'], 'www.roblox.com')).toBe('roblox.com')
    expect(coveredBy(['roblox.com'], 'notroblox.com')).toBeNull()
    expect(coveredBy(['rbxcdn.com'], 'roblox.com')).toBeNull()
  })

  it('shows which Roblox hosts are there and which are missing, without adding any', () => {
    expect(robloxCoverage(['roblox.com'])).toEqual([
      { host: 'roblox.com', present: true, by: 'roblox.com' },
      { host: 'rbxcdn.com', present: false, by: null }
    ])
  })
})

describe('HostlistService (files, history, undo)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })
  function setup(content = '# lists\nroblox.com\nrbxcdn.com\n'): { dir: string; svc: HostlistService; extra: ExtraStore; file: string; extraFile: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-hostlist-'))
    dirs.push(root)
    const dir = path.join(root, 'lists')
    fs.mkdirSync(dir)
    const file = path.join(dir, 'list.txt')
    fs.writeFileSync(file, content)
    const extraFile = path.join(root, 'bypass-extra.json')
    const extra = new ExtraStore(extraFile)
    let n = 0
    const svc = new HostlistService({ dir: () => dir, extra, now: () => new Date('2026-10-12T10:00:00Z'), id: () => `e${++n}` })
    return { dir, svc, extra, file, extraFile }
  }

  it('lists files and views one with the Roblox coverage', () => {
    const { svc } = setup()
    expect(svc.lists()).toEqual([{ file: 'list.txt', hosts: 2, sizeBytes: Buffer.byteLength('# lists\nroblox.com\nrbxcdn.com\n') }])
    const v = svc.view('list.txt')
    expect(v.hosts).toEqual(['roblox.com', 'rbxcdn.com'])
    expect(v.robloxCoverage.every((c) => c.present)).toBe(true)
  })

  it('edits the file, records the edit and undoes it', () => {
    const { svc, file, extra } = setup()
    const r = svc.edit('list.txt', { kind: 'add', inputs: ['example.com'] })
    expect(r.changed).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe('# lists\nroblox.com\nrbxcdn.com\nexample.com\n')
    expect(r.historyCount).toBe(1)
    expect(extra.get().hostlistHistory[0]).toMatchObject({ list: 'list.txt', label: 'Added example.com' })

    const u = svc.undo()
    expect(u.label).toBe('Added example.com')
    expect(fs.readFileSync(file, 'utf8')).toBe('# lists\nroblox.com\nrbxcdn.com\n')
    expect(u.historyCount).toBe(0)
    expect(() => svc.undo()).toThrow(/no edit to undo/)
  })

  it('a no-op edit leaves the file and the history alone', () => {
    const { svc, file } = setup()
    const before = fs.statSync(file).mtimeMs
    const r = svc.edit('list.txt', { kind: 'add', inputs: ['roblox.com'] })
    expect(r.changed).toBe(false)
    expect(r.alreadyThere).toEqual(['roblox.com'])
    expect(r.historyCount).toBe(0)
    expect(fs.statSync(file).mtimeMs).toBe(before)
  })

  it('keeps only the last 10 edits and undoes them newest first', () => {
    const { svc, file } = setup('a.example.com\n')
    for (let i = 1; i <= 12; i++) svc.edit('list.txt', { kind: 'add', inputs: [`h${i}.example.com`] })
    expect(svc.historyCount()).toBe(HOSTLIST_HISTORY_LIMIT)
    for (let i = 0; i < HOSTLIST_HISTORY_LIMIT; i++) svc.undo()
    // The two oldest edits fell off the history, so the file keeps them.
    expect(fs.readFileSync(file, 'utf8')).toBe('a.example.com\nh1.example.com\nh2.example.com\n')
    expect(() => svc.undo()).toThrow(HostlistError)
  })

  it('refuses to undo over a change made outside the app', () => {
    const { svc, file } = setup()
    svc.edit('list.txt', { kind: 'add', inputs: ['example.com'] })
    fs.appendFileSync(file, 'edited-by-hand.example\n')
    expect(() => svc.undo()).toThrow(/changed outside the app/)
    expect(fs.readFileSync(file, 'utf8')).toContain('edited-by-hand.example')
    expect(svc.historyCount()).toBe(1)
  })

  it('only touches files that exist in the lists folder, by plain name', () => {
    const { svc } = setup()
    expect(() => svc.view('../secrets.txt')).toThrow(/not a hostlist file name/)
    expect(() => svc.view('notes.txt')).toThrow(/not in the app's lists folder/)
    expect(() => svc.edit('C:\\Windows\\win.ini', { kind: 'add', inputs: ['a.example.com'] })).toThrow(HostlistError)
  })

  it('refuses to edit a list too large to keep in the history, but still shows its name', () => {
    const { svc, dir } = setup()
    fs.writeFileSync(path.join(dir, 'big.txt'), 'a.example.com\n'.repeat(Math.ceil(MAX_EDITABLE_BYTES / 14) + 10))
    expect(() => svc.edit('big.txt', { kind: 'add', inputs: ['b.example.com'] })).toThrow(/too large to edit here/)
    expect(svc.lists().map((l) => l.file)).toContain('big.txt')
  })

  it('history survives a restart (it is in bypass-extra.json)', () => {
    const { svc, extraFile } = setup()
    svc.edit('list.txt', { kind: 'add', inputs: ['example.com'] })
    const reopened = new ExtraStore(extraFile)
    expect(reopened.get().hostlistHistory).toHaveLength(1)
  })
})
