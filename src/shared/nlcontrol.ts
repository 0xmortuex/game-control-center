/**
 * Plain-sentence PC control: "get my PC ready for Valorant", "turn off startup apps that waste
 * memory", "set my display to 144 Hz for Apex", "undo that".
 *
 * What this file is: the closed list of things a sentence may turn into, the schemas that check every
 * step, the rule-based sentence reader (no AI needed) and the words of the preview. What it is not: a
 * new capability. Every action id below is a call the app already makes from its own pages (Quick
 * actions, the game boost, the Advanced boost, the refresh rate, the start-up list, the Doctor).
 *
 * Safety shape:
 *  - A step is `{ action, args }` where `action` is one of NL_ACTION_IDS and `args` is checked by a
 *    strict schema for that action. There is no field that could carry a command, a path or a script.
 *  - Nothing runs from here. The main process shows the steps first, runs only what is confirmed, and
 *    goes through each action's own validation and journal.
 *
 * No Node modules: the renderer imports this file.
 */
// nlcontrol: begin
import { z } from 'zod'
import type { GateFeature } from './acgate'
import { idSchema } from './schemas'

export const NL_FILE = 'nlcontrol.json'
export const NL_FILE_VERSION = 1
/** How many finished plans are remembered for "undo that". */
export const NL_MAX_RUNS = 20
export const NL_MAX_STEPS = 8
export const NL_MAX_TEXT = 300

// ---- the closed list -----------------------------------------------------------------------------------

export const NL_ACTION_IDS = [
  'gamma.set',
  'overlay.set',
  'crosshair.set',
  'mic.set',
  'bypass.set',
  'boost.apply',
  'boost.restore',
  'boost2.apply',
  'boost2.restore',
  'display.set',
  'startup.disable',
  'doctor.check'
] as const
export type NlActionId = (typeof NL_ACTION_IDS)[number]

const hzSchema = z.number().int().min(24).max(1000)

/** Every step a plan may contain. Strict: an unknown action or an extra field is refused, never ignored. */
export const planStepSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('gamma.set'), args: z.object({ mode: z.enum(['off', 'light', 'strong']) }).strict() }).strict(),
  z.object({ action: z.literal('overlay.set'), args: z.object({ visible: z.boolean() }).strict() }).strict(),
  z.object({ action: z.literal('crosshair.set'), args: z.object({ visible: z.boolean() }).strict() }).strict(),
  z.object({ action: z.literal('mic.set'), args: z.object({ on: z.boolean() }).strict() }).strict(),
  z.object({ action: z.literal('bypass.set'), args: z.object({ on: z.boolean() }).strict() }).strict(),
  z.object({ action: z.literal('boost.apply'), args: z.object({ gameId: idSchema }).strict() }).strict(),
  z.object({ action: z.literal('boost.restore'), args: z.object({}).strict() }).strict(),
  z.object({ action: z.literal('boost2.apply'), args: z.object({ gameId: idSchema }).strict() }).strict(),
  z.object({ action: z.literal('boost2.restore'), args: z.object({}).strict() }).strict(),
  z.object({ action: z.literal('display.set'), args: z.object({ gameId: idSchema, hz: hzSchema.nullable() }).strict() }).strict(),
  z.object({ action: z.literal('startup.disable'), args: z.object({ entryId: z.string().min(1).max(600) }).strict() }).strict(),
  z.object({ action: z.literal('doctor.check'), args: z.object({}).strict() }).strict()
])
export type PlanStep = z.infer<typeof planStepSchema>

export const planStepsSchema = z.array(planStepSchema).min(1).max(NL_MAX_STEPS)

/** The sentence the person typed or pasted. Control characters are refused, not stripped. */
export const nlTextSchema = z
  .string()
  .max(NL_MAX_TEXT)
  .refine((s) => s.trim().length > 0, 'Type what you want done.')
  // eslint-disable-next-line no-control-regex
  .refine((s) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s), 'The sentence has characters that cannot be read.')

// ---- what the matcher knows about this PC ----------------------------------------------------------------------

export interface NlGame {
  id: string
  name: string
  exe: string
}

export interface NlStartupEntry {
  id: string
  name: string
  enabled: boolean
  canChange: boolean
  isSelf: boolean
  impact: 'high' | 'medium' | 'low' | 'unknown'
}

export interface NlContext {
  games: readonly NlGame[]
  startup: readonly NlStartupEntry[]
  /** Refresh rates (Hz) the display offers now; empty when they could not be read. */
  supportedHz: readonly number[]
}

export type NlInterpretation =
  | { kind: 'plan'; steps: PlanStep[]; source: 'rules' | 'ai'; notes: string[] }
  | { kind: 'undo' }
  | { kind: 'ask'; question: string; options: { label: string; text: string }[] }
  | { kind: 'none'; message: string }

// ---- words ---------------------------------------------------------------------------------------------------------

/**
 * The words the reader listens for, per language. The app ships English only today (it has no other
 * strings), so `en` is the one table; another language is one more entry here, nothing else.
 */
export interface NlLexicon {
  undo: RegExp
  doctor: RegExp
  startup: RegExp
  startupWaste: RegExp
  startupEnable: RegExp
  display: RegExp
  displayDefault: RegExp
  displayMax: RegExp
  boostRestore: RegExp
  boost2: RegExp
  boost: RegExp
  gamma: RegExp
  gammaOff: RegExp
  gammaStrong: RegExp
  gammaLight: RegExp
  overlay: RegExp
  crosshair: RegExp
  mic: RegExp
  bypass: RegExp
  off: RegExp
  on: RegExp
  split: RegExp
  stopWords: ReadonlySet<string>
}

export const NL_LEXICONS: Record<string, NlLexicon> = {
  en: {
    undo: /\b(undo|revert|roll ?back|put (?:it|that|this|them|everything|my pc|my computer) back|take (?:it|that|this) back|reverse (?:it|that|this))\b/,
    doctor: /\b(doctor|diagnos\w*|health ?check|check (?:up|my pc|my computer|everything|the pc)|what s wrong|something (?:is )?wrong|scan my pc)\b/,
    startup: /\b(start ?up|start up|at boot|at login|when (?:windows|i) (?:starts?|boots?|logs? in))\b/,
    startupWaste: /\b(waste\w*|memory|ram|slow\w*|heavy|hogs?|bloat\w*|high impact|resource\w*|unneeded|unnecessary|useless|junk|drain\w*|eat\w*|hungry)\b/,
    startupEnable: /\b(turn on|enable|add|allow)\b/,
    display: /\b(refresh|hz|hertz|display|monitor|screen)\b/,
    displayDefault: /\b(default|normal|auto|automatic|leave|stop changing|as it is|original)\b/,
    displayMax: /\b(max|maximum|highest|fastest|top)\b/,
    boostRestore: /\b(?:(?:restore|stop|end|finish|off|disable|cancel)\w*\b.*\bboost\w*|boost\w*\b.*\b(?:off|restore\w*|finished)|put back after)\b/,
    boost2: /\b(?:advanced\b.*\bboost\w*|boost\w*\b.*\badvanced|boost2|tweaks?)\b/,
    boost: /\b(ready|prepare|prep|boost\w*|speed up|optimi[sz]e\w*|tune|free up|faster|get set|game mode)\b/,
    gamma: /\b(gamma|brightness|brighter|darker|dark (?:scenes|games|areas)|night vision)\b/,
    gammaOff: /\b(off|normal|reset|default|none|disable)\b/,
    gammaStrong: /\b(strong\w*|max\w*|a lot|much brighter|very bright|full|high)\b/,
    gammaLight: /\b(light\w*|bit|little|slight\w*|small|gentle|mild|low)\b/,
    overlay: /\b(overlay|fps counter|fps|stats|frame rate)\b/,
    crosshair: /\b(crosshair|cross hair|reticle)\b/,
    mic: /\b(mic|microphone)\b/,
    bypass: /\b(bypass|zapret|unblock|winws)\b/,
    off: /\b(off|stop|disable|disabled|hide|close|deactivate|kill|remove|end)\b/,
    on: /\b(on|start|enable|enabled|show|open|activate|run|launch|begin)\b/,
    split: /\s*(?:,|;|\band then\b|\bthen\b|\band also\b|\balso\b|\band\b|&|\+)\s*/,
    stopWords: new Set(['the', 'game', 'games', 'legends', 'online', 'edition', 'simulator', 'classic', 'remastered', 'definitive', 'remake', 'for', 'and', 'of', 'to'])
  }
}

export function lexiconFor(language: string): NlLexicon {
  const l = NL_LEXICONS[language.toLowerCase().split('-')[0] ?? 'en']
  return l ?? (NL_LEXICONS['en'] as NlLexicon)
}

// ---- reading a sentence --------------------------------------------------------------------------------------------

/** Lower case, letters and digits only, single spaces. "Counter-Strike 2" -> "counter strike 2". */
export function normalizeText(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function hasWord(hay: string, needle: string): boolean {
  return needle.length > 0 && ` ${hay} `.includes(` ${needle} `)
}

/** Games a piece of text names: the full name or the program name wins; a single distinctive word counts when only one game has it. */
export function gamesNamedIn(text: string, games: readonly NlGame[], lex: NlLexicon): NlGame[] {
  const t = normalizeText(text)
  const exact = games.filter((g) => {
    const name = normalizeText(g.name)
    const exe = normalizeText(g.exe.replace(/\.exe$/i, ''))
    return hasWord(t, name) || (exe.length >= 3 && hasWord(t, exe))
  })
  if (exact.length > 0) {
    // "Apex" must not also match "Apex Legends Mobile": keep the games with the longest matching name.
    const longest = Math.max(...exact.map((g) => normalizeText(g.name).length))
    return exact.filter((g) => normalizeText(g.name).length === longest || exact.length === 1)
  }
  const byToken = new Map<string, NlGame[]>()
  for (const g of games) {
    const tokens = normalizeText(g.name)
      .split(' ')
      .filter((x) => x.length >= 4 && !lex.stopWords.has(x))
    for (const tok of new Set(tokens)) byToken.set(tok, [...(byToken.get(tok) ?? []), g])
  }
  const hit = new Map<string, NlGame>()
  for (const [tok, list] of byToken) {
    if (list.length === 1 && hasWord(t, tok)) hit.set((list[0] as NlGame).id, list[0] as NlGame)
  }
  return [...hit.values()]
}

function startupNamedIn(text: string, entries: readonly NlStartupEntry[]): NlStartupEntry[] {
  const t = normalizeText(text)
  return entries.filter((e) => {
    const n = normalizeText(e.name.replace(/\.exe$/i, ''))
    return n.length >= 3 && hasWord(t, n)
  })
}

const MAX_OPTIONS = 6

function askGame(text: string, games: readonly NlGame[], what: string, canonical: (g: NlGame) => string): NlInterpretation {
  void text
  if (games.length === 0) return { kind: 'none', message: `There is no game on the Games page yet, so there is nothing to ${what} for. Add the game first.` }
  return {
    kind: 'ask',
    question: `Which game should I ${what} for?`,
    options: games.slice(0, MAX_OPTIONS).map((g) => ({ label: g.name, text: canonical(g) }))
  }
}

interface ClauseResult {
  out: NlInterpretation
}

function onOff(clause: string, lex: NlLexicon): boolean | null {
  const off = lex.off.test(clause)
  const on = lex.on.test(clause)
  if (off && !on) return false
  if (on && !off) return true
  return null
}

function interpretClause(clause: string, scopeGames: readonly NlGame[], ctx: NlContext, lex: NlLexicon): ClauseResult {
  const t = normalizeText(clause)
  const named = gamesNamedIn(clause, ctx.games, lex)
  const games = named.length > 0 ? named : scopeGames
  const one = (step: PlanStep): ClauseResult => ({ out: { kind: 'plan', steps: [step], source: 'rules', notes: [] } })
  const gameOrAsk = (what: string, canonical: (g: NlGame) => string): NlGame | ClauseResult => {
    if (games.length === 1) return games[0] as NlGame
    if (games.length > 1) {
      return { out: { kind: 'ask', question: `Which game did you mean?`, options: games.slice(0, MAX_OPTIONS).map((g) => ({ label: g.name, text: canonical(g) })) } }
    }
    if (ctx.games.length === 1) return ctx.games[0] as NlGame
    return { out: askGame(clause, ctx.games, what, canonical) }
  }
  const isResult = (x: NlGame | ClauseResult): x is ClauseResult => 'out' in x

  // Doctor: read-only.
  if (lex.doctor.test(t)) return one({ action: 'doctor.check', args: {} })

  // Start-up apps.
  if (lex.startup.test(t)) {
    if (lex.startupEnable.test(t) && !lex.off.test(t)) {
      return { out: { kind: 'none', message: 'This only turns start-up apps off. To turn one back on, use the Start-up list on the Extras page.' } }
    }
    const pool = ctx.startup.filter((e) => e.enabled && e.canChange && !e.isSelf)
    const byName = startupNamedIn(clause, pool)
    if (byName.length > 0) return { out: { kind: 'plan', steps: byName.slice(0, NL_MAX_STEPS).map((e) => ({ action: 'startup.disable' as const, args: { entryId: e.id } })), source: 'rules', notes: [] } }
    if (lex.startupWaste.test(t)) {
      const heavy = pool.filter((e) => e.impact === 'high')
      if (heavy.length === 0) return { out: { kind: 'none', message: 'No start-up app you can change is marked as a high impact one right now, so there is nothing to turn off.' } }
      return { out: { kind: 'plan', steps: heavy.slice(0, NL_MAX_STEPS).map((e) => ({ action: 'startup.disable' as const, args: { entryId: e.id } })), source: 'rules', notes: heavy.length > NL_MAX_STEPS ? [`Only the first ${NL_MAX_STEPS} are in this plan; ask again afterwards for the rest.`] : [] } }
    }
    return {
      out: {
        kind: 'ask',
        question: 'Which start-up apps should be turned off?',
        options: [
          { label: 'The ones that use the most memory', text: 'turn off startup apps that waste memory' },
          ...pool.slice(0, MAX_OPTIONS - 1).map((e) => ({ label: e.name, text: `turn off startup app ${e.name}` }))
        ]
      }
    }
  }

  // Refresh rate.
  const hzMatch = /(\d{2,3})\s*-?\s*(?:hz|hertz)\b/.exec(clause.toLowerCase()) ?? /\brefresh(?: rate)?(?: to| at| of)?\s+(\d{2,3})\b/.exec(clause.toLowerCase())
  if (hzMatch || (/\brefresh\b/.test(t) && lex.display.test(t))) {
    const g = gameOrAsk('set the refresh rate', (x) => (hzMatch ? `set my display to ${hzMatch[1]} Hz for ${x.name}` : `set my display refresh rate for ${x.name}`))
    if (isResult(g)) return g
    if (lex.displayDefault.test(t) && !hzMatch) return one({ action: 'display.set', args: { gameId: g.id, hz: null } })
    const sup = [...ctx.supportedHz].sort((a, b) => b - a)
    if (sup.length === 0) return { out: { kind: 'none', message: 'The display modes could not be read, so a refresh rate cannot be chosen from here.' } }
    if (!hzMatch) {
      if (lex.displayMax.test(t)) return one({ action: 'display.set', args: { gameId: g.id, hz: sup[0] as number } })
      return { out: { kind: 'ask', question: `Which refresh rate for ${g.name}?`, options: sup.slice(0, MAX_OPTIONS).map((hz) => ({ label: `${hz} Hz`, text: `set my display to ${hz} Hz for ${g.name}` })) } }
    }
    const hz = Number(hzMatch[1])
    if (!sup.includes(hz)) {
      return {
        out: {
          kind: 'ask',
          question: `Your display does not offer ${hz} Hz at its current resolution. Which of these?`,
          options: sup.slice(0, MAX_OPTIONS).map((x) => ({ label: `${x} Hz`, text: `set my display to ${x} Hz for ${g.name}` }))
        }
      }
    }
    return one({ action: 'display.set', args: { gameId: g.id, hz } })
  }

  // Take a boost back.
  if (lex.boostRestore.test(t) && /\bboost/.test(t)) {
    if (/\badvanced\b/.test(t)) return one({ action: 'boost2.restore', args: {} })
    return one({ action: 'boost.restore', args: {} })
  }

  // Advanced boost.
  if (lex.boost2.test(t)) {
    const g = gameOrAsk('apply the advanced boost', (x) => `apply the advanced boost for ${x.name}`)
    if (isResult(g)) return g
    return one({ action: 'boost2.apply', args: { gameId: g.id } })
  }

  // Gamma.
  if (lex.gamma.test(t)) {
    if (lex.gammaOff.test(t) && !lex.gammaStrong.test(t)) return one({ action: 'gamma.set', args: { mode: 'off' } })
    if (lex.gammaStrong.test(t)) return one({ action: 'gamma.set', args: { mode: 'strong' } })
    if (lex.gammaLight.test(t) || /\bbrighter\b/.test(t)) return one({ action: 'gamma.set', args: { mode: 'light' } })
    return {
      out: {
        kind: 'ask',
        question: 'How bright should the screen light be?',
        options: [
          { label: 'Off', text: 'gamma off' },
          { label: 'Light', text: 'gamma light' },
          { label: 'Strong', text: 'gamma strong' }
        ]
      }
    }
  }

  // Boost for a game ("ready for ...").
  if (lex.boost.test(t)) {
    const g = gameOrAsk('get ready', (x) => `get my PC ready for ${x.name}`)
    if (isResult(g)) return g
    return one({ action: 'boost.apply', args: { gameId: g.id } })
  }

  // Overlay, crosshair, microphone, bypass: show/hide or start/stop.
  const toggles: { re: RegExp; label: string; build: (on: boolean) => PlanStep; word: [string, string] }[] = [
    { re: lex.crosshair, label: 'the crosshair', build: (on) => ({ action: 'crosshair.set', args: { visible: on } }), word: ['show the crosshair', 'hide the crosshair'] },
    { re: lex.overlay, label: 'the overlay', build: (on) => ({ action: 'overlay.set', args: { visible: on } }), word: ['show the overlay', 'hide the overlay'] },
    { re: lex.mic, label: 'the microphone engine', build: (on) => ({ action: 'mic.set', args: { on } }), word: ['start the microphone', 'stop the microphone'] },
    { re: lex.bypass, label: 'the bypass', build: (on) => ({ action: 'bypass.set', args: { on } }), word: ['start the bypass', 'stop the bypass'] }
  ]
  for (const tg of toggles) {
    if (!tg.re.test(t)) continue
    const v = onOff(t, lex)
    if (v === null) {
      return { out: { kind: 'ask', question: `Turn ${tg.label} on or off?`, options: [{ label: 'On', text: tg.word[0] }, { label: 'Off', text: tg.word[1] }] } }
    }
    return one(tg.build(v))
  }

  return { out: { kind: 'none', message: `I could not turn "${clause.trim().slice(0, 80)}" into something this app does.` } }
}

/**
 * The rule reader. Deterministic: the same sentence on the same PC always gives the same answer. It
 * never guesses between two readings: when a sentence fits more than one game, level or setting it
 * returns a question with the options to click.
 */
export function interpretSentence(text: string, ctx: NlContext, language = 'en'): NlInterpretation {
  const lex = lexiconFor(language)
  const norm = normalizeText(text)
  if (norm === '') return { kind: 'none', message: 'Type what you want done, for example "get my PC ready for Valorant".' }
  if (lex.undo.test(norm) && !/\bboost/.test(norm)) return { kind: 'undo' }
  if (lex.undo.test(norm) && /\b(that|it|this|last|everything)\b/.test(norm)) return { kind: 'undo' }

  const clauses = text.split(lex.split).map((c) => c.trim()).filter((c) => normalizeText(c) !== '')
  const whole = gamesNamedIn(text, ctx.games, lex)
  const scope = whole.length === 1 ? whole : []

  // "gamma and overlay off": a clause with only an on/off word borrows the previous clause's subject.
  const steps: PlanStep[] = []
  const notes: string[] = []
  for (const clause of clauses) {
    const r = interpretClause(clause, scope, ctx, lex).out
    if (r.kind === 'ask') return r
    if (r.kind === 'undo') return r
    if (r.kind === 'none') {
      // "prepare Apex and Valorant": a bare game name after a game step is a second game; one boost serves one game.
      const prev = steps[steps.length - 1]
      const extra = gamesNamedIn(clause, ctx.games, lex)
      if (prev && extra.length > 0 && (prev.action === 'boost.apply' || prev.action === 'boost2.apply' || prev.action === 'display.set')) {
        const all = whole.slice(0, MAX_OPTIONS)
        const say = (g: NlGame): string =>
          prev.action === 'boost.apply' ? `get my PC ready for ${g.name}` : prev.action === 'boost2.apply' ? `apply the advanced boost for ${g.name}` : `set my display to ${prev.args.hz ?? 60} Hz for ${g.name}`
        return { kind: 'ask', question: 'That names more than one game, and one plan serves one game. Which one first?', options: all.map((g) => ({ label: g.name, text: say(g) })) }
      }
      // One unreadable piece makes the whole sentence unclear: say so rather than run a part of it.
      return clauses.length > 1 ? { kind: 'none', message: `${r.message} Nothing was planned; try the parts one at a time.` } : r
    }
    notes.push(...r.notes)
    for (const s of r.steps) {
      if (!steps.some((x) => JSON.stringify(x) === JSON.stringify(s))) steps.push(s)
    }
  }
  if (steps.length === 0) return { kind: 'none', message: 'I could not turn that into something this app does.' }
  const valid = planStepsSchema.safeParse(steps.slice(0, NL_MAX_STEPS))
  if (!valid.success) return { kind: 'none', message: 'That sentence made a step the app does not accept, so nothing was planned.' }
  return { kind: 'plan', steps: valid.data, source: 'rules', notes }
}

// ---- the preview ----------------------------------------------------------------------------------------------------

export type StepRisk = 'low' | 'medium'
/** history = the change goes into the History tab and "undo that" puts it back; setting = a saved choice that is set back to its old value; none = the app cannot take it back by itself. */
export type StepUndo = 'history' | 'setting' | 'none'

export interface StepFacts {
  title: string
  effect: string
  risk: StepRisk
  undo: StepUndo
  undoText: string
  /** The anti-cheat features this step touches (checked per game by the main process). */
  features: GateFeature[]
  /** The game the step is about, when it is about one. */
  gameId: string | null
}

const gameName = (ctx: NlContext, id: string): string => ctx.games.find((g) => g.id === id)?.name ?? 'that game'
const startupName = (ctx: NlContext, id: string): string => ctx.startup.find((e) => e.id === id)?.name ?? id.replace(/^[^:]*:/, '')

export function stepFacts(step: PlanStep, ctx: NlContext): StepFacts {
  switch (step.action) {
    case 'gamma.set':
      return {
        title: step.args.mode === 'off' ? 'Turn the screen light off' : `Turn the screen light to ${step.args.mode}`,
        effect: 'Changes the screen gamma curve (brightness of dark areas) until you change it back.',
        risk: 'low',
        undo: 'history',
        undoText: 'The History tab puts the screen back as it was.',
        features: ['gamma'],
        gameId: null
      }
    case 'overlay.set':
      return {
        title: step.args.visible ? 'Show the stats overlay' : 'Hide the stats overlay',
        effect: 'Shows or hides the app\'s own stats window on top of your game.',
        risk: 'low',
        undo: 'setting',
        undoText: 'Undo sets it back to how it was.',
        features: step.args.visible ? ['overlay'] : [],
        gameId: null
      }
    case 'crosshair.set':
      return {
        title: step.args.visible ? 'Show the crosshair' : 'Hide the crosshair',
        effect: 'Shows or hides the app\'s own crosshair window on top of your game.',
        risk: 'low',
        undo: 'setting',
        undoText: 'Undo sets it back to how it was.',
        features: step.args.visible ? ['crosshair'] : [],
        gameId: null
      }
    case 'mic.set':
      return {
        title: step.args.on ? 'Start the microphone engine' : 'Stop the microphone engine',
        effect: step.args.on ? 'Starts the microphone processing with the preset you chose on the Microphone page.' : 'Stops the microphone processing.',
        risk: 'low',
        undo: 'setting',
        undoText: 'Undo starts or stops it again.',
        features: step.args.on ? ['mic-engine'] : [],
        gameId: null
      }
    case 'bypass.set':
      return {
        title: step.args.on ? 'Start the bypass' : 'Stop the bypass',
        effect: step.args.on ? 'Starts the Zapret bypass with the profile chosen for the quick strip. It needs the admin helper.' : 'Stops the bypass the app started.',
        risk: 'medium',
        undo: 'setting',
        undoText: 'Undo starts or stops it again; it is not listed in the History tab.',
        features: step.args.on ? ['bypass'] : [],
        gameId: null
      }
    case 'boost.apply':
      return {
        title: `Boost for ${gameName(ctx, step.args.gameId)}`,
        effect: 'Closes or pauses the apps you listed for this game, raises its priority and may switch the power plan, until the game ends or you restore.',
        risk: 'medium',
        undo: 'history',
        undoText: 'The History tab restores everything the boost changed.',
        features: ['boost-priority', 'boost-suspend'],
        gameId: step.args.gameId
      }
    case 'boost.restore':
      return {
        title: 'Restore after the boost',
        effect: 'Puts back what the running boost changed.',
        risk: 'low',
        undo: 'none',
        undoText: 'There is nothing to undo; it only puts things back.',
        features: [],
        gameId: null
      }
    case 'boost2.apply':
      return {
        title: `Advanced boost for ${gameName(ctx, step.args.gameId)}`,
        effect: 'Applies the Advanced boost switches you saved for this game (power, priority, memory and similar settings).',
        risk: 'medium',
        undo: 'history',
        undoText: 'The History tab restores each switch it changed.',
        features: ['boost-priority'],
        gameId: step.args.gameId
      }
    case 'boost2.restore':
      return { title: 'Restore after the Advanced boost', effect: 'Puts back what the Advanced boost changed.', risk: 'low', undo: 'none', undoText: 'There is nothing to undo; it only puts things back.', features: [], gameId: null }
    case 'display.set':
      return {
        title: step.args.hz === null ? `Leave the refresh rate alone for ${gameName(ctx, step.args.gameId)}` : `Use ${step.args.hz} Hz for ${gameName(ctx, step.args.gameId)}`,
        effect:
          step.args.hz === null
            ? 'Clears the refresh rate saved for this game; the display is left as it is when it starts.'
            : 'Saves this refresh rate for the game. The display switches when the game starts and goes back when it ends.',
        risk: 'low',
        undo: 'setting',
        undoText: 'Undo saves the previous choice again.',
        features: step.args.hz === null ? [] : ['refresh-rate'],
        gameId: step.args.gameId
      }
    case 'startup.disable':
      return {
        title: `Turn off "${startupName(ctx, step.args.entryId)}" at start-up`,
        effect: 'Windows will no longer start this app when you sign in. The app itself is not removed.',
        risk: 'low',
        undo: 'history',
        undoText: 'The History tab turns it back on.',
        features: [],
        gameId: null
      }
    case 'doctor.check':
      return { title: 'Run the Doctor checks', effect: 'Reads the state of this PC and the app and lists what needs attention. Changes nothing.', risk: 'low', undo: 'none', undoText: 'Nothing to undo; it only reads.', features: [], gameId: null }
  }
}

export interface PreviewGate {
  state: 'ok' | 'warn' | 'blocked'
  /** Words for the row; empty when the state is ok. */
  text: string
}

export interface PreviewStep extends StepFacts {
  index: number
  action: NlActionId
  args: Record<string, unknown>
  gate: PreviewGate
  /** Why the step cannot run right now (not available, blocked), or null. */
  unavailable: string | null
  /** Checked by default: not blocked, not unavailable, not a warned-risky step. */
  defaultOn: boolean
}

export interface PlanPreview {
  planId: string
  text: string
  source: 'rules' | 'ai'
  steps: PreviewStep[]
  notes: string[]
  /** One line the page shows above the list. */
  headline: string
}

export interface UndoPreviewItem {
  title: string
  how: string
  /** Whether "undo that" can take this one back. */
  possible: boolean
}

export interface UndoPreview {
  runId: string
  at: string
  text: string
  items: UndoPreviewItem[]
  possible: number
}

export type NlResult =
  | { kind: 'plan'; preview: PlanPreview }
  | { kind: 'undo'; preview: UndoPreview | null; message: string }
  | { kind: 'ask'; question: string; options: { label: string; text: string }[] }
  | { kind: 'none'; message: string }

export type StepOutcomeKind = 'done' | 'refused' | 'failed' | 'skipped' | 'not-run'

export interface StepOutcome {
  index: number
  title: string
  result: StepOutcomeKind
  /** A plain sentence: what happened or why not. */
  detail: string
}

export interface NlRunResult {
  runId: string
  outcomes: StepOutcome[]
  done: number
  problems: number
}

export interface NlUndoResult {
  runId: string
  lines: { title: string; result: 'restored' | 'already-back' | 'refused' | 'failed' | 'cannot'; detail: string }[]
  restored: number
  problems: number
}

export interface NlAssistState {
  /** The chosen local model, or null = rules only. */
  model: string | null
  /** Models Ollama lists on this PC (empty when it is absent or not asked yet). */
  models: string[]
  /** One sentence about the helper's state, for the page. */
  message: string
}

// ---- the run record ---------------------------------------------------------------------------------------------------

export const stepRecordSchema = z
  .object({
    action: z.enum(NL_ACTION_IDS),
    title: z.string().max(200),
    result: z.enum(['done', 'refused', 'failed', 'skipped', 'not-run']),
    detail: z.string().max(400),
    /** Journal entries this step created (History tab ids). */
    entryIds: z.array(z.string().max(80)).max(200),
    /** The step that puts a saved choice back, for steps whose undo is "setting". Validated like any plan step. */
    inverse: planStepSchema.nullable(),
    undone: z.boolean()
  })
  .strict()
export type StepRecord = z.infer<typeof stepRecordSchema>

export const runRecordSchema = z
  .object({
    id: z.string().min(1).max(80),
    at: z.string(),
    text: z.string().max(NL_MAX_TEXT),
    source: z.enum(['rules', 'ai']),
    steps: z.array(stepRecordSchema).max(NL_MAX_STEPS)
  })
  .strict()
export type RunRecord = z.infer<typeof runRecordSchema>

export const nlFileSchema = z
  .object({
    version: z.literal(NL_FILE_VERSION),
    /** The local Ollama model that may help read a sentence; null = rules only (the default). */
    model: z.string().min(1).max(120).nullable(),
    runs: z.array(runRecordSchema).max(NL_MAX_RUNS)
  })
  .strict()
export type NlFile = z.infer<typeof nlFileSchema>

export function createDefaultNlFile(): NlFile {
  return { version: NL_FILE_VERSION, model: null, runs: [] }
}

// ---- the optional local-model helper ----------------------------------------------------------------------------------

/**
 * The words the model gets. Only masked, small facts: the sentence (masked), the names of the games,
 * the refresh rates and the names of start-up apps that are on. The model is told the closed list and
 * asked for JSON; whatever it sends is checked by `parseAssistAnswer`.
 */
export function buildAssistPrompt(sentence: string, ctx: NlContext, mask: (t: string) => string): { system: string; user: string } {
  const games = ctx.games.slice(0, 40).map((g) => `${g.id} = ${mask(g.name)}`)
  const startup = ctx.startup
    .filter((e) => e.enabled && e.canChange && !e.isSelf)
    .slice(0, 40)
    .map((e) => `${e.id} = ${mask(e.name)} (impact ${e.impact})`)
  const system = [
    'You turn one sentence about a Windows gaming PC into a short list of steps. You may ONLY use the actions below.',
    'Answer with one JSON object and nothing else: {"steps":[{"action":"<id>","args":{...}}],"question":null}',
    'If the sentence is unclear, answer {"steps":[],"question":"<one short question>"}.',
    'Never write commands, file paths, URLs or scripts. Use only game ids and start-up ids from the lists.',
    '',
    'Actions:',
    'gamma.set {"mode":"off"|"light"|"strong"}',
    'overlay.set {"visible":true|false}',
    'crosshair.set {"visible":true|false}',
    'mic.set {"on":true|false}',
    'bypass.set {"on":true|false}',
    'boost.apply {"gameId":"<game id>"}',
    'boost.restore {}',
    'boost2.apply {"gameId":"<game id>"}',
    'boost2.restore {}',
    'display.set {"gameId":"<game id>","hz":<number or null>}',
    'startup.disable {"entryId":"<start-up id>"}',
    'doctor.check {}'
  ].join('\n')
  const user = [
    `Sentence: ${mask(sentence)}`,
    `Games: ${games.length > 0 ? games.join('; ') : 'none'}`,
    `Refresh rates: ${ctx.supportedHz.length > 0 ? ctx.supportedHz.join(', ') : 'unknown'}`,
    `Start-up apps that are on: ${startup.length > 0 ? startup.join('; ') : 'none'}`
  ].join('\n')
  return { system, user }
}

export class AssistAnswerError extends Error {
  override name = 'AssistAnswerError'
}

/**
 * Reads the model's answer. Anything outside the closed list raises (the caller drops the answer and
 * says so): an unknown action, an extra field, a game or start-up id that is not on this PC, a refresh
 * rate the display does not offer. A question from the model is returned as a question.
 */
export function parseAssistAnswer(raw: string, ctx: NlContext): NlInterpretation {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) throw new AssistAnswerError('The helper did not answer with the expected format.')
  let json: unknown
  try {
    json = JSON.parse(raw.slice(start, end + 1))
  } catch {
    throw new AssistAnswerError('The helper did not answer with valid JSON.')
  }
  const shape = z.object({ steps: z.array(z.unknown()).max(NL_MAX_STEPS), question: z.string().max(200).nullable().optional() }).strict().safeParse(json)
  if (!shape.success) throw new AssistAnswerError('The helper answered with fields this app does not accept.')
  if (shape.data.steps.length === 0) {
    const q = shape.data.question?.trim()
    if (q) return { kind: 'ask', question: q, options: [] }
    return { kind: 'none', message: 'The helper could not turn that into something this app does.' }
  }
  const steps = planStepsSchema.safeParse(shape.data.steps)
  if (!steps.success) throw new AssistAnswerError('The helper suggested something that is not one of the actions this app has, so it was ignored.')
  const gameIds = new Set(ctx.games.map((g) => g.id))
  const startupIds = new Set(ctx.startup.filter((e) => e.enabled && e.canChange && !e.isSelf).map((e) => e.id))
  for (const s of steps.data) {
    if ((s.action === 'boost.apply' || s.action === 'boost2.apply' || s.action === 'display.set') && !gameIds.has(s.args.gameId)) {
      throw new AssistAnswerError('The helper named a game that is not on the Games page, so its answer was ignored.')
    }
    if (s.action === 'startup.disable' && !startupIds.has(s.args.entryId)) {
      throw new AssistAnswerError('The helper named a start-up app that is not on your list, so its answer was ignored.')
    }
    if (s.action === 'display.set' && s.args.hz !== null && !ctx.supportedHz.includes(s.args.hz)) {
      throw new AssistAnswerError('The helper chose a refresh rate the display does not offer, so its answer was ignored.')
    }
  }
  return { kind: 'plan', steps: steps.data, source: 'ai', notes: ['Written by a model on this PC from your sentence. It may be wrong; read each step before you run it.'] }
}
// nlcontrol: end
