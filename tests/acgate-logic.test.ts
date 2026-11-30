import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildAcProfile,
  claimLabel,
  gateTexts,
  gateNotice,
  matchProduct,
  parseAcTable,
  parseTestSigning,
  planGate,
  presetForGame,
  resolveGateMode,
  scanDrivers,
  type DriverFacts
} from '../src/shared/acgate'
import { appDataSchema } from '../src/shared/schemas'
import { createDefaultData } from '../src/main/store'
import { loadPresets } from '../src/main/library/presets'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en').t
import { loadAcTable } from '../src/main/acgate/service'
import { driverScanChecks } from '../src/main/acgate/doctor-rows'
import { parsePowerShellFacts, readDriverFacts } from '../src/main/acgate/driver-scan'
import { ExecError } from '../src/main/exec'

const RES = path.join(__dirname, '..', 'resources')
const table = loadAcTable(RES)
const presets = loadPresets(path.join(RES, 'game-presets')).presets
const byId = (id: string) => {
  const p = presets.find((x) => x.id === id)
  if (!p) throw new Error(`no preset ${id}`)
  return p
}

describe('the bundled table', () => {
  it('is valid, versioned and dated', () => {
    expect(table.version).toBeGreaterThanOrEqual(1)
    expect(table.reviewed).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(table.drivers.map((d) => d.id)).toEqual(expect.arrayContaining(['windivert', 'winring0', 'rtss', 'cheatengine', 'processhacker']))
  })
  it('refuses a broken table instead of emptying it', () => {
    expect(() => parseAcTable({ version: 1 }, en)).toThrow(/not valid/)
  })
})

describe('preset concern mapping', () => {
  it('maps the research words to Control Center features', () => {
    const p = buildAcProfile(byId('arc-raiders'), table, en)
    const status = (f: string) => p.claims.find((c) => c.feature === f)?.status
    expect(p.kernel).toBe(true)
    expect(status('gamma')).toBe('risky')
    expect(status('overlay')).toBe('risky')
    expect(status('crosshair')).toBe('risky') // overlay concern covers the crosshair window
    expect(status('boost-priority')).toBe('risky')
    expect(status('boost-suspend')).toBe('risky')
    expect(status('bypass')).toBe('unknown')
    expect(status('mic-engine')).toBe('unknown')
  })
  it('a kernel anti-cheat with no listed concern still gets the protected-process line, the rest is not documented', () => {
    const p = buildAcProfile(byId('apex-legends'), table, en)
    expect(p.claims.find((c) => c.feature === 'boost-priority')?.status).toBe('risky')
    expect(p.claims.find((c) => c.feature === 'gamma')?.status).toBe('unknown')
    expect(p.claims.find((c) => c.feature === 'gamma')?.label).toBe(claimLabel('unknown', en))
  })
  it('a game with no preset is unknown everywhere and not gated', () => {
    const p = buildAcProfile(null, table, en)
    expect(p.named).toBe(false)
    expect(p.claims.every((c) => c.status === 'unknown')).toBe(true)
    expect(planGate(p, 'block', ['gamma']).active).toBe(false)
  })
  it('matches product names and does not guess from "none"', () => {
    expect(matchProduct(table, 'Easy Anti-Cheat (inferred)')?.id).toBe('eac')
    expect(matchProduct(table, 'Riot Vanguard')?.id).toBe('vanguard')
    expect(matchProduct(table, 'None documented')).toBeNull()
  })
  it('every claim carries a source and a review date, except "not documented"', () => {
    const p = buildAcProfile(byId('arc-raiders'), table, en)
    for (const c of p.claims) {
      if (c.status === 'unknown') expect(c.source).toBe('')
      else {
        expect(c.source).not.toBe('')
        expect(c.reviewed).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      }
    }
  })
  it('finds the preset by id, then by a program name only one preset lists', () => {
    expect(presetForGame(presets, { presetId: 'arc-raiders', exe: 'x.exe' })?.id).toBe('arc-raiders')
    expect(presetForGame(presets, { presetId: null, exe: 'PioneerGame.exe' })?.id).toBe('arc-raiders')
    expect(presetForGame(presets, { presetId: null, exe: 'nothing-like-this.exe' })).toBeNull()
  })
})

describe('gate decisions per mode', () => {
  const profile = buildAcProfile(byId('arc-raiders'), table, en)
  const actions = ['gamma', 'bypass', 'boost-priority'] as const
  it('warn: lists the risky ones, skips nothing', () => {
    const d = planGate(profile, 'warn', actions)
    expect(d.active).toBe(true)
    expect(d.risky).toEqual(['gamma', 'boost-priority'])
    expect(d.skip).toEqual([])
    expect(d.unknown).toEqual(['bypass'])
    expect(gateNotice(profile, d, 'Arc', en)?.body).toMatch(/Click here to skip/)
  })
  it('block: skips the documented-risky ones only and says which', () => {
    const d = planGate(profile, 'block', actions)
    expect(d.skip).toEqual(['gamma', 'boost-priority'])
    const n = gateNotice(profile, d, 'Arc', en)
    expect(n?.title).toMatch(/skipped/)
    expect(n?.record).toMatch(/skipped/)
  })
  it('off: inactive, no notice', () => {
    const d = planGate(profile, 'off', actions)
    expect(d.active).toBe(false)
    expect(gateNotice(profile, d, 'Arc', en)).toBeNull()
  })
  it('no risky action configured: nothing to say', () => {
    expect(gateNotice(profile, planGate(profile, 'warn', ['bypass']), 'Arc', en)).toBeNull()
  })
  it('the default is warn', () => {
    expect(resolveGateMode({})).toBe('warn')
    expect(resolveGateMode({ antiCheatGate: 'block' })).toBe('block')
  })
})

describe('wording lint: the shipped strings never claim safe', () => {
  const FORBIDDEN = /\b(safe|safely|safest|guarantee|guaranteed|guarantees|undetectable|ban-?proof|risk-?free|100%)\b/i
  const strings: string[] = []
  const collect = (v: unknown): void => {
    if (typeof v === 'string') strings.push(v)
    else if (Array.isArray(v)) v.forEach(collect)
    else if (v && typeof v === 'object') Object.values(v).forEach(collect)
  }
  it('the table', () => {
    collect(table)
    expect(strings.length).toBeGreaterThan(30)
    expect(strings.filter((s) => FORBIDDEN.test(s))).toEqual([])
  })
  it('the notice texts and claim labels', () => {
    const out: string[] = (['ok', 'risky', 'unknown'] as const).map((c) => claimLabel(c, en))
    const GATE_TEXTS = gateTexts(en)
    const f = ['gamma', 'boost-priority'] as const
    out.push(
      GATE_TEXTS.warnTitle('G'),
      GATE_TEXTS.warnBody('EAC', f),
      GATE_TEXTS.blockTitle('G'),
      GATE_TEXTS.blockBody('EAC', f),
      GATE_TEXTS.skippedByYou(f),
      GATE_TEXTS.recordWarned('EAC', f),
      GATE_TEXTS.recordSkipped('EAC', f),
      GATE_TEXTS.bypassStopped('G'),
      GATE_TEXTS.bypassStopFailed('G', 'x'),
      GATE_TEXTS.driversTitle('G'),
      GATE_TEXTS.driversFound('EAC', ['a']),
      GATE_TEXTS.recordDrivers(['a'])
    )
    for (const v of Object.values(GATE_TEXTS)) if (typeof v === 'string') out.push(v)
    expect(out.filter((s) => FORBIDDEN.test(s))).toEqual([])
  })
  it('the panel and the doctor rows source files', () => {
    for (const f of ['src/renderer/src/components/AntiCheatPanel.tsx', 'src/main/acgate/doctor-rows.ts', 'src/main/acgate/driver-scan.ts']) {
      const text = fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
      expect(FORBIDDEN.test(text), f).toBe(false)
    }
  })
  it('the three claim labels are exactly the agreed words', () => {
    expect({ ok: claimLabel('ok', en), risky: claimLabel('risky', en), unknown: claimLabel('unknown', en) }).toEqual({ ok: 'documented as OK', risky: 'documented as risky', unknown: 'not documented' })
  })
})

describe('risky-driver table matching with fakes', () => {
  const facts = (over: Partial<DriverFacts> = {}): DriverFacts => ({
    drivers: [],
    processes: [],
    testSigning: 'off',
    testSigningWhy: null,
    secureBoot: 'on',
    secureBootWhy: null,
    blocklist: 'on',
    blocklistWhy: null,
    ...over
  })
  const now = new Date('2026-10-14T00:00:00Z')
  const row = (r: ReturnType<typeof scanDrivers>, id: string) => r.rows.find((x) => x.id === id)

  it('a clean PC has no attention rows', () => {
    const r = scanDrivers(table, facts(), now, en)
    expect(r.rows.some((x) => x.attention)).toBe(false)
    expect(r.tableVersion).toBe(table.version)
  })
  it('finds WinDivert, WinRing0, RTCore, Cheat Engine, System Informer and the RTSS hooks', () => {
    const r = scanDrivers(
      table,
      facts({
        drivers: [
          { name: 'WinDivert', path: 'C:\\z\\WinDivert64.sys', state: 'Running' },
          { name: 'WinRing0_1_2_0', path: null, state: 'Stopped' },
          { name: 'RTCore64', path: null, state: 'Running' },
          { name: 'dbk64', path: null, state: 'Running' },
          { name: 'KSystemInformer', path: null, state: 'Running' },
          { name: 'Beep', path: null, state: 'Running' }
        ],
        processes: ['RTSS.exe', 'winws.exe', 'explorer.exe']
      }),
      now,
      en
    )
    for (const id of ['windivert', 'winring0', 'rtcore', 'cheatengine', 'processhacker', 'rtss']) {
      expect(row(r, id)?.state, id).toBe('found')
    }
    expect(row(r, 'windivert')?.gccText).toMatch(/Stop the bypass before this game/)
    expect(row(r, 'windivert')?.detail).toMatch(/winws\.exe/)
  })
  it('system rows: test-signing on and Secure Boot off want attention, unknown says why', () => {
    const r = scanDrivers(table, facts({ testSigning: 'on', secureBoot: 'off' }), now, en)
    expect(row(r, 'testsigning')?.attention).toBe(true)
    expect(row(r, 'secureboot')?.attention).toBe(true)
    const u = scanDrivers(table, facts({ testSigning: 'unknown', testSigningWhy: 'needs admin' }), now, en)
    expect(row(u, 'testsigning')?.state).toBe('unknown')
    expect(row(u, 'testsigning')?.detail).toMatch(/needs admin/)
  })
  it('parses bcdedit output', () => {
    expect(parseTestSigning('testsigning             Yes\r\n')).toBe('on')
    expect(parseTestSigning('identifier {current}\r\ndevice partition=C:\r\n')).toBe('off')
  })
  it('the doctor rows: found = warn, clean = pass, unknown = pass with "Not checked"', () => {
    const rows = driverScanChecks(scanDrivers(table, facts({ drivers: [{ name: 'dbk64', path: null, state: 'Running' }], testSigning: 'unknown', testSigningWhy: 'x' }), now, en))
    expect(rows.find((x) => x.id === 'acgate-cheatengine')?.status).toBe('warn')
    expect(rows.find((x) => x.id === 'acgate-windivert')?.status).toBe('pass')
    expect(rows.find((x) => x.id === 'acgate-testsigning')?.detail).toMatch(/^Not checked/)
    expect(rows.every((x) => x.group === 'game-ready')).toBe(true)
  })
  it('the reader: injected script and bcdedit; a refused bcdedit is unknown with the reason', async () => {
    const json = JSON.stringify({ drivers: { name: 'WinDivert', path: null, state: 'Running' }, processes: 'winws.exe', secureBoot: 1, blocklist: null })
    expect(parsePowerShellFacts(json).drivers).toHaveLength(1)
    const f = await readDriverFacts({
      script: async () => json,
      bcdedit: async () => {
        throw new ExecError('bcdedit failed', 1, '', 'Access is denied.')
      }
    })
    expect(f.testSigning).toBe('unknown')
    expect(f.testSigningWhy).toMatch(/admin/)
    expect(f.secureBoot).toBe('on')
    expect(f.blocklist).toBe('unknown')
  })
})

describe('migration: older data files', () => {
  it('a file without the new fields still loads and resolves to "warn"', () => {
    const d = createDefaultData()
    const g = d.games[0]
    if (!g) throw new Error('no default game')
    expect('antiCheatGate' in g).toBe(false)
    expect(appDataSchema.safeParse(d).success).toBe(true)
    expect(resolveGateMode(g)).toBe('warn')
  })
  it('the new fields are accepted and a wrong value is refused', () => {
    const d = createDefaultData()
    const g = d.games[0]
    if (!g) throw new Error('no default game')
    expect(appDataSchema.safeParse({ ...d, games: [{ ...g, antiCheatGate: 'block', stopBypassBeforeGame: true }] }).success).toBe(true)
    expect(appDataSchema.safeParse({ ...d, games: [{ ...g, antiCheatGate: 'maybe' }] }).success).toBe(false)
  })
})
