/**
 * Entry point of the elevated helper (the app exe started with --admin-helper
 * by the scheduled task). It serves one app session, then exits:
 *  - it connects to the pipe the APP created (retrying for a few seconds);
 *  - no connection in time        -> log why, exit 1
 *  - app says bye / disconnects   -> stop the winws/PresentMon it started, exit 0
 * Everything it does is written to helper.log (never the token).
 */
import path from 'node:path'
import { HELPER_LOG_FILE } from '../shared/app'
import { runFile } from '../main/exec'
import { HelperLog } from '../main/helper/log'
import { takeSession } from '../main/helper/session'
import { isElevatedFromWhoami, parseHelperArgs } from './args'
import { HelperHandlers, type HandlerContext } from './handlers'
import { connectToApp } from './link'
import type { HelperCommand } from '../main/helper/protocol'

/** What the helper does for commands and on exit; tests replace this. */
export interface HelperActions {
  handle(command: HelperCommand): Promise<unknown>
  stopAll(): Promise<void>
}

export interface RunHelperDeps {
  isElevated?: () => Promise<boolean>
  createActions?: (ctx: HandlerContext) => HelperActions
  log?: HelperLog
  connectTimeoutMs?: number
}

async function whoamiElevated(): Promise<boolean> {
  const { stdout } = await runFile('whoami.exe', ['/groups', '/fo', 'csv', '/nh'])
  return isElevatedFromWhoami(stdout)
}

function realActions(ctx: HandlerContext): HelperActions {
  const handlers = new HelperHandlers(ctx)
  return {
    handle: (cmd) => handlers.handle(cmd),
    stopAll: async () => {
      handlers.stopFps()
      await handlers.stopWinws()
    }
  }
}

export async function runHelper(argv: readonly string[], exit: (code: number) => void, deps: RunHelperDeps = {}): Promise<void> {
  const args = parseHelperArgs(argv)
  const log = deps.log ?? new HelperLog(path.join(args.dataDir, HELPER_LOG_FILE), 'helper')
  log.info(`helper starting: data-dir=${args.dataDir} zapret-dir=${args.zapretDir} winws-sha256=${args.winwsSha256.slice(0, 12)}... (${argv.length} arguments)`)
  let actions: HelperActions | null = null
  const stopAndExit = async (code: number, reason: string): Promise<void> => {
    let exitCode = code
    try {
      await actions?.stopAll()
    } catch (err) {
      log.error(`stopping what the helper started failed: ${(err as Error).message}`)
      if (exitCode === 0) exitCode = 1
    }
    log.info(`helper exiting with code ${exitCode}: ${reason}`)
    exit(exitCode)
  }

  try {
    const session = takeSession(args.dataDir)
    log.info(`session file read and deleted; pipe ${session.pipe}`)
    const elevated = await (deps.isElevated ?? whoamiElevated)()
    log.info(`elevated: ${elevated}`)

    let emit: (e: Parameters<HandlerContext['emit']>[0]) => void = () => undefined
    actions = (deps.createActions ?? realActions)({
      zapretDir: args.zapretDir,
      winwsSha256: args.winwsSha256,
      elevated,
      emit: (e) => emit(e)
    })
    const link = await connectToApp({
      pipePath: session.pipe,
      token: session.token,
      handle: (cmd) => (actions as HelperActions).handle(cmd),
      log: (line) => log.info(line),
      connectTimeoutMs: deps.connectTimeoutMs
    })
    emit = (e) => link.emit(e)
    const reason = await link.closed
    await stopAndExit(0, reason)
  } catch (err) {
    log.error(`helper failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
    await stopAndExit(1, 'startup or connection failed')
  }
}
