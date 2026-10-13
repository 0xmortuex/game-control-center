/** Electron wraps errors as "Error invoking remote method 'x': Error: message"; keep the message. */
export function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const msg = raw.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '')
  // The main process names the channel and the argument path ("invalid arguments for games:save: 0.name Too big: ...").
  // The person did not choose a channel; say which field and what is wrong with it.
  const bad = /^invalid arguments for [\w:.-]+: (?:\d+(?:\.|(?=\s|$)))?(\S*) ?(.*)$/s.exec(msg)
  if (bad) return `That value was not accepted${bad[1] ? ` (${bad[1]}: ${bad[2]})` : bad[2] ? ` (${bad[2]})` : ''}.`
  return msg
}
