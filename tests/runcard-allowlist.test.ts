import { describe, expect, it } from 'vitest'
import { cardHash, parseEnvelopeText, sealCard } from '../src/main/runcard/codec'
import { applyInclude, buildCard, defaultInclude, fieldPaths, RUNCARD_ALLOWED_PATHS, scrubText } from '../src/shared/runcard'
import { card, HARDWARE, histogram, session } from './runcard-fixtures'

const NOW = new Date('2026-10-13T10:00:00Z')

function resealWith(mutate: (c: Record<string, unknown>) => void): string {
  const sealed = JSON.parse(JSON.stringify(sealCard(card(), '1.0.0', NOW))) as { card: Record<string, unknown>; appVersion: string; createdAt: string; hash: string }
  mutate(sealed.card)
  // The hash is recomputed over the injected card, so only the field allow-list can stop it.
  sealed.hash = cardHash({ appVersion: sealed.appVersion, createdAt: sealed.createdAt, card: sealed.card as never })
  return JSON.stringify(sealed)
}

describe('run card field allow-list', () => {
  it('the built-in list is exactly the fields of a full card', () => {
    const full = fieldPaths(card()).sort()
    expect(full).toEqual([...RUNCARD_ALLOWED_PATHS].sort())
  })

  it('a sealed card reads back', () => {
    const e = sealCard(card(), '1.0.0', NOW)
    expect(parseEnvelopeText(JSON.stringify(e)).card.game).toBe('VALORANT')
  })

  it.each([
    ['exe', (c: Record<string, unknown>) => (c['exe'] = 'valorant.exe')],
    ['path', (c: Record<string, unknown>) => (c['path'] = 'C:\\Users\\Bob\\Desktop')],
    ['userName', (c: Record<string, unknown>) => (c['userName'] = 'Bob')],
    ['processes', (c: Record<string, unknown>) => (c['processes'] = ['chrome.exe', 'discord.exe'])],
    ['windowTitle', (c: Record<string, unknown>) => (c['windowTitle'] = 'Bob - Chrome')],
    ['ip', (c: Record<string, unknown>) => (c['ip'] = '192.168.1.20')],
    ['hardware.deviceName', (c: Record<string, unknown>) => ((c['hardware'] as Record<string, unknown>)['deviceName'] = 'BOB-PC')],
    ['settings.installDir', (c: Record<string, unknown>) => ((c['settings'] as Record<string, unknown>)['installDir'] = 'D:\\Games')],
    ['bottleneck.suspects', (c: Record<string, unknown>) => ((c['bottleneck'] as Record<string, unknown>)['suspects'] = ['x.exe'])]
  ])('rejects an injected field: %s (even when the hash was recomputed)', (name, inject) => {
    const text = resealWith(inject)
    expect(() => parseEnvelopeText(text)).toThrow(/does not allow/)
    expect(() => parseEnvelopeText(text)).toThrow(new RegExp(name.split('.').pop() as string))
  })

  it('rejects unknown top-level fields', () => {
    const e = JSON.parse(JSON.stringify(sealCard(card(), '1.0.0', NOW))) as Record<string, unknown>
    e['sender'] = 'bob@example.com'
    expect(() => parseEnvelopeText(JSON.stringify(e))).toThrow(/does not allow/)
  })

  it.each([
    ['a Windows path', 'saved in C:\\Users\\Bob\\Videos'],
    ['a UNC path', 'see \\\\NAS\\share\\clip'],
    ['an IPv4 address', 'server 203.0.113.7 was bad'],
    ['an e-mail address', 'mail bob@example.com'],
    ['a link', 'https://example.com/clip']
  ])('rejects text that holds %s', (_n, note) => {
    const text = resealWith((c) => (c['note'] = note))
    expect(() => parseEnvelopeText(text)).toThrow(/looks like a file path/)
  })

  it('never puts the program name, problems, notes or paths into a built card', () => {
    const s = session({ exe: 'secret-launcher.exe', gameName: 'My game at D:\\Games\\My game', notes: ['Discord.exe was closed'] })
    const c = buildCard({ session: s, gameLabel: null, hardware: HARDWARE, user: { resolution: '', preset: '', note: 'played in C:\\Users\\Bob\\Videos at 10.0.0.5' }, boostPreset: null, tweaks: [], histogram: histogram(), redact: (t) => t })
    const json = JSON.stringify(c)
    for (const forbidden of ['secret-launcher', 'Discord', 'Could not restore', 'C:\\\\', 'D:\\\\', '10.0.0.5', 'AppData']) {
      expect(json).not.toContain(forbidden)
    }
    expect(c.note).toContain('<removed>')
    expect(c.game).toContain('<removed>')
  })

  it('applies the redactor to typed text (a user name never reaches the card)', () => {
    const c = buildCard({
      session: session(),
      gameLabel: null,
      hardware: HARDWARE,
      user: { resolution: '', preset: '', note: 'bobby123 tested this' },
      boostPreset: null,
      tweaks: [],
      histogram: null,
      redact: (t) => t.replace(/bobby123/g, '<user>')
    })
    expect(c.note).toBe('<user> tested this')
  })

  it('every switched-off field is blanked and nothing else changes', () => {
    const full = card()
    const off = Object.fromEntries(Object.keys(defaultInclude()).map((k) => [k, false])) as ReturnType<typeof defaultInclude>
    const c = applyInclude(full, off)
    expect(c.hardware).toEqual({ gpu: null, cpu: null, ramGb: null, osBuild: null })
    expect(c.settings).toEqual({ resolution: null, preset: null, boostPreset: null, tweaks: [] })
    expect(c.note).toBeNull()
    expect(c.histogram).toBeNull()
    expect(c.bottleneck).toBeNull()
    expect(c.lag).toBeNull()
    expect(c.avgFps).toBe(full.avgFps)
    expect(c.game).toBe(full.game)
  })

  it('hardware fields are blanked one by one', () => {
    const inc = { ...defaultInclude(), gpu: false, os: false }
    const c = applyInclude(card(), inc)
    expect(c.hardware.gpu).toBeNull()
    expect(c.hardware.osBuild).toBeNull()
    expect(c.hardware.cpu).toBe(HARDWARE.cpu)
    expect(c.hardware.ramGb).toBe(32)
  })

  it('scrubText leaves a normal sentence alone', () => {
    expect(scrubText('Low preset, DLSS quality')).toEqual({ text: 'Low preset, DLSS quality', changed: false })
  })
})
