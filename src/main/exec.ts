import { execFile } from 'node:child_process'

export interface ExecResult {
  stdout: string
  stderr: string
}

export class ExecError extends Error {
  override name = 'ExecError'
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stdout: string,
    readonly stderr: string
  ) {
    super(message)
  }
}

/**
 * Run an executable (never through a shell) and collect its output.
 * A non-zero exit code, a timeout or a spawn failure rejects with ExecError.
 */
export function runFile(file: string, args: readonly string[], timeoutMs = 15000): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args as string[],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === 'number' ? error.code : null
          reject(new ExecError(`${file} ${args.join(' ')} failed: ${error.message.trim()}`, code, stdout, stderr))
          return
        }
        resolve({ stdout, stderr })
      }
    )
  })
}

/** Run a PowerShell script (built only from validated values) and return stdout. */
export async function runPowerShell(script: string, timeoutMs = 20000): Promise<string> {
  const { stdout } = await runFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    timeoutMs
  )
  return stdout
}
