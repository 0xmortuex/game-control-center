import { describe, expect, it } from 'vitest'
import {
  canConfirmImport,
  confirmationOf,
  copyableCommands,
  defaultProfileId,
  describeAutostart,
  describeEdit,
  filterLines,
  formatBytes,
  groupPlanFiles,
  isRobloxProfile,
  legacyHeadline,
  hasDiscordHosts,
  listsForProfile,
  nonRobloxHosts,
  restartTarget,
  splitPasted,
  summarizePlan
} from '../src/renderer/src/pages/bypass-extra/logic'
import { i18nFor } from '../src/shared/i18n'
import type { HostlistEditResult, HostlistLine, HostlistOverview, ImportFilePlan, ImportPlan, LegacyItem } from '../src/shared/zapret'

const { t, fmt } = i18nFor('en')

const file = (name: string, role: ImportFilePlan['role'], state: ImportFilePlan['state'], size = 100): ImportFilePlan => ({
  name,
  role,
  state,
  sizeBytes: size,
  sha256: name.length.toString(16).padStart(64, '0'),
  version: null,
  why: ''
})
const plan = (files: ImportFilePlan[], extra: Partial<ImportPlan> = {}): ImportPlan => ({
  sourceDir: 'C:\\zapret-v72.10',
  destDir: 'C:\\app\\zapret',
  at: '2026-10-12T10:00:00Z',
  files,
  skipped: [],
  problems: [],
  versions: { zapretFromFolderName: '72.10', winws: null, windivert: null },
  upToDate: false,
  ...extra
})

describe('import confirmation', () => {
  const p = plan([file('winws.exe', 'program', 'new', 200000), file('WinDivert.dll', 'library', 'new'), file('list.txt', 'hostlist', 'kept-edited'), file('x.dll', 'library', 'same')])

  it('needs the tick box and a plan without problems', () => {
    expect(canConfirmImport(p, false)).toBe(false)
    expect(canConfirmImport(null, true)).toBe(false)
    expect(canConfirmImport(p, true)).toBe(true)
    expect(canConfirmImport(plan([file('a', 'program', 'new')], { problems: ['winws.exe is missing'] }), true)).toBe(false)
    expect(canConfirmImport(plan([]), true)).toBe(false)
  })

  it('sends exactly the rows that were shown, with the hashes that were shown', () => {
    expect(confirmationOf(p)).toEqual(p.files.map((f) => ({ name: f.name, sha256: f.sha256 })))
  })

  it('summarises what will happen in plain words', () => {
    const s = summarizePlan(p, t)
    expect(s).toMatchObject({ toCopy: 2, same: 1, kept: 1, importable: true })
    expect(s.sentence).toBe('2 files will be copied, 1 edited list kept. Your original folder is not changed.')
    expect(summarizePlan(plan([file('a', 'program', 'same')], { upToDate: true }), t).sentence).toMatch(/already has exactly these files/)
    expect(summarizePlan(plan([], { problems: ['x'] }), t).sentence).toBe('This folder cannot be imported.')
    expect(summarizePlan(plan([file('a', 'program', 'new')]), t).sentence).toMatch(/^1 file will be copied\./)
  })

  it('groups files for display: program, support, lists', () => {
    const g = groupPlanFiles(p.files)
    expect(g.program.map((f) => f.name)).toEqual(['winws.exe'])
    expect(g.support.map((f) => f.name)).toEqual(['WinDivert.dll', 'x.dll'])
    expect(g.lists.map((f) => f.name)).toEqual(['list.txt'])
  })

  it('formats sizes', () => {
    expect(formatBytes(512, fmt)).toBe('512 B')
    expect(formatBytes(2048, fmt)).toBe('2.0 KB')
    expect(formatBytes(203776, fmt)).toBe('199.0 KB')
    expect(formatBytes(2954293, fmt)).toBe('2.82 MB')
  })
})

describe('hostlist panel', () => {
  const lines: HostlistLine[] = [
    { kind: 'comment', text: '# Roblox' },
    { kind: 'host', text: 'roblox.com', host: 'roblox.com' },
    { kind: 'host', text: 'rbxcdn.com', host: 'rbxcdn.com' },
    { kind: 'host', text: 'discord.com', host: 'discord.com' }
  ]

  it('searches case-insensitively and caps what is drawn', () => {
    expect(filterLines(lines, 'ROBLOX').shown.map((l) => l.text)).toEqual(['# Roblox', 'roblox.com'])
    expect(filterLines(lines, '', 2)).toMatchObject({ hidden: 2 })
    expect(filterLines(lines, 'zzz')).toEqual({ shown: [], hidden: 0 })
  })

  const overview: HostlistOverview = {
    available: true,
    reason: null,
    dir: 'C:\\app\\zapret\\binaries\\windows-x86_64',
    lists: [
      { file: 'list.txt', hosts: 3, sizeBytes: 30 },
      { file: 'extra.txt', hosts: 1, sizeBytes: 10 }
    ],
    profiles: [
      { profileId: 'custom', profileName: 'Custom', files: [], outside: [] },
      { profileId: 'roblox', profileName: 'Roblox (owner preset)', files: ['list.txt'], outside: [] }
    ],
    warning: null,
    historyCount: 0,
    lastEdit: null
  }

  it('picks the lists per profile and a sensible default profile', () => {
    expect(listsForProfile(overview, 'roblox')).toEqual(['list.txt'])
    expect(listsForProfile(overview, 'custom')).toEqual(['list.txt', 'extra.txt']) // names none: every list can be opened
    expect(defaultProfileId(overview)).toBe('roblox')
    expect(isRobloxProfile('roblox', undefined)).toBe(true)
    expect(isRobloxProfile('custom-2', 'My Roblox test')).toBe(true)
    expect(isRobloxProfile('discord', 'Discord')).toBe(false)
  })

  it('splits pasted text and reports each outcome in one line', () => {
    expect(splitPasted('# sites\nroblox.com, rbxcdn.com\n discord.com # chat')).toEqual(['roblox.com', 'rbxcdn.com', 'discord.com'])
    const r: HostlistEditResult = {
      file: 'list.txt',
      added: ['a.example.com'],
      alreadyThere: ['roblox.com'],
      rejected: [{ input: 'bad host', reason: 'contains a space' }],
      removed: [],
      notFound: [],
      changed: true,
      view: { file: 'list.txt', lines: [], hosts: [], sizeBytes: 0, robloxCoverage: [] },
      historyCount: 1
    }
    expect(describeEdit(r, t)).toEqual(['Added: a.example.com', 'Already in the list: roblox.com', 'Skipped "bad host": contains a space'])
    expect(describeEdit({ ...r, added: [], alreadyThere: [], rejected: [] }, t)).toEqual(['Nothing to change.'])
  })

  it('offers a restart only while the app\'s own bypass runs', () => {
    expect(restartTarget({ state: 'running', profileId: 'roblox' })).toBe('roblox')
    expect(restartTarget({ state: 'stopped', profileId: null })).toBeNull()
    expect(restartTarget({ state: 'external', profileId: null })).toBeNull()
  })
})

describe('autostart panel', () => {
  it('says what is on, and blocks the toggle when the helper is missing or in safe mode', () => {
    const on = describeAutostart({ registered: true, profileId: 'roblox', profileSource: 'task', detail: null }, 'connected', 'Roblox (owner preset)', t)
    expect(on).toMatchObject({ tone: 'ok', canToggle: true, blockedReason: null })
    expect(on.headline).toBe('On: starts Roblox (owner preset) when you sign in')
    const off = describeAutostart({ registered: false, profileId: null, profileSource: 'none', detail: null }, 'installed', null, t)
    expect(off).toMatchObject({ tone: 'info', canToggle: true })
    expect(describeAutostart({ registered: false, profileId: null, profileSource: 'none', detail: null }, 'not-installed', null, t)).toMatchObject({ canToggle: false, blockedReason: expect.stringMatching(/admin helper/) as unknown })
    expect(describeAutostart({ registered: false, profileId: null, profileSource: 'none', detail: null }, 'safe-mode', null, t).canToggle).toBe(false)
    expect(describeAutostart({ registered: null, profileId: null, profileSource: 'none', detail: 'x' }, 'connected', null, t).tone).toBe('warn')
    expect(describeAutostart(null, 'connected', null, t).canToggle).toBe(false)
  })
})

describe('other starters panel', () => {
  const item = (over: Partial<LegacyItem>): LegacyItem => ({
    kind: 'scheduled-task',
    name: 'Zapret-Roblox',
    detail: '',
    reason: '',
    advice: '',
    deleteCommand: 'schtasks /delete /tn "Zapret-Roblox" /f',
    ownedByApp: false,
    ...over
  })

  it('joins only the delete commands that exist', () => {
    const items = [item({}), item({ name: 'Roblox & friends', deleteCommand: null }), item({ name: 'B', deleteCommand: 'schtasks /delete /tn "B" /f' })]
    expect(copyableCommands(items)).toBe('schtasks /delete /tn "Zapret-Roblox" /f\r\nschtasks /delete /tn "B" /f')
    expect(copyableCommands([])).toBe('')
  })

  it('summarises what was found', () => {
    expect(legacyHeadline([], t)).toBe('No other bypass starters found.')
    expect(legacyHeadline([item({ ownedByApp: true })], t)).toBe('No other bypass starters found.')
    expect(legacyHeadline([item({}), item({ name: 'B' }), item({ kind: 'startup-item', deleteCommand: null }), item({ kind: 'process', deleteCommand: null })], t)).toBe(
      'Found 2 scheduled tasks, 1 startup entry, 1 running winws.'
    )
  })
})

describe('Roblox-only list check', () => {
  it('finds hosts the Roblox preset does not need', () => {
    const hosts = ['roblox.com', 'rbxcdn.com', 'www.roblox.com', 'discord.com', 'cdn.discordapp.com', 'notroblox.com']
    expect(nonRobloxHosts(hosts)).toEqual(['discord.com', 'cdn.discordapp.com', 'notroblox.com'])
    expect(nonRobloxHosts(['roblox.com', 'rbxcdn.com'])).toEqual([])
  })
  it('spots Discord hosts', () => {
    expect(hasDiscordHosts(['gateway.discord.gg', 'roblox.com'])).toBe(true)
    expect(hasDiscordHosts(['discord.media'])).toBe(true)
    expect(hasDiscordHosts(['roblox.com', 'rbxcdn.com'])).toBe(false)
  })
})
