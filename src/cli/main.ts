// Entry point of the rescue CLI (bundled to out/cli/drivekit-cli.js and run by plain node.exe on WinPE).
// The logic lives in run.ts so tests can import it without starting the program.

import { runCli } from './run'

const ctrl = new AbortController()
// First Ctrl+C stops the scan and keeps the results found so far; a second one exits at once.
process.on('SIGINT', () => {
  if (ctrl.signal.aborted) process.exit(130)
  process.stderr.write('Stopping... (press Ctrl+C again to quit immediately)\n')
  ctrl.abort()
})

runCli(process.argv.slice(2), {
  stdout: (t) => void process.stdout.write(t),
  stderr: (t) => void process.stderr.write(t),
  signal: ctrl.signal
}).then(
  (code) => (process.exitCode = code),
  (e: unknown) => {
    process.stderr.write(`Error: ${(e as Error).stack ?? String(e)}\n`)
    process.exitCode = 1
  }
)
