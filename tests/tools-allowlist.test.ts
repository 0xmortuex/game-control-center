import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AllowList, PathRefusedError, assertSaneRoot, foldAscii, strictNormalize } from '../src/main/tools/allowlist'

const TEMP = 'C:\\Users\\Fadi\\AppData\\Local\\Temp'
const list = new AllowList([
  { id: 'temp', path: TEMP },
  { id: 'thumbs', path: 'C:\\Users\\Fadi\\AppData\\Local\\Microsoft\\Windows\\Explorer', namePattern: /^thumbcache_.+\.db$/i }
])
const inside = (p: string): boolean => list.match(p) !== null

describe('strictNormalize', () => {
  it('accepts plain absolute drive paths and unifies separators', () => {
    expect(strictNormalize('C:/Users/Fadi/a.txt')).toBe('C:\\Users\\Fadi\\a.txt')
    expect(strictNormalize('C:\\Users\\Fadi\\')).toBe('C:\\Users\\Fadi')
    expect(strictNormalize('C:\\')).toBe('C:\\')
  })

  it.each([
    ['empty', ''],
    ['relative', 'Users\\Fadi'],
    ['drive-relative', 'C:Users'],
    ['UNC', '\\\\server\\share\\a'],
    ['extended prefix', '\\\\?\\C:\\Users\\a'],
    ['device prefix', '\\\\.\\C:\\Users\\a'],
    ['dot segment', 'C:\\Users\\.\\a'],
    ['dot-dot segment', 'C:\\Users\\..\\Windows'],
    ['forward-slash dot-dot', 'C:/Users/../Windows'],
    ['double separator', 'C:\\Users\\\\a'],
    ['trailing dot', 'C:\\Users\\Temp.\\a'],
    ['trailing space', 'C:\\Users\\Temp \\a'],
    ['alternate data stream', 'C:\\Users\\a.txt:secret'],
    ['wildcard', 'C:\\Users\\*.tmp'],
    ['question mark', 'C:\\Users\\a?.tmp'],
    ['NUL character', 'C:\\Users\\a\u0000.tmp'],
    ['reserved device name', 'C:\\Users\\NUL'],
    ['reserved device with extension', 'C:\\Users\\com1.txt'],
    ['pipe', 'C:\\Users\\a|b']
  ])('refuses %s', (_label, p) => {
    expect(() => strictNormalize(p)).toThrow(PathRefusedError)
  })

  it('refuses non-strings', () => {
    expect(() => strictNormalize(undefined)).toThrow(PathRefusedError)
    expect(() => strictNormalize(42)).toThrow(PathRefusedError)
  })
})

describe('AllowList.match (textual)', () => {
  it('accepts files strictly inside a root', () => {
    expect(inside(`${TEMP}\\a.tmp`)).toBe(true)
    expect(inside(`${TEMP}\\sub\\deep\\a.tmp`)).toBe(true)
    expect(inside(`${TEMP.replace(/\\/g, '/')}/a.tmp`)).toBe(true)
  })

  it('does not accept the root itself or its parents', () => {
    expect(inside(TEMP)).toBe(false)
    expect(inside(`${TEMP}\\`)).toBe(false)
    expect(inside('C:\\Users\\Fadi\\AppData\\Local')).toBe(false)
    expect(inside('C:\\')).toBe(false)
  })

  it('is case-insensitive for ASCII', () => {
    expect(inside('c:\\USERS\\fadi\\appdata\\LOCAL\\temp\\A.TMP')).toBe(true)
  })

  it('does not accept look-alike siblings', () => {
    expect(inside(`${TEMP}2\\a.tmp`)).toBe(false)
    expect(inside(`${TEMP}.bak\\a.tmp`)).toBe(false)
    expect(inside(`${TEMP}x\\a.tmp`)).toBe(false)
    expect(inside('C:\\Users\\Fadi\\AppData\\Local\\Temporary\\a.tmp')).toBe(false)
  })

  it('refuses traversal out of the root', () => {
    expect(inside(`${TEMP}\\..\\..\\Documents\\a.docx`)).toBe(false)
    expect(inside(`${TEMP}\\a\\..\\..\\..\\Roaming\\x`)).toBe(false)
    expect(inside(`${TEMP}/../Documents/a.docx`)).toBe(false)
    expect(inside(`${TEMP}\\..`)).toBe(false)
  })

  it('refuses Windows path quirks inside the root', () => {
    expect(inside(`${TEMP}\\a.tmp:stream`)).toBe(false)
    expect(inside(`${TEMP}\\sub.\\a.tmp`)).toBe(false)
    expect(inside(`${TEMP}\\sub \\a.tmp`)).toBe(false)
    expect(inside(`\\\\?\\${TEMP}\\a.tmp`)).toBe(false)
    expect(inside(`${TEMP}\\CON`)).toBe(false)
  })

  it('does not fold non-ASCII case: a Kelvin-sign user folder is a different folder', () => {
    const roots = new AllowList([{ id: 'k', path: 'C:\\Users\\kim\\AppData\\Local\\Temp' }])
    expect(roots.match('C:\\Users\\kim\\AppData\\Local\\Temp\\a')).not.toBeNull()
    expect(roots.match('C:\\Users\\\u212Aim\\AppData\\Local\\Temp\\a')).toBeNull()
    expect(foldAscii('\u0130A')).toBe('\u0130a')
  })

  it('applies a name pattern to files directly in the root only', () => {
    const dir = 'C:\\Users\\Fadi\\AppData\\Local\\Microsoft\\Windows\\Explorer'
    expect(inside(`${dir}\\thumbcache_256.db`)).toBe(true)
    expect(inside(`${dir}\\ThumbCache_idx.DB`)).toBe(true)
    expect(inside(`${dir}\\settings.json`)).toBe(false)
    expect(inside(`${dir}\\sub\\thumbcache_256.db`)).toBe(false)
  })

  it('treats 8.3 short-name segments textually as ordinary names (the real-path check catches them)', () => {
    expect(inside(`${TEMP}\\PROGRA~1\\a.tmp`)).toBe(true)
  })
})

describe('AllowList.verify (real path)', () => {
  it('refuses a short name or link that really lives elsewhere', () => {
    const real = (p: string): string => p.replace('PROGRA~1', 'Program Files')
    expect(() => list.verify(`${TEMP}\\PROGRA~1\\a.tmp`, real)).toThrow(/really lives at/)
  })

  it('refuses a path that resolves outside the root even when the text is inside', () => {
    expect(() => list.verify(`${TEMP}\\link\\a.tmp`, () => 'C:\\Users\\Fadi\\Documents\\a.tmp')).toThrow(PathRefusedError)
  })

  it('refuses when Windows cannot resolve the path', () => {
    expect(() =>
      list.verify(`${TEMP}\\gone.tmp`, () => {
        throw new Error('ENOENT')
      })
    ).toThrow(/cannot be resolved/)
  })

  it('accepts a path whose real path is itself, in any ASCII case', () => {
    const r = list.verify(`${TEMP}\\a.tmp`, (p) => p.toUpperCase().replace('C:', 'c:'))
    expect(r.root.id).toBe('temp')
  })

  it('refuses a candidate that is not under any root before asking Windows', () => {
    let asked = false
    expect(() =>
      list.verify('C:\\Windows\\System32\\kernel32.dll', (p) => {
        asked = true
        return p
      })
    ).toThrow(/not inside a known junk folder/)
    expect(asked).toBe(false)
  })
})

describe('assertSaneRoot', () => {
  it.each(['C:\\', 'C:\\Users', 'C:\\Users\\Fadi', 'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData', 'C:\\Users\\Fadi\\Documents', 'C:\\Users\\Fadi\\Downloads', 'C:\\Users\\Fadi\\Desktop', 'C:\\Games', 'D:\\'])(
    'refuses %s',
    (p) => {
      expect(() => assertSaneRoot(p)).toThrow(PathRefusedError)
    }
  )
  it.each(['C:\\Windows\\Temp', 'C:\\Users\\Fadi\\AppData\\Local\\Temp', 'C:\\Temp', 'C:\\Users\\Fadi\\AppData\\Local\\CrashDumps'])('accepts %s', (p) => {
    expect(() => assertSaneRoot(p)).not.toThrow()
  })
  it('is enforced when building a list', () => {
    expect(() => new AllowList([{ id: 'x', path: 'C:\\Users\\Fadi\\Documents' }])).toThrow(PathRefusedError)
    expect(() => new AllowList([{ id: 'x', path: 'C:\\' }])).toThrow(PathRefusedError)
  })
})

describe('real junctions and links are never followed out of a root', () => {
  let base: string
  let root: string
  let outside: string
  beforeAll(() => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-allow-')))
    root = path.join(base, 'Temp')
    outside = path.join(base, 'Documents')
    fs.mkdirSync(root)
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'precious.docx'), 'keep me')
    fs.writeFileSync(path.join(root, 'plain.tmp'), 'x')
    fs.symlinkSync(outside, path.join(root, 'jump'), 'junction')
  })
  afterAll(() => {
    // Remove the junction itself first so recursion can never reach the target.
    fs.rmdirSync(path.join(root, 'jump'))
    fs.rmSync(base, { recursive: true, force: true })
  })

  it('the junction target text looks inside, but the real path refuses it', () => {
    const allow = new AllowList([{ id: 'temp', path: root }])
    const viaJunction = path.join(root, 'jump', 'precious.docx')
    expect(allow.match(viaJunction)).not.toBeNull()
    expect(() => allow.verify(viaJunction, fs.realpathSync.native)).toThrow(/really lives at/)
    expect(allow.verify(path.join(root, 'plain.tmp'), fs.realpathSync.native).root.id).toBe('temp')
    expect(fs.existsSync(path.join(outside, 'precious.docx'))).toBe(true)
  })
})
