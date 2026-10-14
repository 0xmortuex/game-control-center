import { describeExecFailure, ExecError, runPowerShell } from '../exec'
import { parseSignatureJson, SignatureToolError, signatureScript, type SignatureInfo } from './presentmon-gate'

/**
 * Get-AuthenticodeSignature can ask the network about certificate revocation, which in an
 * elevated scheduled-task session can take much longer than an ordinary PowerShell call.
 */
export const SIGNATURE_TIMEOUT_MS = 60_000

/**
 * Reads a file's Authenticode signature with PowerShell. A PowerShell that fails, times out or
 * prints nonsense raises SignatureToolError with the exit code and stderr, so the caller can tell
 * "the tool did not work" from "the signature is bad".
 */
export async function readAuthenticodeSignature(file: string, run: (script: string, timeoutMs: number) => Promise<string> = runPowerShell): Promise<SignatureInfo> {
  let out: string
  try {
    out = await run(signatureScript(file), SIGNATURE_TIMEOUT_MS)
  } catch (err) {
    if (err instanceof ExecError) throw new SignatureToolError(`PowerShell's signature check failed (${describeExecFailure(err)})`)
    throw err
  }
  return parseSignatureJson(out)
}
