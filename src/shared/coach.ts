/**
 * Local AI coach: "Explain this" for a finding, written by the person's OWN Ollama model.
 *
 * Pure: no clock, no network, no files, no Electron. The main process (src/main/coach) talks to
 * Ollama; this file holds the shapes, the prompt builder, the masking and the answer parser.
 *
 * The rules that this file enforces and tests/coach-prompt.test.ts proves:
 *  - Only text the app already shows for the finding goes in, and all of it passes the same
 *    redactor the Doctor export uses plus a second pass for paths, IP addresses and MAC addresses.
 *  - The prompt has a hard size bound; facts are dropped from the end, never the instructions.
 *  - The model can only SUGGEST. A suggestion may carry an "open" tag that names an existing app
 *    page from a fixed list; the page opens that page's own preview or confirm. Nothing is applied.
 */
import { z } from 'zod'
import type { Translate } from './i18n'

// coach: begin

export const COACH_FILE = 'coach.json'
export const COACH_FILE_VERSION = 1

/** What the finding is, for the title of the question and the page that asked. */
export const COACH_SUBJECT_KINDS = ['doctor-finding', 'lag-incident', 'flight-cause', 'throttle', 'bottleneck', 'boost-failure'] as const
export type CoachSubjectKind = (typeof COACH_SUBJECT_KINDS)[number]

/** English on purpose: this goes into the prompt for the model (the page shows insights.coach.* texts). */
export const COACH_KIND_LABEL: Readonly<Record<CoachSubjectKind, string>> = {
  'doctor-finding': 'A Doctor finding',
  'lag-incident': 'A lag incident',
  'flight-cause': 'A cause found by the flight recorder',
  throttle: 'A throttling verdict',
  bottleneck: 'A bottleneck verdict',
  'boost-failure': 'A boost step that did not work'
}

/**
 * Where a suggestion may point. Each is an existing page; that page shows its own preview or
 * confirm. The coach never applies anything.
 */
export const COACH_ACTION_IDS = ['boost', 'doctor', 'overlay', 'network', 'sessions', 'settings', 'tools', 'bypass'] as const
export type CoachActionId = (typeof COACH_ACTION_IDS)[number]

/** English on purpose: the prompt names the pages with these (the buttons use insights.coach.action.*). */
export const COACH_ACTION_LABEL: Readonly<Record<CoachActionId, string>> = {
  boost: 'Open Game boost',
  doctor: 'Open Doctor',
  overlay: 'Open Overlay',
  network: 'Open Network',
  sessions: 'Open Sessions',
  settings: 'Open Settings',
  tools: 'Open Tools',
  bypass: 'Open Bypass'
}


// ---- limits -------------------------------------------------------------------------------------

export const MAX_FACTS = 12
export const MAX_FACT_CHARS = 300
export const MAX_TITLE_CHARS = 160
export const MAX_STEPS = 6
/** The user message is never longer than this many characters, whatever the finding holds. */
export const MAX_PROMPT_CHARS = 3500
/** The model is asked for at most this many tokens. */
export const MAX_ANSWER_TOKENS = 400
export const COACH_TIMEOUT_MS = 90_000
export const MAX_ANSWER_CHARS = 2000
export const MAX_STEP_CHARS = 300

// ---- shapes -------------------------------------------------------------------------------------

export const coachSubjectSchema = z
  .object({
    kind: z.enum(COACH_SUBJECT_KINDS),
    title: z.string().min(1).max(MAX_TITLE_CHARS),
    /** The readings and sentences the page already shows for this finding. */
    facts: z.array(z.string().min(1).max(MAX_FACT_CHARS)).max(MAX_FACTS),
    /** What the app's own rules already concluded: shown when no model is set up, and given to the model as context. */
    ruleBased: z
      .object({
        summary: z.string().max(400),
        steps: z.array(z.string().max(MAX_STEP_CHARS)).max(MAX_STEPS)
      })
      .strict()
      .nullable(),
    /** The pages a suggestion for this finding may point at. */
    actions: z.array(z.enum(COACH_ACTION_IDS)).max(COACH_ACTION_IDS.length)
  })
  .strict()
export type CoachSubject = z.infer<typeof coachSubjectSchema>

export const coachFileSchema = z.object({ version: z.literal(COACH_FILE_VERSION), model: z.string().min(1).max(120).nullable() }).strict()
export type CoachFile = z.infer<typeof coachFileSchema>
export function createDefaultCoachFile(): CoachFile {
  return { version: COACH_FILE_VERSION, model: null }
}

export const coachModelSchema = z.string().min(1).max(120).nullable()

export type CoachState =
  /** No model chosen: the coach is off. */
  | 'off'
  /** A model is chosen and Ollama has it. */
  | 'ready'
  /** Ollama did not answer on this PC. */
  | 'no-ollama'
  /** A model is chosen but Ollama does not list it any more. */
  | 'model-missing'

export interface CoachStatus {
  state: CoachState
  /** The chosen model, or null. */
  model: string | null
  /** The models Ollama lists, empty when it is absent. */
  models: string[]
  /** One plain sentence about the state. */
  message: string
}

export interface CoachPreview {
  /** The exact message that is sent as the question. */
  sees: string
  /** The exact instructions sent with it. */
  instructions: string
  chars: number
  /** Some facts were left out to stay under the size bound. */
  truncated: boolean
}

export interface CoachStep {
  text: string
  /** A page to open, from the fixed list, or null. */
  action: CoachActionId | null
}

export type CoachResult =
  | {
      kind: 'answer'
      explanation: string
      steps: CoachStep[]
      /** The (masked) lines the answer is based on: exactly what was sent. */
      evidence: string[]
      model: string
      label: string
      cached: boolean
      ms: number
    }
  | { kind: 'cancelled' }

// ---- masking ------------------------------------------------------------------------------------

const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`
const IPV4 = new RegExp(String.raw`(?<![\d.])${OCTET}(?:\.${OCTET}){3}(?!\.?\d)`, 'g')
const IPV6 = new RegExp(
  String.raw`(?<![\w:])(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}(?![\w:])|(?<![\w:])(?:[0-9a-fA-F]{1,4}:){0,6}[0-9a-fA-F]{0,4}::(?:[0-9a-fA-F]{1,4}:){0,6}[0-9a-fA-F]{0,4}(?![\w:])`,
  'g'
)
const MAC = /\b[0-9a-fA-F]{2}(?:[:-][0-9a-fA-F]{2}){5}\b/g
// A folder name may hold spaces ("C:\Users\Some One\x"); only the last part ends at a space.
const WIN_PATH = /\b[A-Za-z]:(?:[\\/][^\\/:*?"<>|\r\n]*(?=[\\/]))*[\\/][^\\/:*?"<>|\s]*/g
const UNC_PATH = /\\\\[^\s\\"'<>|]+(?:\\[^\s"'<>|]*)*/g
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/**
 * The second mask, applied after the Doctor's redactor: paths, IP and MAC addresses. Folder and
 * file NAMES the page shows as program names (game.exe) are not paths and stay.
 */
export function maskExtra(text: string): string {
  return text
    .replace(CONTROL, ' ')
    .replace(UNC_PATH, '<path>')
    .replace(WIN_PATH, '<path>')
    .replace(MAC, '<mac>')
    .replace(IPV4, '<ip>')
    .replace(IPV6, '<ip>')
}

/** The full mask: the app's redactor first (user name, profile folder, PC name, e-mail, secrets), then `maskExtra`. */
export function maskCoachText(text: string, redact: (t: string) => string): string {
  // Paths first, so a folder name with a space in it is masked whole before the redactor sees its pieces.
  return maskExtra(redact(maskExtra(text))).replace(/[ \t]+/g, ' ').trim()
}

// ---- prompt -------------------------------------------------------------------------------------

export const COACH_INSTRUCTIONS_BASE = [
  'You are the coach inside Game Control Center, a Windows PC game-performance app.',
  'Explain the finding below to a person who is not an expert, in plain English.',
  'Use only the facts given. Do not invent numbers, program names, settings or causes. If the facts are not enough, say what is missing.',
  'You cannot change anything on the PC and you must not say that you did or will. You only suggest things the person can try.',
  'Never write file paths, user names or addresses.',
  'Answer in exactly this format and nothing else:',
  'EXPLANATION: two to four short sentences.',
  'TRY:',
  '1. the most useful thing to try first',
  '2. the next one',
  'Give at most four steps, most useful first.'
].join('\n')

export function coachInstructions(actions: readonly CoachActionId[]): string {
  const ids = [...new Set(actions)]
  if (ids.length === 0) return `${COACH_INSTRUCTIONS_BASE}\nDo not add any [open: ...] tag.`
  const list = ids.map((id) => `${id} = ${COACH_ACTION_LABEL[id]}`).join('; ')
  return `${COACH_INSTRUCTIONS_BASE}\nWhen a step matches one of these app pages, end that line with [open: ID]. Allowed IDs: ${list}. Use no other ID.`
}

export interface BuiltPrompt {
  system: string
  user: string
  /** What was left out to stay under the bound. */
  truncated: boolean
  /** The masked facts that went in (the evidence the answer rests on). */
  facts: string[]
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/**
 * Builds the question. `redact` is the Doctor's redactor. The subject is treated as untrusted
 * (it came from the page): everything is masked and clipped here, not by the caller.
 */
export function buildCoachPrompt(subject: CoachSubject, redact: (t: string) => string): BuiltPrompt {
  const m = (t: string, max: number): string => clip(maskCoachText(t, redact), max)
  const title = m(subject.title, MAX_TITLE_CHARS)
  const allFacts = subject.facts.slice(0, MAX_FACTS).map((f) => m(f, MAX_FACT_CHARS)).filter((f) => f !== '')
  const summary = subject.ruleBased ? m(subject.ruleBased.summary, 400) : ''
  const steps = subject.ruleBased ? subject.ruleBased.steps.slice(0, MAX_STEPS).map((s) => m(s, MAX_STEP_CHARS)).filter((s) => s !== '') : []

  const render = (facts: readonly string[], keepSteps: number): string => {
    const lines: string[] = [`Finding type: ${COACH_KIND_LABEL[subject.kind]}`, `Title: ${title}`]
    lines.push('What the app measured or found:')
    if (facts.length === 0) lines.push('- (nothing more was recorded)')
    for (const f of facts) lines.push(`- ${f}`)
    if (summary !== '') lines.push('What the app already concluded:', summary)
    if (keepSteps > 0) {
      lines.push('Steps the app already suggests:')
      for (const s of steps.slice(0, keepSteps)) lines.push(`- ${s}`)
    }
    return lines.join('\n')
  }

  let facts = allFacts
  let keep = steps.length
  let user = render(facts, keep)
  let truncated = allFacts.length < subject.facts.length || subject.facts.some((f) => f.length > MAX_FACT_CHARS)
  // Drop the app's own steps first, then facts from the end, until it fits.
  while (user.length > MAX_PROMPT_CHARS && keep > 0) {
    keep--
    truncated = true
    user = render(facts, keep)
  }
  while (user.length > MAX_PROMPT_CHARS && facts.length > 0) {
    facts = facts.slice(0, -1)
    truncated = true
    user = render(facts, keep)
  }
  if (user.length > MAX_PROMPT_CHARS) {
    user = clip(user, MAX_PROMPT_CHARS)
    truncated = true
  }
  return { system: coachInstructions(subject.actions), user, truncated, facts: [...facts] }
}

// ---- answer -------------------------------------------------------------------------------------

export class CoachAnswerError extends Error {
  override name = 'CoachAnswerError'
}

const OPEN_TAG = /\[\s*open\s*:\s*([A-Za-z-]+)\s*\]/gi

/**
 * Reads the model's text. Tolerant of a model that ignores the format: the whole text becomes the
 * explanation. An "open" tag is kept only when its id is one the finding allowed.
 */
export function parseCoachAnswer(raw: string, allowed: readonly CoachActionId[], redact: (t: string) => string, t: Translate): { explanation: string; steps: CoachStep[] } {
  const text = raw.replace(/\r\n?/g, '\n').trim()
  if (text === '') throw new CoachAnswerError(t('insights.coach.err.empty'))
  const allow = new Set<string>(allowed)
  const tryIdx = text.search(/^\s*TRY\s*:?\s*$/im)
  const head = tryIdx >= 0 ? text.slice(0, tryIdx) : text
  const tail = tryIdx >= 0 ? text.slice(tryIdx).split('\n').slice(1).join('\n') : ''
  const explanation = clip(
    maskCoachText(head.replace(/^\s*EXPLANATION\s*:\s*/i, '').replace(OPEN_TAG, ''), redact),
    MAX_ANSWER_CHARS
  )
  const steps: CoachStep[] = []
  const stepLines = tail === '' ? [] : tail.split('\n')
  for (const line of stepLines) {
    const mm = /^\s*(?:\d+[.)]|[-*•])\s+(.+)$/.exec(line)
    if (!mm || mm[1] === undefined) continue
    let action: CoachActionId | null = null
    const body = mm[1].replace(OPEN_TAG, (_all, id: string) => {
      const lower = id.toLowerCase()
      if (action === null && allow.has(lower)) action = lower as CoachActionId
      return ''
    })
    const clean = clip(maskCoachText(body, redact), MAX_STEP_CHARS)
    if (clean !== '') steps.push({ text: clean, action })
    if (steps.length >= 5) break
  }
  if (explanation === '' && steps.length === 0) throw new CoachAnswerError(t('insights.coach.err.unreadable'))

  return { explanation, steps }
}

// coach: end
