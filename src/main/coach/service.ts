/**
 * Local AI coach service: talks to the person's own Ollama on this PC and to nothing else.
 *
 * - Off until a model is chosen (coach.json holds only the chosen model's name).
 * - The address is Ollama's default on this PC; only a loopback address is accepted, even when a
 *   probe overrides it. A cloud address raises.
 * - One question at a time, a timeout, a cancel, a bounded answer, no streaming to disk. The only
 *   thing kept is the last few answers, in memory, until the app closes.
 * - It never calls any apply path: it has no dependency that could change anything.
 *
 * The call shape (POST /api/chat with stream:false, GET /api/tags) is the one Ollama documents; it is
 * written here on its own and shares no code with any other app.
 */
import {
  buildCoachPrompt,
  COACH_AI_LABEL,
  COACH_FILE,
  COACH_FILE_VERSION,
  COACH_TIMEOUT_MS,
  coachFileSchema,
  createDefaultCoachFile,
  MAX_ANSWER_TOKENS,
  maskCoachText,
  parseCoachAnswer,
  type CoachFile,
  type CoachPreview,
  type CoachResult,
  type CoachStatus,
  type CoachSubject
} from '../../shared/coach'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'

// coach: begin

export const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434'
const MAX_RESPONSE_BYTES = 256 * 1024
const MAX_CACHED = 5
const TAGS_TIMEOUT_MS = 2500

export class CoachError extends Error {
  override name = 'CoachError'
}

export const COACH_SPEC: VersionedFileSpec<CoachFile> = {
  label: COACH_FILE,
  version: COACH_FILE_VERSION,
  schema: coachFileSchema,
  migrations: {},
  createDefault: createDefaultCoachFile
}

export interface CoachDeps {
  filePath: string
  /** Ollama's address; must be loopback. */
  ollamaUrl?: string
  redact: (text: string) => string
  now?: () => number
  /** Replaceable for tests; the real `fetch` otherwise. */
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/** True for 127.x.x.x, localhost and ::1 only. */
export function isLoopbackUrl(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.protocol !== 'http:') return false
  const h = u.hostname.toLowerCase()
  return h === 'localhost' || h === '[::1]' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
}

export class CoachService {
  private readonly store: VersionedStore<CoachFile>
  private readonly base: string
  private readonly doFetch: typeof fetch
  private readonly timeoutMs: number
  private current: AbortController | null = null
  private cancelled = false
  private readonly cache = new Map<string, Extract<CoachResult, { kind: 'answer' }>>()

  constructor(private readonly d: CoachDeps) {
    const url = d.ollamaUrl ?? OLLAMA_DEFAULT_URL
    if (!isLoopbackUrl(url)) throw new CoachError('The coach only talks to Ollama on this PC (an address like 127.0.0.1). It will not use any other address.')
    this.base = url.replace(/\/+$/, '')
    this.doFetch = d.fetchImpl ?? fetch
    this.timeoutMs = d.timeoutMs ?? COACH_TIMEOUT_MS
    this.store = VersionedStore.open(d.filePath, COACH_SPEC)
  }

  get loadError(): string | null {
    return this.store.loadError
  }

  private get model(): string | null {
    return this.store.get().model
  }

  // ---- Ollama -----------------------------------------------------------------------------------

  private async listModels(): Promise<string[]> {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), TAGS_TIMEOUT_MS)
    try {
      const res = await this.doFetch(`${this.base}/api/tags`, { signal: ctl.signal })
      if (!res.ok) throw new CoachError(`Ollama answered with an error (${res.status}).`)
      const body = (await res.json()) as { models?: Array<{ name?: unknown }> }
      const names = (body.models ?? []).map((m) => (typeof m.name === 'string' ? m.name : '')).filter((n) => n !== '')
      return [...new Set(names)].sort()
    } finally {
      clearTimeout(timer)
    }
  }

  /** What the coach can do right now. Never raises: an absent Ollama is a state. */
  async status(): Promise<CoachStatus> {
    const model = this.model
    let models: string[]
    try {
      models = await this.listModels()
    } catch {
      return {
        state: 'no-ollama',
        model,
        models: [],
        message: 'Ollama is not running on this PC, so there is no AI explanation; the plain explanation from the app is shown instead.'
      }
    }
    if (model === null) {
      return {
        state: 'off',
        model: null,
        models,
        message: models.length === 0 ? 'Ollama is running but has no models yet. Pull one in Ollama, then choose it here.' : 'The coach is off. Choose one of your local models to turn it on.'
      }
    }
    if (!models.includes(model)) {
      return { state: 'model-missing', model, models, message: `Ollama does not have the model "${model}" any more. Choose another or turn the coach off.` }
    }
    return { state: 'ready', model, models, message: `The coach will ask ${model}, running on this PC.` }
  }

  /** Choose the model (or null to turn the coach off). A model Ollama does not list is refused. */
  async setModel(model: string | null): Promise<CoachStatus> {
    if (model !== null) {
      let models: string[]
      try {
        models = await this.listModels()
      } catch {
        throw new CoachError('Ollama is not running on this PC, so a model cannot be chosen yet.')
      }
      if (!models.includes(model)) throw new CoachError(`Ollama does not have a model called "${model}".`)
    }
    this.store.update((f) => ({ ...f, model }))
    this.cache.clear()
    return this.status()
  }

  // ---- questions --------------------------------------------------------------------------------

  /** Exactly what a question would send. Nothing is sent. */
  preview(subject: CoachSubject): CoachPreview {
    const p = buildCoachPrompt(subject, this.d.redact)
    return { sees: p.user, instructions: p.system, chars: p.user.length + p.system.length, truncated: p.truncated }
  }

  get busy(): boolean {
    return this.current !== null
  }

  /** Stops the question in progress. True when there was one. */
  cancel(): boolean {
    if (!this.current) return false
    this.cancelled = true
    this.current.abort()
    return true
  }

  async explain(subject: CoachSubject): Promise<CoachResult> {
    const model = this.model
    if (model === null) throw new CoachError('The coach is off. Choose a local model first; nothing was sent.')
    if (this.current) throw new CoachError('The coach is already answering another question. Wait for it or cancel it.')
    const prompt = buildCoachPrompt(subject, this.d.redact)
    const key = `${model}\n${prompt.system}\n${prompt.user}`
    const hit = this.cache.get(key)
    if (hit) return { ...hit, cached: true }

    const r = await this.chat(
      [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user }
      ],
      { numPredict: MAX_ANSWER_TOKENS }
    )
    if (r.kind === 'cancelled') return { kind: 'cancelled' }
    const parsed = parseCoachAnswer(r.text, subject.actions, this.d.redact)
    const out: Extract<CoachResult, { kind: 'answer' }> = {
      kind: 'answer',
      explanation: parsed.explanation,
      steps: parsed.steps,
      evidence: prompt.facts,
      model,
      label: COACH_AI_LABEL,
      cached: false,
      ms: r.ms
    }
    this.cache.set(key, out)
    while (this.cache.size > MAX_CACHED) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
    return out
  }

  // storagechat: begin (the one loopback-only Ollama call, shared with the storage chat; no second client)
  /**
   * One non-streaming chat request to the chosen local model: loopback only, one at a time, a
   * timeout, a cancel, a bounded reply. Returns the reply text; the caller parses it.
   */
  async chat(
    messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[],
    opts: { numPredict: number; numCtx?: number }
  ): Promise<{ kind: 'text'; text: string; model: string; ms: number } | { kind: 'cancelled' }> {
    const model = this.model
    if (model === null) throw new CoachError('The coach is off. Choose a local model first; nothing was sent.')
    if (this.current) throw new CoachError('The coach is already answering another question. Wait for it or cancel it.')
    const ctl = new AbortController()
    this.current = ctl
    this.cancelled = false
    const started = (this.d.now ?? Date.now)()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      ctl.abort()
    }, this.timeoutMs)
    try {
      let res: Response
      try {
        res = await this.doFetch(`${this.base}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ctl.signal,
          body: JSON.stringify({
            model,
            stream: false,
            messages,
            options: { temperature: 0.2, num_predict: opts.numPredict, num_ctx: opts.numCtx ?? 4096 }
          })
        })
      } catch (e) {
        if (this.cancelled) return { kind: 'cancelled' }
        if (timedOut) throw new CoachError(`The model did not answer within ${Math.round(this.timeoutMs / 1000)} seconds. Nothing was changed. A smaller model may be faster.`)
        throw new CoachError(`Ollama is not reachable on this PC (${e instanceof Error ? e.message : String(e)}).`)
      }
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).slice(0, 300)
        throw new CoachError(`Ollama refused the question (${res.status}). ${maskCoachText(text, this.d.redact)}`.trim())
      }
      const raw = await res.text()
      if (raw.length > MAX_RESPONSE_BYTES) throw new CoachError('The model sent back far more than expected, so it was ignored.')
      let content: unknown
      try {
        content = (JSON.parse(raw) as { message?: { content?: unknown } }).message?.content
      } catch {
        throw new CoachError('Ollama sent back something that is not an answer.')
      }
      if (typeof content !== 'string') throw new CoachError('Ollama sent back something that is not an answer.')
      return { kind: 'text', text: content, model, ms: Math.max(0, (this.d.now ?? Date.now)() - started) }
    } finally {
      clearTimeout(timer)
      this.current = null
    }
  }
  // storagechat: end
}

// coach: end
