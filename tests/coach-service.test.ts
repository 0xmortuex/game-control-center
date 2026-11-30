import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CoachError, CoachService, isLoopbackUrl } from '../src/main/coach/service'
import type { CoachSubject } from '../src/shared/coach'

interface Stub {
  url: string
  chats: Array<{ model: string; stream: boolean; messages: Array<{ role: string; content: string }>; options: Record<string, number> }>
  tagsCalls: number
  models: string[]
  /** What /api/chat does: 'ok' answers, 'hang' never answers, 'huge' sends a giant body. */
  mode: 'ok' | 'hang' | 'huge'
  answer: string
  close: () => Promise<void>
}

async function startStub(): Promise<Stub> {
  const stub: Stub = { url: '', chats: [], tagsCalls: 0, models: ['llama3.2:3b', 'qwen2.5:7b'], mode: 'ok', answer: 'EXPLANATION: The helper is not running.\nTRY:\n1. Start it from Settings. [open: settings]', close: async () => undefined }
  const sockets = new Set<import('node:net').Socket>()
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/tags') {
      stub.tagsCalls++
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ models: stub.models.map((name) => ({ name })) }))
      return
    }
    if (req.method === 'POST' && req.url === '/api/chat') {
      let body = ''
      req.on('data', (c: Buffer) => (body += c.toString('utf8')))
      req.on('end', () => {
        stub.chats.push(JSON.parse(body))
        if (stub.mode === 'hang') return
        res.setHeader('Content-Type', 'application/json')
        if (stub.mode === 'huge') {
          res.end(JSON.stringify({ message: { content: 'x'.repeat(400_000) } }))
          return
        }
        res.end(JSON.stringify({ message: { role: 'assistant', content: stub.answer }, done: true }))
      })
      return
    }
    res.statusCode = 404
    res.end()
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  stub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  stub.close = () =>
    new Promise<void>((r) => {
      for (const s of sockets) s.destroy()
      server.close(() => r())
    })
  return stub
}

const redact = (t: string): string => t.replace(/FadiRaad/gi, '<user>')
const subject: CoachSubject = { kind: 'doctor-finding', title: 'Admin helper', facts: ['Result: failed', 'FadiRaad machine, router 192.168.0.1'], ruleBased: { summary: 'It is not running.', steps: ['Start it.'] }, actions: ['settings'] }

let dir: string
let stub: Stub
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-coach-test-'))
  stub = await startStub()
})
afterEach(async () => {
  await stub.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

const make = (over: Partial<ConstructorParameters<typeof CoachService>[0]> = {}): CoachService =>
  new CoachService({ filePath: path.join(dir, 'coach.json'), ollamaUrl: stub.url, redact, ...over })

describe('off by default', () => {
  it('is off, lists the models and sends nothing when no model is chosen', async () => {
    const c = make()
    const s = await c.status()
    expect(s.state).toBe('off')
    expect(s.models).toEqual(['llama3.2:3b', 'qwen2.5:7b'])
    await expect(c.explain(subject)).rejects.toThrow(/coach is off/)
    expect(stub.chats).toHaveLength(0)
    expect(fs.existsSync(path.join(dir, 'coach.json'))).toBe(false)
  })

  it('says Ollama is absent with one sentence instead of failing', async () => {
    await stub.close()
    const s = await make().status()
    expect(s.state).toBe('no-ollama')
    expect(s.message).toMatch(/^Ollama is not running on this PC/)
    stub = await startStub()
  })

  it('refuses an address that is not on this PC', () => {
    expect(isLoopbackUrl('http://127.0.0.1:11434')).toBe(true)
    expect(isLoopbackUrl('http://localhost:11434')).toBe(true)
    expect(isLoopbackUrl('http://192.168.1.5:11434')).toBe(false)
    expect(isLoopbackUrl('https://api.example.com')).toBe(false)
    expect(() => make({ ollamaUrl: 'http://example.com:11434' })).toThrow(CoachError)
  })
})

describe('choosing a model', () => {
  it('refuses a model Ollama does not list and stores only the name of a listed one', async () => {
    const c = make()
    await expect(c.setModel('gpt-4')).rejects.toThrow(/does not have a model/)
    const s = await c.setModel('llama3.2:3b')
    expect(s.state).toBe('ready')
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'coach.json'), 'utf8'))).toEqual({ version: 1, model: 'llama3.2:3b' })
    expect((await c.setModel(null)).state).toBe('off')
  })
})

describe('asking', () => {
  it('sends only the masked text, non-streaming and bounded, and returns a labelled answer with its evidence', async () => {
    const c = make()
    await c.setModel('llama3.2:3b')
    const r = await c.explain(subject)
    expect(r.kind).toBe('answer')
    if (r.kind !== 'answer') return
    expect(r.label).toMatch(/may be wrong/)
    expect(r.steps).toEqual([{ text: 'Start it from Settings.', action: 'settings' }])
    expect(r.evidence.join('\n')).toContain('<ip>')
    expect(r.evidence.join('\n')).not.toContain('FadiRaad')
    const sent = stub.chats[0]
    expect(sent?.stream).toBe(false)
    expect(sent?.options['num_predict']).toBeLessThanOrEqual(400)
    const text = JSON.stringify(sent?.messages)
    expect(text).not.toContain('FadiRaad')
    expect(text).not.toContain('192.168.0.1')
    expect(c.preview(subject).sees).toBe(sent?.messages.find((m) => m.role === 'user')?.content)
  })

  it('keeps the last answers in memory only: the same question is not asked twice', async () => {
    const c = make()
    await c.setModel('llama3.2:3b')
    await c.explain(subject)
    const again = await c.explain(subject)
    expect(again.kind === 'answer' && again.cached).toBe(true)
    expect(stub.chats).toHaveLength(1)
    expect(fs.readdirSync(dir)).toEqual(['coach.json'])
  })

  it('answers one question at a time and can be cancelled', async () => {
    const c = make()
    await c.setModel('llama3.2:3b')
    stub.mode = 'hang'
    const first = c.explain(subject)
    await new Promise((r) => setTimeout(r, 100))
    await expect(c.explain({ ...subject, title: 'Another' })).rejects.toThrow(/already answering/)
    expect(c.cancel()).toBe(true)
    expect(await first).toEqual({ kind: 'cancelled' })
    expect(c.busy).toBe(false)
    expect(c.cancel()).toBe(false)
  })

  it('gives up after the timeout with a plain sentence', async () => {
    const c = make({ timeoutMs: 150 })
    await c.setModel('llama3.2:3b')
    stub.mode = 'hang'
    await expect(c.explain(subject)).rejects.toThrow(/did not answer within/)
    expect(c.busy).toBe(false)
  })

  it('ignores an oversized reply', async () => {
    const c = make()
    await c.setModel('llama3.2:3b')
    stub.mode = 'huge'
    await expect(c.explain(subject)).rejects.toThrow(/far more than expected/)
  })

  it('drops an action the finding did not allow', async () => {
    const c = make()
    await c.setModel('llama3.2:3b')
    stub.answer = 'EXPLANATION: Disk.\nTRY:\n1. Clean up [open: tools]\n2. Fix network [open: network]'
    const r = await c.explain(subject)
    expect(r.kind === 'answer' && r.steps.map((s) => s.action)).toEqual([null, null])
  })
})

describe('it cannot apply anything', () => {
  it('imports nothing that could change the PC', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'coach', 'service.ts'), 'utf8')
    const imports = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1])
    // ../i18n is the main-process translator (texts only).
    expect(imports.sort()).toEqual(['../../shared/coach', '../i18n', '../versioned-store'].sort())
    expect(src).not.toMatch(/child_process|\bexec\b|spawn|electron|boost|quick/i)
  })
})
