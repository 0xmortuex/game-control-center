/**
 * Entry point of the elevated helper (the app exe started with --admin-helper
 * by the scheduled task). It serves one app session, then exits:
 *  - no client within 30 s -> exit
 *  - client disconnects    -> stop the winws/PresentMon it started, exit
 */
import { runFile } from '../main/exec'
import { startHelperServer } from '../main/helper/server'
import { takeSession } from '../main/helper/session'
import { isElevatedFromWhoami, parseHelperArgs } from './args'
import { HelperHandlers } from './handlers'
import type { HelperEvent } from '../main/helper/protocol'

export async function runHelper(argv: readonly string[], exit: (code: number) => void): Promise<void> {
  const args = parseHelperArgs(argv)
  const session = takeSession(args.dataDir)
  const { stdout } = await runFile('whoami.exe', ['/groups', '/fo', 'csv', '/nh'])
  const elevated = isElevatedFromWhoami(stdout)

  let emit: (e: HelperEvent) => void = () => {
    throw new Error('helper server not ready')
  }
  const handlers = new HelperHandlers({
    zapretDir: args.zapretDir,
    winwsSha256: args.winwsSha256,
    elevated,
    emit: (e) => emit(e)
  })

  const shutdown = async (code: number): Promise<void> => {
    handlers.stopFps()
    await handlers.stopWinws()
    exit(code)
  }

  let used = false
  const server = await startHelperServer({
    pipePath: session.pipe,
    token: session.token,
    handle: (cmd) => {
      used = true
      return handlers.handle(cmd)
    },
    onClientGone: () => {
      void server.close().then(() => shutdown(0))
    }
  })
  emit = (e) => server.emit(e)

  setTimeout(() => {
    if (!used) void server.close().then(() => shutdown(0))
  }, 30_000).unref()
}
