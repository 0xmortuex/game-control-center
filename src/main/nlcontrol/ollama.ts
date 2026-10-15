/**
 * The optional sentence helper's client: the person's OWN Ollama on this PC and nothing else.
 *
 * Only a loopback address is accepted. Nothing is sent unless a model was chosen in the quick find
 * and the rules did not understand the sentence; what is sent is the masked sentence plus the names
 * of the games and start-up apps (see buildAssistPrompt). The answer is checked by parseAssistAnswer
 * against the closed list of actions; it can never carry a command or a path.
 */
// nlcontrol: begin
import type { NlAssistClient } from './service'

export const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434'
const TAGS_TIMEOUT_MS = 4000
const CHAT_TIMEOUT_MS = 45000

export function isLoopbackUrl(url: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')
}

export function createOllamaAssist(opts: { url?: string; fetchImpl?: typeof fetch } = {}): NlAssistClient {
  const base = (opts.url ?? OLLAMA_DEFAULT_URL).replace(/\/+$/, '')
  if (!isLoopbackUrl(base)) throw new Error('The sentence helper only talks to Ollama on this PC (an address like 127.0.0.1).')
  const doFetch = opts.fetchImpl ?? fetch
  async function timed(path: string, init: RequestInit, ms: number): Promise<Response> {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), ms)
    try {
      return await doFetch(`${base}${path}`, { ...init, signal: ctl.signal })
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    async models() {
      const res = await timed('/api/tags', {}, TAGS_TIMEOUT_MS)
      if (!res.ok) throw new Error(`Ollama answered with an error (${res.status}).`)
      const body = (await res.json()) as { models?: { name?: unknown }[] }
      return (body.models ?? []).map((m) => m.name).filter((n): n is string => typeof n === 'string')
    },
    async ask(model, system, user) {
      const res = await timed(
        '/api/chat',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model,
            stream: false,
            format: 'json',
            options: { temperature: 0, num_predict: 400 },
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: user }
            ]
          })
        },
        CHAT_TIMEOUT_MS
      )
      if (!res.ok) throw new Error(`Ollama refused the question (${res.status}).`)
      const body = (await res.json()) as { message?: { content?: unknown } }
      const content = body.message?.content
      if (typeof content !== 'string' || content.trim() === '') throw new Error('Ollama sent back an empty answer.')
      return content
    }
  }
}
// nlcontrol: end
