/**
 * The facts a play session records about the PC at the moment the game starts, so the "What
 * changed?" section can later compare sessions. One read per game start; no timer, no polling.
 *
 * Every reader is injected. A reader that fails is reported through `report` (never swallowed) and
 * that one field is left out: an unknown value is absent, never guessed.
 */
import type { SessionContext } from '../../shared/sessions'
import { t } from '../i18n'

export interface ContextReaders {
  /** os.release(), cheap and always available. */
  osBuild: () => string
  /** The graphics driver version the Black Box start-up read already found, or null when not known (yet). */
  gpuDriver: () => string | null
  /** Full path of the running game's program, or null when Windows does not tell. Async: one process lookup. */
  exePath: () => Promise<string | null>
  /** Size and modified time of a file. Raises when it cannot be read. */
  statFile: (path: string) => { size: number; mtimeMs: number }
  /** Name of the active power plan, or null. */
  powerPlan: () => Promise<string | null>
  /** Refresh rate of the primary display, or null. */
  refreshHz: () => number | null
}

export async function readSessionContext(r: ContextReaders, report: (message: string) => void): Promise<SessionContext> {
  const out: { -readonly [K in keyof SessionContext]: SessionContext[K] } = {}
  const guarded = async <T>(what: 'osBuild' | 'gpuDriver' | 'refreshHz' | 'powerPlan' | 'exePath' | 'file', fn: () => T | Promise<T>): Promise<T | null> => {
    try {
      return await fn()
    } catch (err) {
      report(t('sessions.ctx.problem', { what: t(`sessions.ctx.${what}`), detail: err instanceof Error ? err.message : String(err) }))
      return null
    }
  }
  const build = await guarded('osBuild', r.osBuild)
  if (build) out.osBuild = build.slice(0, 40)
  const driver = await guarded('gpuDriver', r.gpuDriver)
  if (driver) out.gpuDriver = driver.slice(0, 40)
  const hz = await guarded('refreshHz', r.refreshHz)
  if (hz !== null && Number.isInteger(hz) && hz > 0 && hz <= 1000) out.refreshHz = hz
  const plan = await guarded('powerPlan', r.powerPlan)
  if (plan) out.powerPlan = plan.slice(0, 60)
  const path = await guarded('exePath', r.exePath)
  if (path) {
    const st = await guarded('file', () => r.statFile(path))
    if (st !== null && Number.isFinite(st.mtimeMs)) {
      out.exeSize = st.size
      out.exeModified = new Date(st.mtimeMs).toISOString()
    }
  }
  return out
}

/** True when nothing at all was read (then no `context` is stored). */
export function isEmptyContext(c: SessionContext): boolean {
  return Object.keys(c).length === 0
}
