import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { i18nFor } from '../src/shared/i18n'
import { AUDIO_TABS, compareCablePaths, normaliseVolume, resolveAudioPage, routeSettings } from '../src/shared/audio-hub'
import { planOutputs, type OutputDevice } from '../src/shared/sound-devices'
import { createDefaultSoundsFile, soundsFileSchema, soundsSettingsPatchSchema } from '../src/shared/sounds'
import { buildTrayMenu } from '../src/main/tray'
import type { AppStatus } from '../src/shared/types'
import { SoundsService, type SoundsDeps, type SoundsEngine } from '../src/main/sounds/service'
import type { Registrar } from '../src/main/sounds/hotkeys'
import { legacyDefaultData } from './legacy-data'

const en = i18nFor('en')

const DEVICES: OutputDevice[] = [
  { deviceId: 'default', label: 'Default - Headphones (Arctis)' },
  { deviceId: 'cable', label: 'CABLE Input (VB-Audio Virtual Cable)' },
  { deviceId: 'hp', label: 'Headphones (Arctis)' }
]

describe('page ids', () => {
  it('the old Microphone and Sounds ids land on the right tab of the Audio page', () => {
    expect(resolveAudioPage('microphone')).toEqual({ page: 'audio', tab: 'microphone' })
    expect(resolveAudioPage('sounds')).toEqual({ page: 'audio', tab: 'soundboard' })
    expect(resolveAudioPage('audio')).toEqual({ page: 'audio', tab: null })
  })

  it('a tab can be named directly, and other pages are not touched', () => {
    for (const tab of AUDIO_TABS) expect(resolveAudioPage(`audio:${tab}`)).toEqual({ page: 'audio', tab })
    expect(resolveAudioPage('audio/hotkeys')).toEqual({ page: 'audio', tab: 'hotkeys' })
    expect(resolveAudioPage('audio:nonsense')).toBeNull()
    for (const other of ['dashboard', 'games', 'boost', 'settings', 'tools', 'doctor', 'sessions', '']) expect(resolveAudioPage(other)).toBeNull()
  })

  it('the sidebar has one Audio item and no Microphone or Sounds item; the router and tray use the new id', () => {
    const root = path.join(__dirname, '..')
    const shell = fs.readFileSync(path.join(root, 'src/renderer/src/components/Shell.tsx'), 'utf8')
    expect(shell).toMatch(/id: 'audio'/)
    expect(shell).not.toMatch(/id: 'microphone'/)
    expect(shell).not.toMatch(/id: 'sounds'/)
    const main = fs.readFileSync(path.join(root, 'src/renderer/src/main.tsx'), 'utf8')
    expect(main).toMatch(/case 'audio':/)
  })
})

describe('the tray', () => {
  it('has an Audio item that opens the Audio page by its new id; the older menu without it still builds', () => {
    const opened: string[] = []
    const noop = (): void => undefined
    const base = { show: noop, startBypass: noop, stopBypass: noop, toggleOverlay: noop, toggleCrosshair: noop, toggleGamma: noop, restoreBoost: noop, quit: noop }
    const status = { bypass: { state: 'stopped', externalPids: [] }, overlay: { visible: false }, crosshair: { visible: false }, gamma: { active: 'off' }, boost: { active: null }, safeMode: false } as unknown as AppStatus
    const withItem = buildTrayMenu(status, legacyDefaultData(), { ...base, openPage: (p) => opened.push(p) }).find((i) => i.label === 'Audio: microphone and sounds')
    expect(withItem).toBeDefined()
    ;(withItem?.click as () => void)()
    expect(opened).toEqual(['audio'])
    expect(resolveAudioPage('audio')).toEqual({ page: 'audio', tab: null })
    expect(buildTrayMenu(status, legacyDefaultData(), base).some((i) => i.label === 'Audio: microphone and sounds')).toBe(false)
  })
})

describe('per-sound routing', () => {
  const s = createDefaultSoundsFile().settings

  it('both: the settings are used as they are', () => {
    const plan = planOutputs(routeSettings(s, 'both'), DEVICES, 1, en.t)
    expect(plan.targets.map((t) => t.role).sort()).toEqual(['cable', 'headphones'])
  })

  it('headphones only: only the headphones output is planned', () => {
    const plan = planOutputs(routeSettings(s, 'headphones'), DEVICES, 1, en.t)
    expect(plan.targets.map((t) => t.role)).toEqual(['headphones'])
    expect(plan.problems).toEqual([])
  })

  it('mic only: only the virtual cable output is planned', () => {
    const plan = planOutputs(routeSettings(s, 'mic'), DEVICES, 1, en.t)
    expect(plan.targets.map((t) => t.role)).toEqual(['cable'])
    expect(plan.targets[0]?.sinkId).toBe('cable')
  })

  it('the route never switches an output on that the settings have off', () => {
    const off = { ...s, cable: { ...s.cable, enabled: false } }
    const plan = planOutputs(routeSettings(off, 'mic'), DEVICES, 1, en.t)
    expect(plan.targets).toEqual([])
    expect(plan.problems.join(' ')).toMatch(/off/i)
  })

  it('does not change the settings object it was given', () => {
    const before = JSON.stringify(s)
    routeSettings(s, 'mic')
    routeSettings(s, 'headphones')
    expect(JSON.stringify(s)).toBe(before)
  })
})

describe('one cable, two writers', () => {
  it('the same cable in two spellings is fine', () => {
    expect(compareCablePaths('[Windows WASAPI] CABLE Input (VB-Audio Virtual Cable)', 'CABLE Input (VB-Audio Virtual Cable)', en.t).ok).toBe(true)
  })
  it('two different devices are flagged with both names', () => {
    const r = compareCablePaths('[Windows WASAPI] CABLE Input (VB-Audio Virtual Cable)', 'Speakers (Realtek)', en.t)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('CABLE Input (VB-Audio Virtual Cable)')
    expect(r.message).toContain('Speakers (Realtek)')
  })
  it('two virtual cables of the same family are accepted', () => {
    expect(compareCablePaths('CABLE Input (VB-Audio Virtual Cable)', 'CABLE-A Input (VB-Audio Virtual Cable)', en.t).ok).toBe(true)
  })
  it('an unset engine output or a missing cable output is a note, not an error', () => {
    expect(compareCablePaths(null, 'CABLE Input (VB-Audio Virtual Cable)', en.t).ok).toBe(true)
    expect(compareCablePaths('CABLE Input (VB-Audio Virtual Cable)', null, en.t).ok).toBe(true)
  })
})

describe('the file format stays readable', () => {
  it('a sounds.json from before routing, favourites, colours and ducking amounts reads with defaults', () => {
    const old = createDefaultSoundsFile() as unknown as Record<string, unknown>
    const dropped = new Set(['duckAmountDb', 'duckAttackMs', 'duckReleaseMs'])
    const settings = Object.fromEntries(Object.entries(old['settings'] as Record<string, unknown>).filter(([k]) => !dropped.has(k)))
    const file = {
      ...old,
      settings,
      categories: [{ id: 'c-1', name: 'Memes', nextHotkey: null, randomHotkey: null }],
      sounds: [
        { id: 's-1', name: 'A', categoryId: 'c-1', file: { path: 'C:\\a.mp3', copied: false }, volume: 1, hotkey: null, loop: false, trimStartMs: null, trimEndMs: null, durationMs: null, color: 'violet' }
      ]
    }
    const parsed = soundsFileSchema.parse(file)
    expect(parsed.sounds[0]).toMatchObject({ route: 'both', favourite: false })
    expect(parsed.categories[0]?.color).toBe('slate')
    expect(parsed.settings).toMatchObject({ duckAmountDb: 12, duckAttackMs: 80, duckReleaseMs: 500 })
  })

  it('a settings patch that leaves the ducking keys out does not fill them in', () => {
    const p = soundsSettingsPatchSchema.parse({ masterVolume: 0.5 })
    expect(p).toEqual({ masterVolume: 0.5 })
  })

  it('refuses a ducking amount outside the limits', () => {
    expect(soundsSettingsPatchSchema.safeParse({ duckAmountDb: 99 }).success).toBe(false)
    expect(soundsSettingsPatchSchema.safeParse({ duckAttackMs: 1 }).success).toBe(false)
  })
})

describe('normalise', () => {
  it('scales the loudest moment to about -3 dBFS', () => {
    expect(normaliseVolume([0.1, 0.35, 0.2]).volume).toBe(2) // 0.708 / 0.35 = 2.02 -> limited
    expect(normaliseVolume([0.1, 0.35, 0.2]).limited).toBe(true)
    const r = normaliseVolume([0.2, 0.5, 0.3])
    expect(r.volume).toBe(1.42)
    expect(r.limited).toBe(false)
    expect(r.peak).toBe(0.5)
  })

  it('turns a clipping sound down', () => {
    expect(normaliseVolume([1, 0.2]).volume).toBe(0.71)
  })

  it('refuses a silent or unmeasured sound', () => {
    expect(() => normaliseVolume([])).toThrow(/no measurements/)
    expect(() => normaliseVolume([0, 0, 0.0001])).toThrow(/silent/)
  })
})

// ---- the service: the route reaches the player; folders; categories ---------------------------

class Engine implements SoundsEngine {
  played: { soundId: string; settings: ReturnType<typeof createDefaultSoundsFile>['settings'] }[] = []
  private listeners: ((p: string[]) => void)[] = []
  status() {
    return { state: 'ready' as const, message: null }
  }
  onState(l: (p: string[]) => void): void {
    this.listeners.push(l)
  }
  onDevicesChanged(): void {}
  onEngineError(): void {}
  devices() {
    return Promise.resolve({ devices: DEVICES, labelsHidden: false })
  }
  async play(params: Parameters<SoundsEngine['play']>[0]) {
    this.played.push({ soundId: params.soundId, settings: params.settings })
    return { warnings: [], durationMs: 1000 }
  }
  peaks() {
    return Promise.resolve({ peaks: [0.5], durationMs: 1000 })
  }
  stop(): Promise<void> {
    return Promise.resolve()
  }
  stopAll(): Promise<void> {
    return Promise.resolve()
  }
}

const noKeys: Registrar = { register: () => true, unregister: () => undefined }

let dir: string
let engine: Engine
function service(over: Partial<SoundsDeps> = {}): SoundsService {
  let n = 0
  const svc = new SoundsService({
    dataDir: dir,
    safeMode: true,
    engine,
    registrar: noKeys,
    appHotkeys: () => [],
    isGameActive: () => false,
    pickFiles: () => Promise.resolve([]),
    soundpad: { getState: () => Promise.reject(new Error('unused')), run: () => Promise.reject(new Error('unused')) },
    openSoundpad: () => Promise.resolve(),
    emit: () => undefined,
    reportError: (m) => {
      throw new Error(m)
    },
    newId: (p) => `${p}-${++n}`,
    ...over
  })
  svc.start()
  return svc
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-audio-routing-'))
  engine = new Engine()
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

async function oneSound(svc: SoundsService): Promise<string> {
  const f = path.join(dir, 'a.mp3')
  fs.writeFileSync(f, 'AUDIO')
  const r = await svc.addFiles([f], { copy: false, categoryId: null })
  const id = r.report.added[0]
  if (!id) throw new Error('not added')
  return id
}

describe('the service honours the route', () => {
  it('hands the player settings narrowed to the sound route, and leaves the stored settings alone', async () => {
    const svc = service()
    const id = await oneSound(svc)

    svc.updateSound(id, { route: 'headphones' })
    await svc.play(id)
    expect(engine.played.at(-1)?.settings.cable.enabled).toBe(false)
    expect(engine.played.at(-1)?.settings.headphones.enabled).toBe(true)

    svc.updateSound(id, { route: 'mic' })
    await svc.play(id)
    expect(engine.played.at(-1)?.settings.cable.enabled).toBe(true)
    expect(engine.played.at(-1)?.settings.headphones.enabled).toBe(false)

    svc.updateSound(id, { route: 'both' })
    await svc.play(id)
    expect(engine.played.at(-1)?.settings.cable.enabled).toBe(true)
    expect(engine.played.at(-1)?.settings.headphones.enabled).toBe(true)

    const stored = svc.snapshot().file.settings
    expect(stored.cable.enabled).toBe(true)
    expect(stored.headphones.enabled).toBe(true)
  })

  it('says why when the chosen route needs an output that is switched off', async () => {
    const svc = service()
    const id = await oneSound(svc)
    svc.updateSettings({ cable: { ...svc.snapshot().file.settings.cable, enabled: false } })
    svc.updateSound(id, { route: 'mic' })
    await expect(svc.play(id)).rejects.toThrow(/microphone only.*virtual cable output is off/)
    expect(engine.played).toHaveLength(0)
  })
})

describe('favourites, colours and category order', () => {
  it('stores a favourite and a colour, and reorders categories', () => {
    const svc = service()
    svc.addCategory('One')
    svc.addCategory('Two')
    svc.addCategory('Three')
    const cats = svc.snapshot().file.categories
    expect(new Set(cats.map((c) => c.color)).size).toBeGreaterThan(1) // each new category gets its own colour in turn
    const [a, b, c] = cats.map((x) => x.id) as [string, string, string]
    svc.updateCategory(b, { color: 'red' })
    expect(svc.snapshot().file.categories.find((x) => x.id === b)?.color).toBe('red')
    const s = svc.reorderCategories([c, a, b])
    expect(s.file.categories.map((x) => x.id)).toEqual([c, a, b])
    expect(() => svc.reorderCategories([a, b])).toThrow(/every category exactly once/)
    expect(() => svc.reorderCategories([a, a, b])).toThrow(/every category exactly once/)
  })

  it('keeps the order across a restart', () => {
    const svc = service()
    svc.addCategory('One')
    svc.addCategory('Two')
    const [a, b] = svc.snapshot().file.categories.map((x) => x.id) as [string, string]
    svc.reorderCategories([b, a])
    const again = service()
    expect(again.snapshot().file.categories.map((x) => x.id)).toEqual([b, a])
  })

  it('favourite is a plain flag on the sound', async () => {
    const svc = service()
    const id = await oneSound(svc)
    expect(svc.snapshot().file.sounds[0]?.favourite).toBe(false)
    svc.updateSound(id, { favourite: true })
    expect(svc.snapshot().file.sounds[0]?.favourite).toBe(true)
  })
})

describe('import a folder', () => {
  function tree(): string {
    const root = path.join(dir, 'pack')
    fs.mkdirSync(path.join(root, 'a', 'b', 'c', 'd'), { recursive: true })
    fs.writeFileSync(path.join(root, 'one.mp3'), 'x')
    fs.writeFileSync(path.join(root, 'two.WAV'), 'x')
    fs.writeFileSync(path.join(root, 'notes.txt'), 'x')
    fs.writeFileSync(path.join(root, 'a', 'three.ogg'), 'x')
    fs.writeFileSync(path.join(root, 'a', 'b', 'four.flac'), 'x')
    fs.writeFileSync(path.join(root, 'a', 'b', 'c', 'five.mp3'), 'x')
    fs.writeFileSync(path.join(root, 'a', 'b', 'c', 'd', 'too-deep.mp3'), 'x')
    return root
  }

  it('adds the sound files in the folder and its sub-folders, a few levels deep, nothing else', async () => {
    const root = tree()
    const svc = service({ pickFolder: () => Promise.resolve(root) })
    const r = await svc.importFolder({ copy: false, categoryId: null })
    expect(r.folder).toBe(root)
    expect(r.found).toBe(5)
    expect(r.report.added).toHaveLength(5)
    const names = svc.snapshot().file.sounds.map((s) => s.name).sort()
    expect(names).toEqual(['five', 'four', 'one', 'three', 'two'])
    expect(names).not.toContain('too-deep')
  })

  it('a second import adds nothing and says they are already there', async () => {
    const root = tree()
    const svc = service({ pickFolder: () => Promise.resolve(root) })
    await svc.importFolder({ copy: false, categoryId: null })
    const again = await svc.importFolder({ copy: false, categoryId: null })
    expect(again.report.added).toEqual([])
    expect(again.report.skipped.every((s) => /already/.test(s.reason))).toBe(true)
  })

  it('a cancelled picker changes nothing', async () => {
    const svc = service({ pickFolder: () => Promise.resolve(null) })
    const r = await svc.importFolder({ copy: false, categoryId: null })
    expect(r).toMatchObject({ folder: null, found: 0 })
    expect(r.report.added).toEqual([])
  })

  it('a folder with no sounds says so; a missing folder raises', async () => {
    const empty = path.join(dir, 'empty')
    fs.mkdirSync(empty)
    const svc = service({ pickFolder: () => Promise.resolve(empty) })
    const r = await svc.importFolder({ copy: false, categoryId: null })
    expect(r.report.skipped[0]?.reason).toMatch(/no mp3/)
    const gone = service({ pickFolder: () => Promise.resolve(path.join(dir, 'does-not-exist')) })
    await expect(gone.importFolder({ copy: false, categoryId: null })).rejects.toThrow(/cannot be read/)
  })

  it('is not offered when the app gave no folder picker', async () => {
    await expect(service().importFolder({ copy: false, categoryId: null })).rejects.toThrow(/not available/)
  })
})
