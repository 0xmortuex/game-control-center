/**
 * Entry point of the elevated helper (the app exe started with --admin-helper
 * by the scheduled task). It serves one app session, then exits:
 *  - it connects to the pipe the APP created (retrying for a few seconds);
 *  - no connection in time        -> log why, exit 1
 *  - app says bye / disconnects   -> stop the winws/PresentMon it started, exit 0
 * Everything it does is written to helper.log (never the token).
 */
import fs from 'node:fs'
import path from 'node:path'
import { HELPER_FLAG, HELPER_LOG_FILE } from '../shared/app'
import { runFile } from '../main/exec'
import { HelperLog } from '../main/helper/log'
import { takeSession } from '../main/helper/session'
import { isElevatedFromWhoami, parseHelperArgs, type HelperArgs } from './args'
import { HelperHandlers, type HandlerContext } from './handlers'
import { connectToApp } from './link'
import { realGateDeps } from './presentmon-deps'
import { preparePresentMon, shippedPresentMonPath } from '../main/overlay/presentmon-gate'
import type { HelperCommand } from '../main/helper/protocol'
// zapret: begin
import type { BypassProfile } from '../shared/schemas'
import { listProcesses } from '../main/processes/list'
import { BypassAutostart, type AutostartLaunch } from '../main/zapret/autostart'
import { readStoredProfiles } from '../main/zapret/stored-profiles'
import { randomNonce } from '../main/helper/setup'
import { parseStartBypass, runStandaloneBypass } from './standalone'
// zapret: end

/** What the helper does for commands and on exit; tests replace this. */
export interface HelperActions {
  handle(command: HelperCommand): Promise<unknown>
  stopAll(): Promise<void>
  /** Best effort at helper start: end leftover trace sessions of this app (logged). */
  sweep?(): Promise<void>
}

export interface RunHelperDeps {
  isElevated?: () => Promise<boolean>
  createActions?: (ctx: HandlerContext) => HelperActions
  /** Replaces the real PresentMon gate (tests). */
  presentMon?: HandlerContext['presentMon']
  log?: HelperLog
  connectTimeoutMs?: number
  // zapret: begin
  /** Stored bypass profiles (the logon mode and the autostart command read them from data.json). */
  loadProfiles?: (dataDir: string) => BypassProfile[]
  /** PIDs of running winws.exe processes (logon mode: do not start a second one). */
  findWinws?: () => Promise<number[]>
  /** Replaces the real logon-task registration (tests). */
  autostart?: HandlerContext['autostart']
  // zapret: end
}

async function whoamiElevated(): Promise<boolean> {
  const { stdout } = await runFile('whoami.exe', ['/groups', '/fo', 'csv', '/nh'])
  return isElevatedFromWhoami(stdout)
}

// zapret: begin
async function realFindWinws(): Promise<number[]> {
  return (await listProcesses()).filter((p) => p.name.toLowerCase() === 'winws.exe').map((p) => p.pid)
}

/** The exe (and, in development, app folder) this helper was started with: what the logon task must run too. */
export function launchFromArgv(argv: readonly string[], args: { dataDir: string; zapretDir: string; winwsSha256: string }): AutostartLaunch {
  const exePath = argv[0]
  if (!exePath || !path.isAbsolute(exePath)) throw new Error('cannot register the logon task: the helper was not started with a full exe path')
  const second = argv[1]
  const appPath = second !== undefined && second !== HELPER_FLAG && !second.startsWith('--') ? second : null
  if (appPath !== null && !path.isAbsolute(appPath)) throw new Error('cannot register the logon task: the app folder is not a full path')
  return { exePath, appPath, dataDir: args.dataDir, zapretDir: args.zapretDir, winwsSha256: args.winwsSha256 }
}

function realAutostart(argv: readonly string[], args: HelperArgs, log: HelperLog): NonNullable<HandlerContext['autostart']> {
  const make = (): BypassAutostart => {
    const { zapretDir, winwsSha256 } = args
    return new BypassAutostart({
      run: (file, a) => runFile(file, a),
      // No pin, no logon task: enable refuses; disable still works.
      launch: zapretDir !== null && winwsSha256 !== null ? launchFromArgv(argv, { dataDir: args.dataDir, zapretDir, winwsSha256 }) : null,
      profiles: () => readStoredProfiles(args.dataDir),
      tempDir: path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'Temp'),
      nonce: randomNonce,
      writeFile: (file, data) => fs.writeFileSync(file, data),
      removeFile: (file) => fs.rmSync(file, { force: true }),
      log: (line) => log.info(line)
    })
  }
  return { enable: (id) => make().enable(id), disable: () => make().disable() }
}
// zapret: end

/** The shipped PresentMon and the gate that makes a verified admin-only copy of it. */
export function realPresentMon(argv: readonly string[]): NonNullable<HandlerContext['presentMon']> {
  let sourceFile: string
  try {
    sourceFile = shippedPresentMonPath({ defaultApp: process.defaultApp === true, resourcesPath: process.resourcesPath, argv })
  } catch (err) {
    const reason = err as Error
    return { sourceFile: '', prepare: () => Promise.reject(reason) }
  }
  return { sourceFile, prepare: (note) => preparePresentMon(realGateDeps(sourceFile), note) }
}

function realActions(ctx: HandlerContext): HelperActions {
  const handlers = new HelperHandlers(ctx)
  return {
    handle: (cmd) => handlers.handle(cmd),
    sweep: async () => {
      await handlers.sweepSessions()
    },
    stopAll: async () => {
      await handlers.stopAllFps()
      await handlers.stopWinws()
    }
  }
}

export async function runHelper(argv: readonly string[], exit: (code: number) => void, deps: RunHelperDeps = {}): Promise<void> {
  const args = parseHelperArgs(argv)
  const log = deps.log ?? new HelperLog(path.join(args.dataDir, HELPER_LOG_FILE), 'helper')
  log.info(
    `helper starting: data-dir=${args.dataDir} ${args.winwsSha256 === null ? 'no winws pinned' : `zapret-dir=${args.zapretDir} winws-sha256=${args.winwsSha256.slice(0, 12)}...`} (${argv.length} arguments)`
  )
  // zapret: begin
  const startBypass = parseStartBypass(argv)
  if (startBypass !== null) {
    await runStandaloneBypass(args, startBypass, {
      log,
      exit,
      isElevated: deps.isElevated ?? whoamiElevated,
      createActions: deps.createActions ?? realActions,
      loadProfiles: deps.loadProfiles ?? readStoredProfiles,
      findWinws: deps.findWinws ?? realFindWinws
    })
    return
  }
  // zapret: end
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
      emit: (e) => emit(e),
      log: (line) => log.info(line),
      presentMon: deps.presentMon ?? realPresentMon(argv),
      // zapret: begin
      autostart: deps.autostart ?? realAutostart(argv, args, log)
      // zapret: end
    })
    // Leftover trace sessions of an earlier run are ended in the background; a failure is logged, not fatal.
    void actions.sweep?.().catch((err: unknown) => log.error(`trace session sweep failed: ${(err as Error).message}`))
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
