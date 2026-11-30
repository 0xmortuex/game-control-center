/**
 * The one small adapter between the app's existing hooks and the Black Box. Every function here only
 * TRANSLATES something the owner feature already reported into an event line:
 *
 *  - sessions.json owns game start/stop: the line carries the session id in `ref` plus the duration,
 *    end reason and restore state. The frame summary and the bottleneck verdict are NOT copied.
 *  - journal.json owns every change the app made: the line carries the entry id in `ref` plus the
 *    source and a one-line label. Before/after values are NOT copied.
 *  - notifications.json owns notices: the line carries the notice id in `ref` plus the title.
 *  - netq.json keeps settings only, so a network verdict has no other home: the line IS the record.
 *
 * The sink never throws (the writer guarantees it), and every translation is guarded here as well:
 * a bug in this file must not take a game start or a restore down with it.
 */
import type { NoticeKind } from '../../shared/extras'
import { t } from '../i18n'
import type { DnsBenchResult, NetDoctorReport } from '../../shared/netq'
import type { JournalEntry } from '../../shared/restore'
import type { Applied, SessionRecord } from '../../shared/sessions'
import type { PcbbEventInput } from '../../shared/pcbb'
import type { GameProfile } from '../../shared/schemas'
import type { SessionHooks } from '../controller'
import type { EventSink } from './service'

/** What a session service has to offer the adapter (the real SessionsService does). */
export interface SessionsLike {
  gameStarted(game: GameProfile, applied: Applied): void
  gameApplied(game: GameProfile, applied: Applied): void
  gameExited(game: GameProfile, applied: Applied, problems: readonly string[], summary?: Parameters<SessionHooks['gameExited']>[3]): void
  shutdown(problems: readonly string[], summaryFor?: Parameters<SessionHooks['shutdown']>[1]): void
  recoverOnStartup(notes: readonly string[], problems: readonly string[]): SessionRecord[]
  /** Sessions running now. */
  activeSessions(): { id: string; gameId: string; gameName: string; exe: string }[]
  /** A finished session by id. */
  finished(id: string): SessionRecord | undefined
}

export const SESSIONS_FILE_NAME = 'sessions.json'
export const JOURNAL_FILE_NAME = 'journal.json'
export const NOTIFICATIONS_FILE_NAME = 'notifications.json'

function appliedNames(a: Applied): string[] {
  const out: string[] = []
  if (a.bypass) out.push('bypass')
  if (a.boost) out.push('boost')
  if (a.gamma) out.push('gamma')
  if (a.crosshair) out.push('crosshair')
  if (a.overlay) out.push('overlay')
  return out
}

/** Never let a translation bug reach the caller. */
function safely(report: (m: string) => void, what: string, fn: () => void): void {
  try {
    fn()
  } catch (err) {
    report(t('blackbox.main.adapterProblem', { what, detail: err instanceof Error ? err.message : String(err) }))
  }
}

function stopEvent(rec: SessionRecord): PcbbEventInput {
  return {
    kind: 'game.stop',
    t: rec.endedAt,
    game: rec.gameName,
    sessionId: rec.id,
    ref: { file: SESSIONS_FILE_NAME, id: rec.id },
    data: { durationMs: rec.durationMs, endReason: rec.endReason, restore: rec.restore }
  }
}

// flight: begin (one perf.hitch per lag incident: a compact line with a ref, never a copy of the incident)
/**
 * The lag detective's incidents of a finished session as Black Box events. The line holds the kind,
 * the length, the verdict and the top three causes with their confidence; the readings, evidence and
 * timeline stay in sessions.json, reached through `ref` ({sessions.json, incident id}).
 */
export function hitchEvents(rec: SessionRecord): PcbbEventInput[] {
  const out: PcbbEventInput[] = []
  for (const inc of rec.incidents ?? []) {
    const causes = inc.causes.slice(0, 3).map((c) => ({
      kind: c.kind,
      ...(c.confidence !== undefined ? { confidence: c.confidence } : {}),
      text: c.text
    }))
    const top = inc.causes[0]
    out.push({
      kind: 'perf.hitch',
      t: inc.at,
      game: rec.gameName,
      sessionId: rec.id,
      ref: { file: SESSIONS_FILE_NAME, id: inc.id },
      data: {
        ms: inc.kind === 'fps-drop' ? inc.seconds * 1000 : inc.value,
        what: inc.kind,
        seconds: inc.seconds,
        verdict: inc.verdict,
        ...(top ? { cause: `${top.kind}${top.confidence !== undefined ? ` ${Math.round(top.confidence * 100)}%` : ''}` } : {}),
        ...(causes.length > 0 ? { causes } : {})
      }
    })
  }
  return out
}

function emitStop(sink: EventSink, rec: SessionRecord): void {
  sink.emit(stopEvent(rec))
  for (const e of hitchEvents(rec)) sink.emit(e)
}
// flight: end

/**
 * The session hooks the controller already calls, with the Black Box listening. The inner service
 * is called FIRST and its errors propagate exactly as before; the event is written afterwards.
 */
export function sessionHooksWithBlackBox(inner: SessionsLike, sink: EventSink, report: (m: string) => void): SessionHooks {
  return {
    recoverOnStartup(notes, problems) {
      const closed = inner.recoverOnStartup(notes, problems)
      safely(report, 'recovered sessions', () => {
        for (const rec of closed) emitStop(sink, rec) // flight: was sink.emit(stopEvent(rec))
      })
    },
    gameStarted(game, applied) {
      let already = false
      safely(report, 'game start', () => {
        already = inner.activeSessions().some((a) => a.gameId === game.id)
      })
      inner.gameStarted(game, applied)
      safely(report, 'game start', () => {
        const s = inner.activeSessions().find((a) => a.gameId === game.id)
        if (!s || already) return // the session was already running: nothing started
        sink.emit({
          kind: 'game.start',
          game: game.name,
          sessionId: s.id,
          ref: { file: SESSIONS_FILE_NAME, id: s.id },
          data: { exe: game.exe, applied: appliedNames(applied) }
        })
      })
    },
    gameApplied(game, applied) {
      inner.gameApplied(game, applied) // what is on is already in the journal events
    },
    gameExited(game, applied, problems, summary) {
      let id: string | undefined
      safely(report, 'game exit', () => {
        id = inner.activeSessions().find((a) => a.gameId === game.id)?.id
      })
      inner.gameExited(game, applied, problems, summary)
      safely(report, 'game exit', () => {
        const rec = id === undefined ? undefined : inner.finished(id)
        if (rec) emitStop(sink, rec) // flight
      })
    },
    shutdown(problems, summaryFor) {
      let ids: string[] = []
      safely(report, 'quit', () => {
        ids = inner.activeSessions().map((a) => a.id)
      })
      inner.shutdown(problems, summaryFor)
      safely(report, 'quit', () => {
        for (const id of ids) {
          const rec = inner.finished(id)
          if (rec) emitStop(sink, rec) // flight
        }
      })
    }
  }
}

export type JournalObservation =
  | { type: 'applied'; entry: JournalEntry }
  | { type: 'restored'; entry: JournalEntry }
  | { type: 'restore-failed'; entry: JournalEntry }

/** A journal entry reaching "on" or "put back" becomes a boost.apply / boost.restore line. */
export function journalObserver(sink: EventSink, activeSessionIdFor: (gameName: string) => string | null, report: (m: string) => void): (o: JournalObservation) => void {
  // The same outcome can be reported twice (a feature's own restore, then the History tab's settle).
  const seen = new Set<string>()
  return (o) =>
    safely(report, 'change journal', () => {
      const e = o.entry
      const key = `${e.id}|${o.type}`
      if (seen.has(key)) return
      if (seen.size > 5000) seen.clear()
      seen.add(key)
      const sessionId = e.gameName ? activeSessionIdFor(e.gameName) : null
      const common = {
        ...(e.gameName ? { game: e.gameName } : {}),
        ...(sessionId ? { sessionId } : {}),
        ref: { file: JOURNAL_FILE_NAME, id: e.id }
      }
      if (o.type === 'applied') sink.emit({ kind: 'boost.apply', ...common, data: { source: e.source, label: e.what } })
      else sink.emit({ kind: 'boost.restore', ...common, data: { source: e.source, ok: o.type === 'restored' } })
    })
}

/** Network doctor: the worst suggestion decides the verdict. */
export function doctorVerdictEvent(r: NetDoctorReport): PcbbEventInput {
  const worst = r.suggestions.find((s) => s.severity === 'problem') ?? r.suggestions.find((s) => s.severity === 'warning')
  const failed = r.checks.some((c) => c.status === 'fail')
  const warned = r.checks.some((c) => c.status === 'warn')
  const verdict = worst?.severity === 'problem' || failed ? 'problem' : worst?.severity === 'warning' || warned ? 'warn' : 'ok'
  const headline = worst?.title ?? r.suggestions[0]?.title ?? (verdict === 'ok' ? t('blackbox.main.noNetProblems') : t('blackbox.ev.netDone'))
  return { kind: 'net.verdict', t: new Date(r.at), data: { check: 'doctor', verdict, headline } }
}

/** DNS benchmark: the best-ranked row is the one the owner would be told to use. */
export function benchVerdictEvent(r: DnsBenchResult): PcbbEventInput {
  const ranked = r.rows.filter((x) => x.rank !== null).sort((a, b) => (a.rank as number) - (b.rank as number))
  const best = ranked[0]
  const current = r.rows.find((x) => /in use now|current/i.test(x.label))
  const slower = best && current && best.id !== current.id && best.median !== null && current.median !== null && current.median > best.median * 1.25
  return {
    kind: 'net.verdict',
    t: new Date(r.at),
    data: {
      check: 'dns-bench',
      verdict: best ? (slower ? 'warn' : 'ok') : 'problem',
      headline: best ? (best.median !== null ? t('blackbox.main.dnsFastestMs', { label: best.label, ms: Math.round(best.median) }) : t('blackbox.main.dnsFastest', { label: best.label })) : t('blackbox.main.noDns'),
      ...(best ? { best: best.id } : {})
    }
  }
}

/** A notification-centre notice: the title only; the text stays in notifications.json. */
export function noticeEvent(id: string | null, kind: NoticeKind, title: string): PcbbEventInput {
  return {
    kind: 'note',
    ...(id ? { ref: { file: NOTIFICATIONS_FILE_NAME, id } } : {}),
    data: { text: title, level: kind === 'restore' || kind === 'problem' ? 'problem' : 'info' }
  }
}
