import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applyStagedRestore,
  BACKUP_FORMAT,
  BACKUP_VERSION,
  BackupRefusedError,
  buildBackup,
  cancelStagedRestore,
  parseBackup,
  planRestore,
  STAGED_DIR,
  stageRestore,
  stagedRestoreExists
} from '../src/main/doctor/backup'
import { createDefaultData } from '../src/main/store'
import { defaultMicFile } from '../src/shared/mic'
import { createDefaultSoundsFile } from '../src/shared/sounds'
import { legacyDefaultData } from './legacy-data'

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-backup-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const NOW = new Date('2026-10-13T12:00:00.000Z')

function dataText(mutate?: (d: ReturnType<typeof createDefaultData>) => void): string {
  const d = legacyDefaultData()
  mutate?.(d)
  return JSON.stringify(d, null, 2)
}

function sampleFiles(): { name: string; content: string }[] {
  return [
    { name: 'data.json', content: dataText() },
    { name: 'mic.json', content: JSON.stringify(defaultMicFile(), null, 2) },
    { name: 'sounds.json', content: JSON.stringify(createDefaultSoundsFile(), null, 2) }
  ]
}

function build(files = sampleFiles()): { text: string } {
  return buildBackup({ files, appVersion: '1.2.3', now: NOW })
}

function refusal(fn: () => unknown): string {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(BackupRefusedError)
    return (err as Error).message
  }
  throw new Error('expected the backup to be refused')
}

describe('building and reading a backup', () => {
  it('round-trips the files byte for byte', () => {
    const files = sampleFiles()
    const { text } = build(files)
    const env = parseBackup(text)
    expect(env.format).toBe(BACKUP_FORMAT)
    expect(env.version).toBe(BACKUP_VERSION)
    expect(env.appVersion).toBe('1.2.3')
    expect(env.createdAt).toBe(NOW.toISOString())
    expect(env.files.map((f) => f.name)).toEqual(['data.json', 'mic.json', 'sounds.json'])
    for (const f of files) expect(env.files.find((x) => x.name === f.name)?.content).toBe(f.content)
  })

  it('refuses a file that is not a backup', () => {
    expect(refusal(() => parseBackup('not json at all'))).toMatch(/not JSON|not a backup/i)
    expect(refusal(() => parseBackup(JSON.stringify({ hello: 1 })))).toMatch(/not a Game Control Center backup/i)
  })

  it('refuses a backup written by a newer app version', () => {
    const env = JSON.parse(build().text) as { version: number }
    env.version = BACKUP_VERSION + 1
    expect(refusal(() => parseBackup(JSON.stringify(env)))).toMatch(/newer/i)
  })

  it('refuses a backup whose content was edited (hash mismatch)', () => {
    const env = JSON.parse(build().text) as { files: { content: string }[] }
    ;(env.files[0] as { content: string }).content = (env.files[0] as { content: string }).content.replace('"theme"', '"them"')
    expect(refusal(() => parseBackup(JSON.stringify(env)))).toMatch(/changed|damaged|hash/i)
  })

  it('refuses a backup whose top-level hash was edited', () => {
    const env = JSON.parse(build().text) as { hash: string }
    env.hash = 'f'.repeat(64)
    expect(refusal(() => parseBackup(JSON.stringify(env)))).toMatch(/changed|damaged|hash/i)
  })

  it('refuses a file name it does not know (no path escape)', () => {
    const files = [...sampleFiles(), { name: '..\\evil.json', content: '{"version":1}' }]
    expect(refusal(() => build(files))).toMatch(/not one of/i)
  })

  it('refuses a data file written by a newer app', () => {
    const files = sampleFiles()
    files[1] = { name: 'mic.json', content: JSON.stringify({ ...defaultMicFile(), version: 9 }) }
    expect(refusal(() => build(files))).toMatch(/mic\.json.*newer/i)
  })

  it('refuses an invalid data file and names the problem', () => {
    const files = sampleFiles()
    files[2] = { name: 'sounds.json', content: JSON.stringify({ version: 1, sounds: 'nope' }) }
    expect(refusal(() => build(files))).toMatch(/sounds\.json/)
  })

  it('accepts an older data.json version (the app upgrades it at start)', () => {
    const v2 = JSON.parse(dataText()) as Record<string, unknown>
    v2['version'] = 2
    delete v2['crosshairs']
    const s = v2['settings'] as Record<string, unknown>
    delete s['crosshair']
    const files = [{ name: 'data.json', content: JSON.stringify(v2) }]
    expect(() => build(files)).not.toThrow()
  })
})

describe('the restore preview', () => {
  it('says added, replaced and identical per file, and what is left untouched', () => {
    const { text } = build()
    const env = parseBackup(text)
    const current = new Map<string, string | null>([
      ['data.json', dataText((d) => void d.games.length)], // identical text
      ['mic.json', JSON.stringify({ ...defaultMicFile(), app: { ...defaultMicFile().app, startProcessing: true } }, null, 2)],
      ['sounds.json', null],
      ['tools.json', '{"version":1,"cleanLog":[]}']
    ])
    const p = planRestore(env, current, 'C:\\b\\x.gcc-backup.json', 'p1')
    const by = Object.fromEntries(p.files.map((f) => [f.name, f.change]))
    expect(by).toEqual({ 'data.json': 'identical', 'mic.json': 'replaced', 'sounds.json': 'added' })
    expect(p.untouched).toEqual(['tools.json'])
    expect(p.nothingToDo).toBe(false)
    expect(p.id).toBe('p1')
    expect(p.files.find((f) => f.name === 'data.json')?.after.join(', ')).toMatch(/1 game, 2 bypass profiles/)
  })

  it('nothing to do when every file is identical', () => {
    const files = sampleFiles()
    const env = parseBackup(build(files).text)
    const current = new Map(files.map((f) => [f.name, f.content] as const))
    expect(planRestore(env, current, 'x', 'p').nothingToDo).toBe(true)
  })

  it('a current file that cannot be read still previews, with a note', () => {
    const env = parseBackup(build().text)
    const current = new Map<string, string | null>([['data.json', '{broken'], ['mic.json', null], ['sounds.json', null]])
    const f = planRestore(env, current, 'x', 'p').files.find((x) => x.name === 'data.json')
    expect(f?.change).toBe('replaced')
    expect(f?.beforeNote).toMatch(/not valid|not JSON/i)
  })
})

describe('staging and applying a restore', () => {
  function seed(files: Record<string, string>): void {
    for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c, 'utf8')
  }

  it('stages only the files that change and nothing in the data folder is touched yet', () => {
    const files = sampleFiles()
    const original = JSON.stringify({ ...defaultMicFile(), app: { ...defaultMicFile().app, startMinimised: true } }, null, 2)
    seed({ 'data.json': files[0]?.content ?? '', 'mic.json': original })
    const env = parseBackup(build(files).text)
    const plan = planRestore(env, new Map([['data.json', files[0]?.content ?? ''], ['mic.json', original], ['sounds.json', null]]), 'x', 'p')
    const staged = stageRestore(dir, env, plan, NOW)
    expect(staged.sort()).toEqual(['mic.json', 'sounds.json'])
    expect(stagedRestoreExists(dir)).toBe(true)
    expect(fs.readFileSync(path.join(dir, 'mic.json'), 'utf8')).toBe(original)
    expect(fs.existsSync(path.join(dir, 'sounds.json'))).toBe(false)
  })

  it('applies at the next start: .bak of the current files first, then the new files', () => {
    const files = sampleFiles()
    const original = JSON.stringify({ ...defaultMicFile(), app: { ...defaultMicFile().app, startMinimised: true } }, null, 2)
    seed({ 'data.json': files[0]?.content ?? '', 'mic.json': original })
    const env = parseBackup(build(files).text)
    const plan = planRestore(env, new Map([['data.json', files[0]?.content ?? ''], ['mic.json', original], ['sounds.json', null]]), 'x', 'p')
    stageRestore(dir, env, plan, NOW)

    const applied = applyStagedRestore(dir, () => 1000)
    expect(applied).not.toBeNull()
    expect(applied?.replaced.map((r) => r.name).sort()).toEqual(['mic.json', 'sounds.json'])
    expect(fs.readFileSync(path.join(dir, 'mic.json'), 'utf8')).toBe(files[1]?.content)
    expect(fs.readFileSync(path.join(dir, 'mic.json.bak'), 'utf8')).toBe(original)
    expect(fs.existsSync(path.join(dir, 'sounds.json'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'sounds.json.bak'))).toBe(false) // there was no file to keep
    expect(fs.existsSync(path.join(dir, STAGED_DIR))).toBe(false)
  })

  it('never overwrites an older .bak', () => {
    const files = sampleFiles()
    seed({ 'mic.json': 'CURRENT', 'mic.json.bak': 'OLDER BAK' })
    const env = parseBackup(build(files).text)
    const plan = planRestore(env, new Map([['data.json', null], ['mic.json', 'CURRENT'], ['sounds.json', null]]), 'x', 'p')
    stageRestore(dir, env, plan, NOW)
    applyStagedRestore(dir, () => 777)
    expect(fs.readFileSync(path.join(dir, 'mic.json.bak'), 'utf8')).toBe('OLDER BAK')
    expect(fs.readFileSync(path.join(dir, 'mic.json.777.bak'), 'utf8')).toBe('CURRENT')
  })

  it('refuses to apply when a staged file was altered, and changes nothing', () => {
    const files = sampleFiles()
    seed({ 'mic.json': 'CURRENT' })
    const env = parseBackup(build(files).text)
    const plan = planRestore(env, new Map([['data.json', null], ['mic.json', 'CURRENT'], ['sounds.json', null]]), 'x', 'p')
    stageRestore(dir, env, plan, NOW)
    fs.appendFileSync(path.join(dir, STAGED_DIR, 'mic.json'), ' tampered')
    expect(() => applyStagedRestore(dir, () => 1)).toThrow(/does not match|changed/i)
    expect(fs.readFileSync(path.join(dir, 'mic.json'), 'utf8')).toBe('CURRENT')
    expect(fs.existsSync(path.join(dir, 'mic.json.bak'))).toBe(false)
  })

  it('applyStagedRestore returns null when nothing is staged', () => {
    expect(applyStagedRestore(dir, () => 1)).toBeNull()
  })

  it('cancel removes the staged folder and leaves the files alone', () => {
    const files = sampleFiles()
    seed({ 'mic.json': 'CURRENT' })
    const env = parseBackup(build(files).text)
    const plan = planRestore(env, new Map([['data.json', null], ['mic.json', 'CURRENT'], ['sounds.json', null]]), 'x', 'p')
    stageRestore(dir, env, plan, NOW)
    cancelStagedRestore(dir)
    expect(stagedRestoreExists(dir)).toBe(false)
    expect(fs.readFileSync(path.join(dir, 'mic.json'), 'utf8')).toBe('CURRENT')
  })

  it('staging again replaces what was staged before', () => {
    const files = sampleFiles()
    const env = parseBackup(build(files).text)
    const plan1 = planRestore(env, new Map([['data.json', null], ['mic.json', null], ['sounds.json', null]]), 'x', 'p1')
    expect(stageRestore(dir, env, plan1, NOW)).toHaveLength(3)
    const env2 = parseBackup(build([files[1] as { name: string; content: string }]).text)
    const plan2 = planRestore(env2, new Map([['mic.json', null]]), 'x', 'p2')
    expect(stageRestore(dir, env2, plan2, NOW)).toEqual(['mic.json'])
    expect(fs.readdirSync(path.join(dir, STAGED_DIR)).sort()).toEqual(['manifest.json', 'mic.json'])
  })
})
