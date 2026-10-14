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
import type { GamePreset } from './preset-schema'

// ---- features --------------------------------------------------------------------------------------------

/** The things the Control Center can switch on for a game. One name each, used by the gate, the table and the pages. */
export const GATE_FEATURES = ['overlay', 'crosshair', 'boost-priority', 'boost-suspend', 'bypass', 'gamma', 'mic-engine', 'refresh-rate'] as const
export type GateFeature = (typeof GATE_FEATURES)[number]

export const FEATURE_LABELS: Record<GateFeature, string> = {
  overlay: 'the stats overlay window',
  crosshair: 'the crosshair overlay window',
  'boost-priority': 'boost: priority, CPU cores and efficiency mode',
  'boost-suspend': 'boost: suspending other apps',
  bypass: 'the bypass (WinDivert)',
  gamma: 'screen gamma',
  'mic-engine': 'the microphone engine preset',
  'refresh-rate': 'the display refresh rate'
}

export type ClaimStatus = 'ok' | 'risky' | 'unknown'

/** The only three words the pages use for a claim. */
export const CLAIM_LABELS: Record<ClaimStatus, string> = {
  ok: 'documented as OK',
  risky: 'documented as risky',
  unknown: 'not documented'
}

export const GATE_MODES = ['warn', 'block', 'off'] as const
export type GateMode = (typeof GATE_MODES)[number]
export const DEFAULT_GATE_MODE: GateMode = 'warn'

export const GATE_MODE_LABELS: Record<GateMode, string> = {
  warn: 'Warn me',
  block: 'Block risky actions for this game',
  off: 'Off'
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
export function parseAcTable(raw: unknown): AcTable {
  const r = acTableSchema.safeParse(raw)
  if (!r.success) {
    const i = r.error.issues[0]
    throw new Error(`The anti-cheat table is not valid: ${i ? `${i.path.map(String).join('.')}: ${i.message}` : 'schema mismatch'}`)
  }
  for (const p of r.data.products) {
    for (const m of p.match) {
      try {
        new RegExp(m, 'i')
      } catch {
        throw new Error(`The anti-cheat table is not valid: product ${p.id} has a match pattern that is not a regular expression ("${m}").`)
      }
    }
  }
  for (const d of r.data.drivers) {
    for (const m of [...d.match.drivers, ...d.match.processes]) {
      try {
        new RegExp(m, 'i')
      } catch {
        throw new Error(`The anti-cheat table is not valid: driver row ${d.id} has a pattern that is not a regular expression ("${m}").`)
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

const unknownClaim = (feature: GateFeature): AcClaim => ({
  feature,
  status: 'unknown',
  label: CLAIM_LABELS.unknown,
  text: `Nothing is documented about ${FEATURE_LABELS[feature]} with this anti-cheat.`,
  source: '',
  reviewed: ''
})

const fromTable = (feature: GateFeature, c: TableClaim): AcClaim => ({
  feature,
  status: c.status,
  label: CLAIM_LABELS[c.status],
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
export function buildAcProfile(preset: PresetAc | null, table: AcTable): AcProfile {
  const ac = preset?.antiCheat ?? null
  const name = ac?.name && !UNNAMED.test(ac.name.trim()) ? ac.name : null
  const product = matchProduct(table, ac?.name ?? null)
  let kernel: boolean | null = ac?.kernel ?? null
  let kernelBasis = 'not stated'
  if (ac?.kernel === true) kernelBasis = "kernel-level (the game's research data)"
  else if (ac?.kernel === false) kernelBasis = "not kernel-level (the game's research data)"
  else if (product !== null) {
    kernel = product.kernel
    kernelBasis = `${product.kernel ? 'kernel-level' : 'not kernel-level'} (general knowledge about ${product.name}, not stated by the game's research data)`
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
        label: CLAIM_LABELS.risky,
        text: `The research data for this game flags ${FEATURE_LABELS[feature]} as a concern for its anti-cheat${note !== null && /precaution/i.test(note) ? ' as a precaution (no ban is documented)' : ''}.`,
        source: "This game's research data (gccConcerns)",
        reviewed
      })
    }
    const own = product?.claims[feature]
    if (own) candidates.push(fromTable(feature, own))
    if (kernel === true) {
      const d = table.kernelDefaults.claims[feature]
      if (d) candidates.push(fromTable(feature, d))
    }
    const risky = candidates.find((c) => c.status === 'risky')
    if (risky) return risky
    const ok = candidates.find((c) => c.status === 'ok')
    return ok ?? unknownClaim(feature)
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

/** "Anti-cheat: Easy Anti-Cheat, kernel-level" / "Anti-cheat: none documented". Never says "safe". */
export function antiCheatLine(p: AcProfile): string {
  if (!p.named || p.name === null) return 'Anti-cheat: none documented'
  const k = p.kernel === true ? ', kernel-level' : p.kernel === false ? ', not kernel-level' : ''
  return `Anti-cheat: ${p.name}${k}`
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

const list = (fs: readonly GateFeature[]): string => fs.map((f) => FEATURE_LABELS[f]).join(', ')

/** The words of the notice and of the session record. Kept here so one test can read them all. */
export const GATE_TEXTS = {
  warnTitle: (game: string): string => `${game}: its anti-cheat documents some of what is switched on for it`,
  warnBody: (name: string, risky: readonly GateFeature[]): string =>
    `${name} is a kernel-level anti-cheat. It is documented as risky for: ${list(risky)}. Click here to skip these for this session. Documentation is not proof, so this is a choice for you to make.`,
  blockTitle: (game: string): string => `${game}: risky actions were skipped`,
  blockBody: (name: string, skipped: readonly GateFeature[]): string =>
    `Skipped because ${name} documents them as risky: ${list(skipped)}. The game itself was not stopped or delayed. Change this on the game's card on the Games page.`,
  skippedByYou: (skipped: readonly GateFeature[]): string => `You chose to skip for this session: ${list(skipped)}.`,
  recordWarned: (name: string, risky: readonly GateFeature[]): string => `Anti-cheat gate: ${name}; warned about ${list(risky)}.`,
  recordSkipped: (name: string, skipped: readonly GateFeature[]): string => `Anti-cheat gate: ${name}; skipped ${list(skipped)}.`,
  bypassStopped: (game: string): string => `The bypass was stopped because ${game} starts and you chose "Stop the bypass before this game".`,
  bypassStopFailed: (game: string, why: string): string => `The bypass could not be stopped for ${game}: ${why}`,
  driversTitle: (game: string): string => `${game}: drivers and settings worth a look`,
  driversFound: (name: string, labels: readonly string[]): string =>
    `Found on this PC, and listed as a concern for kernel anti-cheats such as ${name}: ${labels.join('; ')}. Open the Doctor, group "Game readiness", for what each one is and what this app does about it. This only reads; nothing was changed.`,
  recordDrivers: (labels: readonly string[]): string => `Driver scan before the game: ${labels.join('; ')}.`,
  notDocumented: 'Not documented means no source says either way. It is not a statement that the feature is fine.',
  header: 'Anti-cheat and the Control Center',
  intro:
    'This is documentation about the anti-cheat this game uses and which Control Center features it documents as a problem. It comes from the game\'s research data and a small bundled table, each line with its source and review date. It is not proof and it is not a promise either way.',
  modeWarn: 'Show a notice when something documented as risky is about to run, with one click to skip it for this session.',
  modeBlock: 'Skip the actions documented as risky for this game by themselves, and say which were skipped.',
  modeOff: 'Do not look at this game before it starts.',
  neverBlocks: 'The game itself is never stopped or delayed by this.',
  stopBypass: 'Stop the bypass before this game',
  stopBypassHint: 'When this game starts and the bypass is running, stop it through the usual stop button path. Needed only if you run a bypass for other things.',
  skipButton: 'Skip risky actions this session'
} as const

/** The skip actions as the session record words them, plus the notice. */
export function gateNotice(profile: AcProfile, decision: GateDecision, gameName: string): { title: string; body: string; record: string } | null {
  const name = profile.name ?? 'its anti-cheat'
  if (!decision.active) return null
  if (decision.mode === 'block' && decision.skip.length > 0) {
    return { title: GATE_TEXTS.blockTitle(gameName), body: GATE_TEXTS.blockBody(name, decision.skip), record: GATE_TEXTS.recordSkipped(name, decision.skip) }
  }
  if (decision.mode === 'warn' && decision.risky.length > 0) {
    return { title: GATE_TEXTS.warnTitle(gameName), body: GATE_TEXTS.warnBody(name, decision.risky), record: GATE_TEXTS.recordWarned(name, decision.risky) }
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

export function scanDrivers(table: AcTable, facts: DriverFacts, now: Date): DriverScanResult {
  const rows: DriverRow[] = []
  for (const e of table.drivers) {
    const dre = e.match.drivers.map((m) => new RegExp(m, 'i'))
    const pre = e.match.processes.map((m) => new RegExp(m, 'i'))
    const drv = facts.drivers.filter((d) => dre.some((r) => r.test(d.name)))
    const prc = [...new Set(facts.processes.filter((p) => pre.some((r) => r.test(p))))]
    const parts: string[] = []
    for (const d of drv) parts.push(`driver ${d.name}${d.state ? ` (${d.state.toLowerCase()})` : ''}`)
    for (const p of prc) parts.push(`program ${p} is running`)
    const found = parts.length > 0
    rows.push({
      id: e.id,
      label: e.label,
      state: found ? 'found' : 'not-found',
      detail: found ? `Found: ${parts.join('; ')}.` : 'Not found among the installed drivers or running programs.',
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
    detail: v === 'unknown' ? `Not checked: ${why ?? 'it could not be read.'}` : v === 'on' ? onText : offText,
    why: s.why,
    affects: s.affects,
    gccText: s.gccText,
    source: s.source,
    reviewed: s.reviewed,
    attention: v === attentionWhen
  })
  rows.push(sys('testsigning', table.system.testsigning, facts.testSigning, facts.testSigningWhy, 'Test-signing mode is ON.', 'Test-signing mode is off.', 'on'))
  rows.push(sys('secureboot', table.system.secureboot, facts.secureBoot, facts.secureBootWhy, 'Secure Boot is on.', 'Secure Boot is off.', 'off'))
  rows.push(sys('blocklist', table.system.blocklist, facts.blocklist, facts.blocklistWhy, "Windows' vulnerable-driver block list is on.", "Windows' vulnerable-driver block list is off.", 'off'))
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
export function gameGateRow(gameName: string, profile: AcProfile, choice: GateChoice, configured: readonly GateFeature[]): GateGameRow {
  const risky = configured.filter((f) => profile.claims.find((c) => c.feature === f)?.status === 'risky')
  return {
    gameName,
    anticheat: antiCheatLine(profile).replace(/^Anti-cheat: /, ''),
    kernel: profile.kernel,
    mode: resolveGateMode(choice),
    stopBypass: choice.stopBypassBeforeGame === true,
    risky
  }
}
// acgate: end
