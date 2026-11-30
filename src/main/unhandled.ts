/**
 * A rejected promise that nobody handled is reported (to the dashboard's "last problem" and the
 * notification centre, through the controller) instead of ending the app or disappearing.
 * `void somePromise` in the code means "deliberately not awaited"; this is the net under it.
 */
import { t } from './i18n'

interface ProcessLike {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown
}

export function describeRejection(reason: unknown): string {
  if (reason instanceof Error) return reason.message
  if (reason === undefined) return t('main.unhandled.noReason')
  if (typeof reason === 'string') return reason
  try {
    return JSON.stringify(reason) ?? String(reason)
  } catch {
    return t('main.unhandled.unshowable', { type: Object.prototype.toString.call(reason) })
  }
}

export function installUnhandledRejectionReporter(proc: ProcessLike, report: (message: string) => void, now: () => number = Date.now): void {
  let lastText = ''
  let lastAt = 0
  proc.on('unhandledRejection', (reason) => {
    const text = t('main.unhandled.message', { reason: describeRejection(reason) })
    const at = now()
    if (text === lastText && at - lastAt < 1000) return
    lastText = text
    lastAt = at
    try {
      report(text)
    } catch (err) {
      // The report itself failed (the window is gone, the app is quitting): the console is all that is left.
      console.error(`${text} (and it could not be reported: ${describeRejection(err)})`)
    }
  })
}
