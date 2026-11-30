/**
 * Helper mode "start this bypass profile now" (--start-bypass=<profile id>),
 * used by the logon task. There is no app connection: the helper reads the
 * stored profile, validates its arguments against the same allow-list the
 * normal path uses, starts winws (which checks the SHA-256 pin and refuses a
 * second winws), logs everything to helper.log and stays alive as winws's
 * owner until winws exits.
 */
import path from 'node:path'
import { START_BYPASS_FLAG } from '../shared/zapret'
import { idSchema, type BypassProfile } from '../shared/schemas'
import { validateWinwsArgs } from '../main/bypass/winws-args'
import type { HelperLog } from '../main/helper/log'
import type { HelperEvent } from '../main/helper/protocol'
import type { HandlerContext } from './handlers'
import type { HelperArgs } from './args'

/** What the standalone mode needs from the helper's real actions. */
export interface StandaloneActions {
  handle(command: { type: 'winws.start'; args: string[] }): Promise<unknown>
  stopAll(): Promise<void>
}

export interface StandaloneDeps {
  log: HelperLog
  exit: (code: number) => void
  isElevated: () => Promise<boolean>
  createActions: (ctx: HandlerContext) => StandaloneActions
  loadProfiles: (dataDir: string) => BypassProfile[]
  /** PIDs of winws.exe processes running right now (not started by this helper). */
  findWinws: () => Promise<number[]>
}

/** The profile id after --start-bypass=, null when the flag is absent. A repeated or malformed flag throws. */
export function parseStartBypass(argv: readonly string[]): string | null {
  const prefix = `${START_BYPASS_FLAG}=`
  const hits = argv.filter((a) => a.startsWith(prefix) || a === START_BYPASS_FLAG)
  if (hits.length === 0) return null
  if (hits.length !== 1) throw new Error(`helper needs exactly one ${prefix}<profile id> argument`)
  const value = (hits[0] as string).slice(prefix.length)
  const id = idSchema.safeParse(value)
  if (!hits[0]?.startsWith(prefix) || !id.success) throw new Error(`${prefix}<profile id> needs a valid profile id (lowercase letters, digits, dashes)`)
  return id.data
}

const MAX_LOGGED_WINWS_LINES = 500

export async function runStandaloneBypass(args: HelperArgs, profileId: string, deps: StandaloneDeps): Promise<void> {
  const { log } = deps
  let actions: StandaloneActions | null = null
  const finish = async (code: number, reason: string): Promise<void> => {
    let exitCode = code
    try {
      await actions?.stopAll()
    } catch (err) {
      log.error(`stopping winws failed: ${(err as Error).message}`)
      if (exitCode === 0) exitCode = 1
    }
    log.info(`helper exiting with code ${exitCode}: ${reason}`)
    deps.exit(exitCode)
  }

  log.info(`starting the bypass at sign-in: profile "${profileId}", zapret-dir=${args.zapretDir ?? 'none pinned'} (data-dir ${path.basename(args.dataDir)})`)
  try {
    const elevated = await deps.isElevated()
    log.info(`elevated: ${elevated}`)
    if (!elevated) {
      log.error('the helper is not elevated; winws needs admin rights for its network driver')
      await finish(1, 'not elevated')
      return
    }
    const profile = deps.loadProfiles(args.dataDir).find((p) => p.id === profileId)
    if (!profile) {
      log.error(`there is no stored bypass profile "${profileId}"`)
      await finish(1, 'unknown profile')
      return
    }
    if (args.zapretDir === null || args.winwsSha256 === null) {
      log.error('no winws.exe is pinned in this task; import Zapret in the app, then turn autostart off and on again')
      await finish(1, 'no winws pinned')
      return
    }
    validateWinwsArgs(profile.args, args.zapretDir) // same allow-list as the normal path
    const running = await deps.findWinws()
    if (running.length > 0) {
      log.info(`winws.exe is already running (PID ${running.join(', ')}); not starting a second one`)
      await finish(0, 'winws already running')
      return
    }

    let lines = 0
    let resolveExit: (code: number | null) => void = () => undefined
    const exited = new Promise<number | null>((resolve) => {
      resolveExit = resolve
    })
    const emit = (e: HelperEvent): void => {
      if (e.type === 'winws.output') {
        lines++
        if (lines <= MAX_LOGGED_WINWS_LINES) log.info(`winws ${e.stream}: ${e.line}`)
        else if (lines === MAX_LOGGED_WINWS_LINES + 1) log.info('winws output continues; further lines are not logged')
      } else if (e.type === 'winws.exit') resolveExit(e.code)
    }
    actions = deps.createActions({ zapretDir: args.zapretDir, winwsSha256: args.winwsSha256, elevated, emit })
    const started = await actions.handle({ type: 'winws.start', args: profile.args })
    const pid = (started as { pid?: number }).pid
    log.info(`winws started with profile "${profile.name}"${pid ? ` (PID ${pid})` : ''}; staying alive as its owner`)
    const code = await exited
    log.info(`winws exited${code !== null ? ` with code ${code}` : ''}`)
    await finish(code === 0 ? 0 : 1, 'winws exited')
  } catch (err) {
    log.error(`bypass start failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
    await finish(1, 'start failed')
  }
}
