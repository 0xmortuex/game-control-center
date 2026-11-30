/**
 * Anti-cheat gate: the plain data shapes and the pure logic.
 *
 * What it is: documentation about anti-cheat products, shown per game, and a gate that can skip
 * the automatic actions a game's anti-cheat is documented as problematic with. What it is not:
 * proof. A line here says where it comes from and when it was reviewed; a feature with no line
 * is "not documented". Nothing in this file says a feature is "safe" or promises it will not be
 * flagged (a test scans the shipped strings for that).
 *
 * No Node modules: the renderer imports this file.
 */
// acgate: begin
import { z } from 'zod'
import type { Translate } from './i18n'
import type { GamePreset } from './preset-schema'

// ---- features --------------------------------------------------------------------------------------------

/** The things the Control Center can switch on for a game. One name each, used by the gate, the table and the pages. */
export const GATE_FEATURES = ['overlay', 'crosshair', 'boost-priority', 'boost-suspend', 'bypass', 'gamma', 'mic-engine', 'refresh-rate'] as const
export type GateFeature = (typeof GATE_FEATURES)[number]

/** A feature in words ("the stats overlay window"): `games.feature.<id>`. */
export function featureLabel(f: GateFeature, t: Translate): string {
  return t(`games.feature.${f}`)
}

export type ClaimStatus = 'ok' | 'risky' | 'unknown'

/** The only three words the pages use for a claim: `games.claim.<status>`. */
export function claimLabel(s: ClaimStatus, t: Translate): string {
  return t(`games.claim.${s}`)
}

export const GATE_MODES = ['warn', 'block', 'off'] as const
export type GateMode = (typeof GATE_MODES)[number]
export const DEFAULT_GATE_MODE: GateMode = 'warn'

export function gateModeLabel(m: GateMode, t: Translate): string {
  return t(`games.gateMode.${m}`)
}

/** The games' preset research uses four words; each stands for these features. */
export const CONCERN_FEATURES: Record<'gamma' | 'overlay' | 'priority' | 'suspend', readonly GateFeature[]> = {
  gamma: ['gamma'],
  overlay: ['overlay', 'crosshair'],
  priority: ['boost-priority'],
  suspend: ['boost-suspend']
}

// ---- the bundled table ------------------------------------------------------------------------------------

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const text = z.string().min(1).max(900)

export const claimSchema = z.object({
  status: z.enum(['ok', 'risky']),
  text,
  source: text,
  reviewed: isoDay
})
export type TableClaim = z.infer<typeof claimSchema>

const claimsSchema = z.partialRecord(z.enum(GATE_FEATURES), claimSchema)

export const productSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{2,24}$/),
  name: z.string().min(2).max(60),
  /** Case-insensitive patterns tried against the anti-cheat name a game's research data gives. */
  match: z.array(z.string().min(2).max(80)).min(1).max(8),
  kernel: z.boolean(),
  source: text,
  reviewed: isoDay,
  claims: claimsSchema
})
export type AcProduct = z.infer<typeof productSchema>

export const driverEntrySchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{2,24}$/),
  label: z.string().min(2).max(90),
  match: z.object({ drivers: z.array(z.string().max(80)).max(8), processes: z.array(z.string().max(80)).max(8) }),
  why: text,
  affects: text,
  gccAction: z.enum(['own-bypass', 'advice']),
  gccText: text,
  source: text,
  reviewed: isoDay
})
export type DriverEntry = z.infer<typeof driverEntrySchema>

const systemEntrySchema = z.object({ label: text, why: text, affects: text, gccText: text, source: text, reviewed: isoDay })

export const acTableSchema = z.object({
  version: z.number().int().min(1),
  reviewed: isoDay,
  about: text,
  kernelDefaults: z.object({ claims: claimsSchema }),
  products: z.array(productSchema).max(60),
  drivers: z.array(driverEntrySchema).max(60),
  system: z.object({ testsigning: systemEntrySchema, secureboot: systemEntrySchema, blocklist: systemEntrySchema })
})
export type AcTable = z.infer<typeof acTableSchema>

/** Parse the bundled table; a bad file raises with the first problem (never a silent empty table). */
export function parseAcTable(raw: unknown, t: Translate): AcTable {
  const r = acTableSchema.safeParse(raw)
  if (!r.success) {
    const i = r.error.issues[0]
    throw new Error(t('games.acTable.invalid', { problem: i ? `${i.path.map(String).join('.')}: ${i.message}` : 'schema mismatch' }))
  }
  for (const p of r.data.products) {
    for (const m of p.match) {
      try {
        new RegExp(m, 'i')
      } catch {
        throw new Error(t('games.acTable.badProductPattern', { id: p.id, pattern: m }))
      }
    }
  }
  for (const d of r.data.drivers) {
    for (const m of [...d.match.drivers, ...d.match.processes]) {
      try {
        new RegExp(m, 'i')
      } catch {
        throw new Error(t('games.acTable.badDriverPattern', { id: d.id, pattern: m }))
      }
    }
  }
  return r.data
}

// ---- the per-game profile ---------------------------------------------------------------------------------

export interface AcClaim {
  feature: GateFeature
  status: ClaimStatus
  label: string
  /** One plain sentence. For "not documented" it says so. */
  text: string
  /** Where the line comes from; "" for "not documented". */
  source: string
  /** ISO day of the last review; "" for "not documented". */
  reviewed: string
}

export interface AcProfile {
  /** True when the research data or the table names an anti-cheat for this game. */
  named: boolean
  name: string | null
  productId: string | null
  /** true / false as the sources say; null = not stated. */
  kernel: boolean | null
  /** "kernel-level (the game's research data)" and the like. */
  kernelBasis: string
  /** The game's own research note about the anti-cheat, verbatim. */
  presetNote: string | null
  presetReviewed: string | null
  claims: AcClaim[]
}

type PresetAc = Pick<GamePreset, 'antiCheat' | 'lastVerified'>

/** The preset a game profile was made from, else the single preset that lists its program name (a name two presets share is not guessed). */
export function presetForGame<P extends Pick<GamePreset, 'id' | 'exes'>>(presets: readonly P[], game: { presetId?: string | null | undefined; exe: string }): P | null {
  if (game.presetId) {
    const own = presets.find((p) => p.id === game.presetId)
    if (own) return own
  }
  const key = game.exe.toLowerCase()
  const hits = presets.filter((p) => !p.id.startsWith('generic-') && p.exes.some((e) => e.role === 'game' && e.name.toLowerCase() === key))
  return hits.length === 1 ? (hits[0] ?? null) : null
}

const UNNAMED =/^(none|unknown|not (documented|identified|verified|named|officially named)|no anti-?cheat)/i

/** The table product whose patterns match the name, or null. The first match in table order wins. */
export function matchProduct(table: AcTable, name: string | null): AcProduct | null {
  if (name === null || UNNAMED.test(name.trim())) return null
  for (const p of table.products) {
    if (p.match.some((m) => new RegExp(m, 'i').test(name))) return p
  }
  return null
}

const unknownClaim = (feature: GateFeature, t: Translate): AcClaim => ({
  feature,
  status: 'unknown',
  label: claimLabel('unknown', t),
  text: t('games.claim.nothing', { feature: featureLabel(feature, t) }),
  source: '',
  reviewed: ''
})

const fromTable = (feature: GateFeature, c: TableClaim, t: Translate): AcClaim => ({
  feature,
  status: c.status,
  label: claimLabel(c.status, t),
  text: c.text,
  source: c.source,
  reviewed: c.reviewed
})

/**
 * What is documented about this game's anti-cheat and each Control Center feature.
 *
 * Order of evidence per feature: the game's own research data (the `gccConcerns` list), then the
 * product's lines in the table, then the lines every kernel anti-cheat gets. A "risky" line from any
 * of them wins over an "OK" line; no line at all is "not documented".
 */
export function buildAcProfile(preset: PresetAc | null, table: AcTable, t: Translate): AcProfile {
  const ac = preset?.antiCheat ?? null
  const name = ac?.name && !UNNAMED.test(ac.name.trim()) ? ac.name : null
  const product = matchProduct(table, ac?.name ?? null)
  let kernel: boolean | null = ac?.kernel ?? null
  let kernelBasis = t('games.kernel.notStated')
  if (ac?.kernel === true) kernelBasis = t('games.kernel.yesResearch')
  else if (ac?.kernel === false) kernelBasis = t('games.kernel.noResearch')
  else if (product !== null) {
    kernel = product.kernel
    kernelBasis = product.kernel ? t('games.kernel.yesGeneral', { product: product.name }) : t('games.kernel.noGeneral', { product: product.name })
  }
  const concerns = new Set<GateFeature>()
  for (const c of ac?.gccConcerns ?? []) for (const f of CONCERN_FEATURES[c]) concerns.add(f)
  const reviewed = preset?.lastVerified ?? ''
  const note = ac?.notes && ac.notes.trim() !== '' ? ac.notes : null

  const claims: AcClaim[] = GATE_FEATURES.map((feature): AcClaim => {
    const candidates: AcClaim[] = []
    if (concerns.has(feature)) {
      candidates.push({
        feature,
        status: 'risky',
        label: claimLabel('risky', t),
        // The research note is English data: "precaution" in it is a word of the data, not of the interface.
        text: t(note !== null && /precaution/i.test(note) ? 'games.claim.concernPrecaution' : 'games.claim.concern', { feature: featureLabel(feature, t) }),
        source: t('games.claim.concernSource'),
        reviewed
      })
    }
    const own = product?.claims[feature]
    if (own) candidates.push(fromTable(feature, own, t))
    if (kernel === true) {
      const d = table.kernelDefaults.claims[feature]
      if (d) candidates.push(fromTable(feature, d, t))
    }
    const risky = candidates.find((c) => c.status === 'risky')
    if (risky) return risky
    const ok = candidates.find((c) => c.status === 'ok')
    return ok ?? unknownClaim(feature, t)
  })

  return {
    named: name !== null || product !== null,
    name: name ?? product?.name ?? null,
    productId: product?.id ?? null,
    kernel,
    kernelBasis,
    presetNote: note,
    presetReviewed: preset ? reviewed : null,
    claims
  }
}

/** "Easy Anti-Cheat, kernel-level" / "none documented": the anti-cheat line without its "Anti-cheat:" lead. */
export function antiCheatName(p: AcProfile, t: Translate): string {
  if (!p.named || p.name === null) return t('games.ac.none')
  if (p.kernel === true) return t('games.ac.kernel', { name: p.name })
  if (p.kernel === false) return t('games.ac.notKernel', { name: p.name })
  return p.name
}

/** "Anti-cheat: Easy Anti-Cheat, kernel-level" / "Anti-cheat: none documented". Never says "safe". */
export function antiCheatLine(p: AcProfile, t: Translate): string {
  return t('games.ac.line', { what: antiCheatName(p, t) })
}

// ---- the gate ---------------------------------------------------------------------------------------------

/** What the game's own card chose. Absent fields are the defaults (older data files have none). */
export interface GateChoice {
  antiCheatGate?: GateMode | undefined
  stopBypassBeforeGame?: boolean | undefined
}

export function resolveGateMode(g: GateChoice): GateMode {
  return g.antiCheatGate ?? DEFAULT_GATE_MODE
}

export interface GateDecision {
  /** The gate looked at this start: a known kernel anti-cheat and the mode is not "off". */
  active: boolean
  mode: GateMode
  /** The actions about to run that are documented as risky for this anti-cheat. */
  risky: GateFeature[]
  /** What is skipped without asking ("block" mode only). */
  skip: GateFeature[]
  /** Actions about to run whose lines say nothing ("not documented"): listed, never skipped. */
  unknown: GateFeature[]
}

export function planGate(profile: AcProfile, mode: GateMode, actions: readonly GateFeature[]): GateDecision {
  const inactive: GateDecision = { active: false, mode, risky: [], skip: [], unknown: [] }
  if (mode === 'off' || profile.kernel !== true) return inactive
  const wanted = [...new Set(actions)]
  const status = (f: GateFeature): ClaimStatus => profile.claims.find((c) => c.feature === f)?.status ?? 'unknown'
  const risky = wanted.filter((f) => status(f) === 'risky')
  const unknown = wanted.filter((f) => status(f) === 'unknown')
  return { active: true, mode, risky, skip: mode === 'block' ? risky : [], unknown }
}

/** The features in words, comma separated. */
export function featureList(fs: readonly GateFeature[], t: Translate): string {
  return fs.map((f) => featureLabel(f, t)).join(', ')
}

/** The words of the notice and of the session record, in the language of `t`. Kept here so one test can read them all. */
export function gateTexts(t: Translate) {
  const list = (fs: readonly GateFeature[]): string => featureList(fs, t)
  return {
    warnTitle: (game: string): string => t('games.gate.warnTitle', { game }),
    warnBody: (name: string, risky: readonly GateFeature[]): string => t('games.gate.warnBody', { name, features: list(risky) }),
    blockTitle: (game: string): string => t('games.gate.blockTitle', { game }),
    blockBody: (name: string, skipped: readonly GateFeature[]): string => t('games.gate.blockBody', { name, features: list(skipped) }),
    skippedByYou: (skipped: readonly GateFeature[]): string => t('games.gate.skippedByYou', { features: list(skipped) }),
    recordWarned: (name: string, risky: readonly GateFeature[]): string => t('games.gate.recordWarned', { name, features: list(risky) }),
    recordSkipped: (name: string, skipped: readonly GateFeature[]): string => t('games.gate.recordSkipped', { name, features: list(skipped) }),
    bypassStopped: (game: string): string => t('games.gate.bypassStopped', { game }),
    bypassStopFailed: (game: string, why: string): string => t('games.gate.bypassStopFailed', { game, why }),
    driversTitle: (game: string): string => t('games.gate.driversTitle', { game }),
    driversFound: (name: string, labels: readonly string[]): string => t('games.gate.driversFound', { name, labels: labels.join('; ') }),
    recordDrivers: (labels: readonly string[]): string => t('games.gate.recordDrivers', { labels: labels.join('; ') }),
    notDocumented: t('games.gate.notDocumented'),
    header: t('games.gate.header'),
    intro: t('games.gate.intro'),
    modeWarn: t('games.gate.modeWarn'),
    modeBlock: t('games.gate.modeBlock'),
    modeOff: t('games.gate.modeOff'),
    neverBlocks: t('games.gate.neverBlocks'),
    stopBypass: t('games.gate.stopBypass'),
    stopBypassHint: t('games.gate.stopBypassHint'),
    skipButton: t('games.gate.skipButton')
  } as const
}

/** The skip actions as the session record words them, plus the notice. */
export function gateNotice(profile: AcProfile, decision: GateDecision, gameName: string, t: Translate): { title: string; body: string; record: string } | null {
  const name = profile.name ?? t('games.ac.its')
  if (!decision.active) return null
  const g = gateTexts(t)
  if (decision.mode === 'block' && decision.skip.length > 0) {
    return { title: g.blockTitle(gameName), body: g.blockBody(name, decision.skip), record: g.recordSkipped(name, decision.skip) }
  }
  if (decision.mode === 'warn' && decision.risky.length > 0) {
    return { title: g.warnTitle(gameName), body: g.warnBody(name, decision.risky), record: g.recordWarned(name, decision.risky) }
  }
  return null
}

// ---- the risky-driver scan --------------------------------------------------------------------------------

export type TriState = 'on' | 'off' | 'unknown'

/** Facts read from this PC (injected: tests pass fakes). */
export interface DriverFacts {
  /** Installed kernel / file-system drivers: service name, file path, state ("Running", "Stopped"). */
  drivers: { name: string; path: string | null; state: string | null }[]
  /** Running program names, with .exe. */
  processes: string[]
  testSigning: TriState
  /** Why test-signing is "unknown" (for example that bcdedit needs admin rights). */
  testSigningWhy: string | null
  secureBoot: TriState
  secureBootWhy: string | null
  blocklist: TriState
  blocklistWhy: string | null
}

export type DriverRowState = 'found' | 'not-found' | 'unknown'

export interface DriverRow {
  id: string
  label: string
  state: DriverRowState
  /** What was seen, in plain words. */
  detail: string
  why: string
  affects: string
  /** What the Control Center does about it. */
  gccText: string
  source: string
  reviewed: string
  /** A row that wants attention (something found / a setting that matters is on or off). */
  attention: boolean
}

export interface DriverScanResult {
  tableVersion: number
  tableReviewed: string
  at: string
  rows: DriverRow[]
}

export function scanDrivers(table: AcTable, facts: DriverFacts, now: Date, t: Translate): DriverScanResult {
  const rows: DriverRow[] = []
  for (const e of table.drivers) {
    const dre = e.match.drivers.map((m) => new RegExp(m, 'i'))
    const pre = e.match.processes.map((m) => new RegExp(m, 'i'))
    const drv = facts.drivers.filter((d) => dre.some((r) => r.test(d.name)))
    const prc = [...new Set(facts.processes.filter((p) => pre.some((r) => r.test(p))))]
    const parts: string[] = []
    // The driver state is Windows' own word ("Running"), shown as it is.
    for (const d of drv) parts.push(d.state ? t('games.scan.driverState', { name: d.name, state: d.state.toLowerCase() }) : t('games.scan.driver', { name: d.name }))
    for (const p of prc) parts.push(t('games.scan.program', { name: p }))
    const found = parts.length > 0
    rows.push({
      id: e.id,
      label: e.label,
      state: found ? 'found' : 'not-found',
      detail: found ? t('games.scan.found', { parts: parts.join('; ') }) : t('games.scan.notFound'),
      why: e.why,
      affects: e.affects,
      gccText: e.gccText,
      source: e.source,
      reviewed: e.reviewed,
      attention: found
    })
  }
  const sys = (
    id: string,
    s: AcTable['system']['testsigning'],
    v: TriState,
    why: string | null,
    onText: string,
    offText: string,
    attentionWhen: 'on' | 'off'
  ): DriverRow => ({
    id,
    label: s.label,
    state: v === 'unknown' ? 'unknown' : v === attentionWhen ? 'found' : 'not-found',
    detail: v === 'unknown' ? t('games.scan.notChecked', { why: why ?? t('games.scan.unreadable') }) : v === 'on' ? onText : offText,
    why: s.why,
    affects: s.affects,
    gccText: s.gccText,
    source: s.source,
    reviewed: s.reviewed,
    attention: v === attentionWhen
  })
  rows.push(sys('testsigning', table.system.testsigning, facts.testSigning, facts.testSigningWhy, t('games.scan.testSigningOn'), t('games.scan.testSigningOff'), 'on'))
  rows.push(sys('secureboot', table.system.secureboot, facts.secureBoot, facts.secureBootWhy, t('games.scan.secureBootOn'), t('games.scan.secureBootOff'), 'off'))
  rows.push(sys('blocklist', table.system.blocklist, facts.blocklist, facts.blocklistWhy, t('games.scan.blocklistOn'), t('games.scan.blocklistOff'), 'off'))
  return { tableVersion: table.version, tableReviewed: table.reviewed, at: now.toISOString(), rows }
}

/** Parse `bcdedit /enum {current}` output: the testsigning line, or null when there is none (which means off). */
export function parseTestSigning(bcdeditOutput: string): TriState {
  const m = /^\s*testsigning\s+(\S+)\s*$/im.exec(bcdeditOutput)
  if (!m) return 'off'
  return /^(yes|on|true)$/i.test(m[1] ?? '') ? 'on' : 'off'
}

// ---- the doctor rows ---------------------------------------------------------------------------------------

export interface GateGameRow {
  gameName: string
  anticheat: string
  kernel: boolean | null
  mode: GateMode
  stopBypass: boolean
  risky: GateFeature[]
}

/** Per-game summary for the games on the Games page (no feature is claimed "safe"). */
export function gameGateRow(gameName: string, profile: AcProfile, choice: GateChoice, configured: readonly GateFeature[], t: Translate): GateGameRow {
  const risky = configured.filter((f) => profile.claims.find((c) => c.feature === f)?.status === 'risky')
  return {
    gameName,
    anticheat: antiCheatName(profile, t),
    kernel: profile.kernel,
    mode: resolveGateMode(choice),
    stopBypass: choice.stopBypassBeforeGame === true,
    risky
  }
}
// acgate: end
