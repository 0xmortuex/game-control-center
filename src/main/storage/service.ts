/**
 * Storage chat service: answers questions about disk usage from the Space viewer's scan.
 *
 *  - Everything numeric comes from the StorageFacts (facts.ts) through a closed set of read-only
 *    queries (queries.ts). A model may ask for them with a strict JSON protocol and may only quote
 *    what they returned; numbers it makes up are marked (grounding.ts).
 *  - The model call goes through the coach's loopback-only Ollama client (CoachService.chat); there
 *    is no second client here.
 *  - Nothing here can delete or move anything: its actions are two kinds of button the page turns
 *    into the existing Space viewer folder and the existing Disk cleaner, which have their own
 *    confirmations. This file imports no file-system, shell or cleaner code (a test checks it).
 *  - Without a model the same questions are answered by plain rules from the same facts.
 */
import {
  MAX_ANSWER_CHARS,
  MAX_CALLS_PER_QUESTION,
  MAX_QUESTION_CHARS,
  MAX_RESULTS_TOTAL_CHARS,
  MAX_ROUNDS,
  MAX_TURNS_KEPT,
  MAX_TURN_CHARS,
  RULE_QUESTION_IDS,
  STALE_SCAN_MS,
  STORAGE_LIMIT_KEYS,
  STORAGE_TIMEOUT_TOTAL_MS,
  type BasedOn,
  type QueryCall,
  type QueryResult,
  type RuleQuestionId,
  type StorageAction,
  type StorageAnswer,
  type StorageAskResult,
  type StorageFacts,
  type StoragePreview,
  type StorageStatus
} from '../../shared/storage-chat'
import type { CleanScanResult, SpaceDrive } from '../../shared/tools'
import { buildStorageFacts, rootKeyFor, toHistoryRecord, type FactsEnv, type FactsTree } from './facts'
import { checkNumbers, collectEvidence } from './grounding'
import { StorageHistory } from './history'
import { parseModelTurn, runQuery, shownBytes, type QueryContext } from './queries'
import { fmt, t } from '../i18n'

// storagechat: begin

export class StorageChatError extends Error {
  override name = 'StorageChatError'
}

/** What the service needs from the coach: its status, its one Ollama call and its cancel. */
export interface CoachLike {
  chat(
    messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[],
    opts: { numPredict: number; numCtx?: number }
  ): Promise<{ kind: 'text'; text: string; model: string; ms: number } | { kind: 'cancelled' }>
  cancel(): boolean
}

export interface StorageChatDeps {
  historyPath: string
  /** The Space viewer's current scan tree, or null when nothing is scanned. */
  tree: () => FactsTree | null
  env: FactsEnv
  drives: () => Promise<SpaceDrive[]>
  gameFolders: () => Promise<string[]>
  /** The Disk cleaner's last scan result, or null (it is never started from here). */
  cleaner: () => CleanScanResult | null
  coach: CoachLike
  redact: (text: string) => string
  now?: () => number
  log: (line: string) => void
}

export const STORAGE_INSTRUCTIONS = [
  'You answer questions about disk usage on a Windows PC for the app Game Control Center.',
  'You cannot see the disk. You can only use the read-only queries below, and every number you write must be copied from a query result.',
  'Reply with ONLY one JSON object and no other text, in exactly one of these two shapes:',
  '{"calls":[{"tool":"categoryTotals"},{"tool":"largestFolders","path":"%USERPROFILE%\\\\AppData","n":5}]}',
  '{"answer":"two to five short plain-English sentences, numbers copied from the results"}',
  'Queries (at most four per reply, six per question):',
  '- categoryTotals: the scanned total, the drive total and free space, and the size of Windows, Program Files, the user folder, games, caches and more.',
  '- largestFolders {path, n}: the n biggest folders inside a folder.',
  '- folderSize {path}: the size and file count of one folder.',
  '- fileTypeTotals {path optional}: bytes per file type, for the whole scan or one folder.',
  '- gameSizes: the size of each game folder.',
  '- changesSince: what changed since the previous scan of the same folder or drive.',
  '- cleanerCandidates: what the Disk cleaner can clear (temporary files and caches only).',
  'A path is an absolute Windows path or starts with %USERPROFILE%, %LOCALAPPDATA%, %APPDATA%, %PROGRAMDATA% or %WINDIR%. Only folders inside the scan exist.',
  'Rules:',
  '- Run at least one query before you answer. Never write a number a result does not contain, and do not add numbers up yourself.',
  '- You cannot delete or change anything and must not say that you did. You only describe.',
  '- For "what can I delete" use cleanerCandidates and name only what it returns. Never suggest deleting game saves, Documents, Windows, Program Files or any system folder.',
  '- Sizes are file sizes, not the space Windows reserves. If the results are not enough, say what is missing.',
  '- Never write user names or addresses.'
].join('\n')

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const DELETE_INTENT = /\b(delet\w*|remov\w*|free\s*up|clean\w*|clear\w*|get\s+rid|safe\w*|wipe|erase|uninstall)\b/i
const DELETE_WORD = /\b(delete|deleting|remove|removing|erase|wipe|get rid of|clear|uninstall)\b/i
const FORBIDDEN_TARGET = /\b(save\s?games?|saves?|save\s+files?|system32|syswow64|winsxs|windows\s+folder|program\s+files|documents|pictures|my\s+documents)\b|\\windows\b/i
const NEGATED = /\b(don'?t|do not|never|not|avoid|must not|should not|shouldn'?t)\b/i
/** The refusal shown when unsafe advice was removed from a model's answer (built when used: it follows the language). */
export const deleteRefusal = (): string => t('space.deleteRefusal')

/** Removes any sentence that recommends deleting a protected thing. Returns the text and whether something was removed. */
export function stripUnsafeAdvice(text: string): { text: string; removed: boolean } {
  let removed = false
  const parts = text.split(/(?<=[.!?\n])\s+/)
  const kept = parts.filter((s) => {
    if (DELETE_WORD.test(s) && FORBIDDEN_TARGET.test(s) && !NEGATED.test(s)) {
      removed = true
      return false
    }
    return true
  })
  return { text: kept.join(' ').trim(), removed }
}

const clip = (t: string, n: number): string => (t.length <= n ? t : `${t.slice(0, n - 1)}…`)

interface Turn {
  q: string
  a: string
}

export class StorageChatService {
  private readonly history: StorageHistory
  private busy = false
  private cancelled = false
  private turns: Turn[] = []
  private seenTree: FactsTree | null = null
  private scanAt = 0
  private historyError: string | null = null

  constructor(private readonly d: StorageChatDeps) {
    this.history = new StorageHistory(d.historyPath)
    this.historyError = this.history.loadError
  }

  private now(): number {
    return (this.d.now ?? Date.now)()
  }

  // ---- facts --------------------------------------------------------------------------------------

  private mask = (text: string): string => {
    let s = text
    const home = this.d.env.userProfile
    if (home && home.length > 3) s = s.replace(new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '%USERPROFILE%')
    return this.d.redact(s).replace(CONTROL, ' ')
  }

  /** Called by the Tools service after a Space scan finished: the scan's compact totals go into the history file. */
  async onScanned(tree: FactsTree): Promise<void> {
    this.seenTree = tree
    this.scanAt = this.now()
    this.turns = [] // an earlier conversation was about an earlier scan
    try {
      const facts = await this.facts(tree)
      this.history.append(toHistoryRecord(facts))
      this.historyError = null
    } catch (err) {
      this.historyError = (err as Error).message
      this.d.log(`storage chat: the scan was not recorded (${this.historyError})`)
    }
  }

  private async facts(tree: FactsTree): Promise<StorageFacts> {
    if (tree !== this.seenTree) {
      this.seenTree = tree
      this.scanAt = this.now()
    }
    const key = rootKeyFor(tree.rootPath).key
    const root = tree.rootPath.toLowerCase()
    const drives = await this.d.drives()
    // The drive that holds the scanned folder: the longest drive path that is a prefix of it.
    const drive = drives.filter((dr) => root.startsWith(dr.path.toLowerCase())).sort((a, b) => b.path.length - a.path.length)[0] ?? null
    return buildStorageFacts({
      tree,
      env: this.d.env,
      drive,
      gameFolders: await this.d.gameFolders(),
      cleaner: this.d.cleaner(),
      scannedAt: this.scanAt,
      previous: this.history.forRoot(key).filter((r) => r.at !== this.scanAt)
    })
  }

  private ctx(facts: StorageFacts, tree: FactsTree): QueryContext {
    return { facts, tree, env: this.d.env, mask: this.mask }
  }

  async status(): Promise<StorageStatus> {
    const tree = this.d.tree()
    const last = this.history.all()[this.history.all().length - 1] ?? null
    const lastRecorded = last ? { at: last.at, rootLabel: last.rootLabel, totalBytes: last.totalBytes, driveFreeBytes: last.driveFreeBytes } : null
    const base = { lastRecorded, historyCount: this.history.all().length, historyError: this.historyError ?? this.history.loadError, questions: RULE_QUESTION_IDS.map((id) => ({ id, label: t(`space.rule.${id}`) })), busy: this.busy, limits: STORAGE_LIMIT_KEYS.map((k) => t(k)) }
    if (!tree) return { ...base, scan: { state: 'none', at: null, root: null, ageMs: null }, facts: null }
    const facts = await this.facts(tree)
    const age = Math.max(0, this.now() - this.scanAt)
    return { ...base, scan: { state: age > STALE_SCAN_MS ? 'old' : 'fresh', at: this.scanAt, root: tree.rootPath, ageMs: age }, facts }
  }

  /** Exactly what a model would be sent: the instructions, and the first query result as a sample. */
  async preview(): Promise<StoragePreview> {
    const tree = this.d.tree()
    let sample = t('space.sampleNone')
    if (tree) {
      const facts = await this.facts(tree)
      const r = runQuery({ tool: 'categoryTotals' }, this.ctx(facts, tree))
      sample = t('space.sampleReturns', { call: r.label, json: r.json })
    }
    const text = t('space.sentText')
    return { instructions: `${STORAGE_INSTRUCTIONS}\n\n${text}`, sample, chars: STORAGE_INSTRUCTIONS.length + sample.length }
  }

  // ---- state ---------------------------------------------------------------------------------------

  clear(): void {
    this.turns = []
  }

  cancel(): boolean {
    if (!this.busy) return false
    this.cancelled = true
    this.d.coach.cancel()
    return true
  }

  private requireTree(): FactsTree {
    const tree = this.d.tree()
    if (!tree) throw new StorageChatError(t('space.err.nothingScanned'))
    return tree
  }

  // ---- rule-based answers (no AI) -------------------------------------------------------------------

  async rule(id: RuleQuestionId): Promise<StorageAnswer> {
    const started = this.now()
    const tree = this.requireTree()
    const facts = await this.facts(tree)
    const ctx = this.ctx(facts, tree)
    if (!RULE_QUESTION_IDS.includes(id)) throw new StorageChatError(t('space.err.noQuestion', { id }))
    const run = (c: QueryCall): QueryResult => runQuery(c, ctx)
    const results: QueryResult[] = []
    const use = (c: QueryCall): QueryResult => {
      const r = run(c)
      results.push(r)
      return r
    }
    const lines: string[] = []
    const notes: string[] = []
    const sz = shownBytes
    const num = (n: number): string => fmt().number(n)
    const sign = (d: number): string => `${d < 0 ? '-' : '+'}${sz(Math.abs(d))}`
    const when = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')
    const cat = (cid: string): number => facts.categories.find((c) => c.id === cid)?.bytes ?? 0
    const m = this.mask

    switch (id) {
      case 'biggest': {
        use({ tool: 'categoryTotals' })
        use({ tool: 'largestFolders', path: tree.rootPath, n: 5 })
        const top = facts.topFolders.slice(0, 5)
        lines.push(t('space.r.covers', { size: sz(facts.totalBytes), files: num(facts.scannedFiles) }))
        if (top.length > 0) lines.push(t('space.r.biggestFolders', { list: top.map((x) => `${m(x.name)} (${sz(x.bytes)})`).join(', ') }))
        const tops = facts.categories.filter((c) => c.kind === 'top' && c.bytes > 0).sort((a, b) => b.bytes - a.bytes)
        if (tops.length > 0) lines.push(t('space.r.byKind', { list: tops.map((c) => `${c.label} ${sz(c.bytes)}`).join(', ') }))
        break
      }
      case 'games': {
        use({ tool: 'gameSizes' })
        const total = facts.games.reduce((s, g) => s + g.bytes, 0)
        if (facts.games.length === 0) lines.push(t('space.r.noGames'))
        else lines.push(t('space.r.games', { n: num(facts.games.length), size: sz(total) }))
        break
      }
      case 'biggest-game': {
        use({ tool: 'gameSizes' })
        const g = facts.games[0]
        const next = facts.games[1]
        if (!g) lines.push(t('space.r.noGameShort'))
        else if (next) lines.push(t('space.r.biggestGameThen', { name: m(g.name), size: sz(g.bytes), next: m(next.name), nextSize: sz(next.bytes) }))
        else lines.push(t('space.r.biggestGame', { name: m(g.name), size: sz(g.bytes) }))
        break
      }
      case 'appdata': {
        use({ tool: 'categoryTotals' })
        const part = (label: string, items: typeof facts.appData.local, bytes: number): void => {
          if (items.length === 0 && bytes === 0) return
          lines.push(items.length > 0 ? t('space.r.appdataPartMostly', { label, size: sz(bytes), list: items.slice(0, 3).map((i) => `${m(i.name)} (${sz(i.bytes)})`).join(', ') }) : t('space.r.appdataPart', { label, size: sz(bytes) }))
        }
        part('AppData\\Local', facts.appData.local, cat('appdata-local'))
        part('AppData\\Roaming', facts.appData.roaming, cat('appdata-roaming'))
        part('AppData\\LocalLow', facts.appData.localLow, cat('appdata-locallow'))
        if (lines.length === 0) lines.push(t('space.r.noAppdata'))
        const local = this.d.env.localAppData ?? (this.d.env.userProfile ? `${this.d.env.userProfile}\\AppData\\Local` : null)
        if (local) use({ tool: 'largestFolders', path: local, n: 5 })
        break
      }
      case 'why-full': {
        use({ tool: 'categoryTotals' })
        if (facts.drive) {
          const used = facts.drive.totalBytes - facts.drive.freeBytes
          const pct = facts.drive.totalBytes > 0 ? Math.round((used / facts.drive.totalBytes) * 100) : 0
          lines.push(t('space.r.driveFree', { drive: facts.drive.path, free: sz(facts.drive.freeBytes), total: sz(facts.drive.totalBytes), pct: num(pct) }))
        } else lines.push(t('space.r.noDrive'))
        const tops = facts.categories.filter((c) => c.kind === 'top' && c.bytes > 0).sort((a, b) => b.bytes - a.bytes).slice(0, 3)
        if (tops.length > 0) lines.push(t('space.r.biggestParts', { list: tops.map((c) => `${c.label} (${sz(c.bytes)})`).join(', ') }))
        if (cat('games') > 0) lines.push(t('space.r.gamesTake', { size: sz(cat('games')) }))
        if (cat('system-files') > 0) lines.push(t('space.r.sysFiles', { size: sz(cat('system-files')) }))
        if (facts.unreadableDirs > 0) lines.push(t('space.r.unreadable', { n: num(facts.unreadableDirs) }))
        break
      }
      case 'safe-delete': {
        use({ tool: 'cleanerCandidates' })
        const cands = facts.cleaner.candidates
        if (!facts.cleaner.scanned) lines.push(t('space.r.cleanerNotScanned'))
        else if (cands.length === 0) lines.push(t('space.r.cleanerNothing'))
        else {
          const user = cands.filter((c) => c.access === 'user')
          lines.push(user.length > 0 ? t('space.r.cleanerCan', { list: user.map((c) => `${c.label} (${sz(c.bytes)})`).join(', ') }) : t('space.r.cleanerNoneUser'))
        }
        lines.push(t('space.r.safeOnly'))
        break
      }
      case 'changed': {
        use({ tool: 'changesSince' })
        const c = facts.changes
        if (!c) lines.push(t('space.r.noEarlier'))
        else {
          lines.push(t('space.r.since', { when: when(c.previousAt), delta: sign(c.totalDelta) }))
          if (c.items.length > 0) lines.push(t('space.r.biggestChanges', { list: c.items.slice(0, 5).map((i) => `${i.label} ${sign(i.delta)}`).join(', ') }))
          else lines.push(t('space.r.noChange'))
          if (c.freeDelta !== null) lines.push(t('space.r.freeMoved', { delta: sign(c.freeDelta) }))
        }
        break
      }
    }
    if (facts.unreadableDirs > 0 && id !== 'why-full') notes.push(t('space.unreadableNote', { n: num(facts.unreadableDirs) }))
    return {
      kind: 'answer',
      question: t(`space.rule.${id}`),
      text: lines.join(' '),
      ai: false,
      model: null,
      label: t('space.ruleLabel'),
      basedOn: results.map((r): BasedOn => ({ call: r.label, lines: r.lines })),
      unverified: [],
      actions: this.actionsFrom(results),
      notes,
      ms: Math.max(0, this.now() - started)
    }
  }

  /** Buttons come only from query results, never from the model's words. */
  private actionsFrom(results: readonly QueryResult[]): StorageAction[] {
    const actions: StorageAction[] = []
    const seen = new Set<number>()
    for (const r of results) {
      for (const f of r.folders) {
        if (actions.length >= 3 || seen.has(f.nodeId)) continue
        seen.add(f.nodeId)
        actions.push({ kind: 'folder', label: t('space.showFolder', { name: f.name }), nodeId: f.nodeId })
      }
    }
    if (results.some((r) => r.cleaner)) actions.push({ kind: 'cleaner', label: t('space.openCleaner') })
    return actions
  }

  // ---- the AI chat ------------------------------------------------------------------------------------

  async ask(questionRaw: string): Promise<StorageAskResult> {
    const question = this.mask(questionRaw).replace(/\s+/g, ' ').trim()
    if (question.length < 2) throw new StorageChatError(t('space.err.typeFirst'))
    if (question.length > MAX_QUESTION_CHARS) throw new StorageChatError(t('space.err.tooLong', { max: MAX_QUESTION_CHARS }))
    if (this.busy) throw new StorageChatError(t('space.err.busy'))
    const tree = this.requireTree()
    this.busy = true
    this.cancelled = false
    const started = this.now()
    try {
      const facts = await this.facts(tree)
      const ctx = this.ctx(facts, tree)
      const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [{ role: 'system', content: STORAGE_INSTRUCTIONS }]
      for (const t of this.turns) {
        messages.push({ role: 'user', content: t.q }, { role: 'assistant', content: JSON.stringify({ answer: t.a }) })
      }
      messages.push({ role: 'user', content: question })

      const results: QueryResult[] = []
      let resultChars = 0
      let bad = 0
      let nudged = false
      let model = ''
      for (let round = 0; round < MAX_ROUNDS; round++) {
        if (this.cancelled) return { kind: 'cancelled' }
        if (this.now() - started > STORAGE_TIMEOUT_TOTAL_MS) throw new StorageChatError(t('space.err.timeout'))
        const r = await this.d.coach.chat(messages, { numPredict: 500 })
        if (r.kind === 'cancelled' || this.cancelled) return { kind: 'cancelled' }
        model = r.model
        const parsed = parseModelTurn(r.text)
        if (!parsed.ok) {
          if (++bad > 1) throw new StorageChatError(t('space.err.badFormat', { reason: parsed.reason }))
          messages.push({ role: 'assistant', content: clip(this.mask(r.text), 400) }, { role: 'user', content: `That reply was refused: ${parsed.reason}. Reply with ONLY one JSON object: {"calls":[...]} or {"answer":"..."}.` })
          continue
        }
        const turn = parsed.turn
        if ('calls' in turn) {
          const room = MAX_CALLS_PER_QUESTION - results.length
          if (room <= 0) {
            messages.push({ role: 'assistant', content: this.mask(JSON.stringify(turn)) }, { role: 'user', content: 'No more queries are allowed for this question. Reply now with {"answer":"..."} using the results you have.' })
            continue
          }
          const todo = turn.calls.slice(0, room)
          const blocks: string[] = []
          for (const c of todo) {
            const res = runQuery(c, ctx)
            let json = res.json
            if (resultChars + json.length > MAX_RESULTS_TOTAL_CHARS) json = JSON.stringify({ error: 'The result size limit for this question was reached; this query was not included.' })
            resultChars += json.length
            results.push(res)
            blocks.push(`${res.label} -> ${json}`)
          }
          if (turn.calls.length > todo.length) blocks.push(`(${turn.calls.length - todo.length} further queries were ignored: the limit is ${MAX_CALLS_PER_QUESTION} per question.)`)
          messages.push({ role: 'assistant', content: this.mask(JSON.stringify(turn)) }, { role: 'user', content: `QUERY RESULTS:\n${blocks.join('\n')}\nNow reply with {"answer":"..."} or ask for more queries.` })
          continue
        }
        // an answer
        if (results.length === 0 && !nudged) {
          nudged = true
          messages.push({ role: 'assistant', content: this.mask(JSON.stringify(turn)) }, { role: 'user', content: 'Run at least one query first; an answer without query results is not accepted. Reply with {"calls":[...]}.' })
          continue
        }
        const answer = this.finish(question, turn.answer, results, model, this.now() - started)
        this.turns.push({ q: clip(question, MAX_TURN_CHARS), a: clip(answer.text, MAX_TURN_CHARS) })
        while (this.turns.length > MAX_TURNS_KEPT) this.turns.shift()
        return answer
      }
      throw new StorageChatError(t('space.err.stepLimit'))
    } finally {
      this.busy = false
    }
  }

  private finish(question: string, rawAnswer: string, results: readonly QueryResult[], model: string, ms: number): StorageAnswer {
    const notes: string[] = []
    let text = clip(this.mask(rawAnswer).replace(/[ \t]+/g, ' ').trim(), MAX_ANSWER_CHARS)
    const safe = stripUnsafeAdvice(text)
    if (safe.removed) {
      text = safe.text === '' ? deleteRefusal() : safe.text
      notes.push(deleteRefusal())
    } else if (DELETE_INTENT.test(question)) {
      notes.push(t('space.deleteNote'))
    }
    const g = checkNumbers(text, collectEvidence(results.map((r) => r.json)))
    if (results.length === 0) notes.push(t('space.noBacking'))
    else if (g.unverified.length > 0) notes.push(t('space.unverifiedNote', { count: g.unverified.length }))
    return {
      kind: 'answer',
      question,
      text: g.text,
      ai: true,
      model,
      label: t('space.aiLabel'),
      basedOn: results.map((r): BasedOn => ({ call: r.label, lines: r.lines })),
      unverified: g.unverified,
      actions: this.actionsFrom(results),
      notes,
      ms: Math.max(0, ms)
    }
  }
}

// storagechat: end
