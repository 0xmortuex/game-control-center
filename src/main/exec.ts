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
    readonly stderr: string,
    /** The signal that ended the program (SIGTERM after a timeout), null when it ended by itself. */
    readonly signal: string | null = null,
    /** True when it was stopped because it ran past the time limit. */
    readonly timedOut: boolean = false
  ) {
    super(message)
  }
}

/**
 * A Windows error code in words, for the codes whose text was read from Windows itself on a PC
 * (FormatMessage via .NET's Win32Exception): 2, 5 and 4200. An HRESULT of the form 0x8007xxxx is
 * the Win32 error xxxx. Null for any other code: nothing is guessed.
 */
export function explainWindowsCode(code: number): string | null {
  const win32 = code > 0xffff && Math.floor(code / 0x10000) === 0x8007 ? code % 0x10000 : code
  const text = WINDOWS_CODE_TEXT[win32]
  if (text === undefined) return null
  const hex = code > 0xffff ? ` = 0x${code.toString(16).toUpperCase()}` : ''
  return `${code}${hex} is Windows error ${win32}: "${text}"`
}

const WINDOWS_CODE_TEXT: Record<number, string> = {
  2: 'The system cannot find the file specified.',
  5: 'Access is denied.',
  4200: 'The GUID passed was not recognized as valid by a WMI data provider.'
}

/** One line saying how a program failed: exit code, timeout or signal, and what it wrote to stderr. */
export function describeExecFailure(err: ExecError): string {
  const parts: string[] = []
  if (err.timedOut) parts.push('it did not finish in time and was stopped')
  else if (err.signal !== null) parts.push(`it was ended by ${err.signal}`)
  parts.push(err.exitCode === null ? 'no exit code' : `exit code ${err.exitCode}`)
  const stderr = err.stderr.trim().replace(/\s+/g, ' ').slice(0, 400)
  parts.push(stderr === '' ? 'nothing on stderr' : `stderr: ${stderr}`)
  return parts.join(', ')
}

/**
 * Run an executable (never through a shell) and collect its output.
 * A non-zero exit code, a timeout or a spawn failure rejects with ExecError. The message ends
 * with the exit code and what the program wrote to stderr, so a log line never hides the cause.
 */
export function runFile(file: string, args: readonly string[], timeoutMs = 15000, signal?: AbortSignal): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args as string[],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', ...(signal ? { signal } : {}) }, // isp: cancel
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === 'number' ? error.code : null
          const signal = typeof error.signal === 'string' ? error.signal : null
          const timedOut = (error as { killed?: boolean }).killed === true && signal !== null
          const plain = new ExecError('', code, stdout, stderr, signal, timedOut)
          reject(
            new ExecError(`${file} ${args.join(' ')} failed: ${error.message.trim()} [${describeExecFailure(plain)}]`, code, stdout, stderr, signal, timedOut)
          )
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
