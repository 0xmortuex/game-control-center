/**
 * A rejected promise that nobody handled is reported (to the dashboard's "last problem" and the
 * notification centre, through the controller) instead of ending the app or disappearing.
 * `void somePromise` in the code means "deliberately not awaited"; this is the net under it.
 */
interface ProcessLike {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown
}

export function describeRejection(reason: unknown): string {
  if (reason instanceof Error) return reason.message
  if (reason === undefined) return 'no reason was given'
  if (typeof reason === 'string') return reason
  try {
    return JSON.stringify(reason) ?? String(reason)
  } catch {
    return `an object that cannot be shown (${Object.prototype.toString.call(reason)})`
  }
}

export function installUnhandledRejectionReporter(proc: ProcessLike, report: (message: string) => void, now: () => number = Date.now): void {
  let lastText = ''
  let lastAt = 0
  proc.on('unhandledRejection', (reason) => {
    const text = `A background task failed and nobody was waiting for it: ${describeRejection(reason)}`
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
