import type { IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The renderer page DriveKit itself loads (out/renderer/index.html next to out/main). */
export const RENDERER_FILE = join(__dirname, '../renderer/index.html')

/**
 * True when an IPC request comes from DriveKit's own page: exactly the bundled renderer file, or,
 * in development, the electron-vite dev server. Any other file:// page (even one with the same
 * name somewhere else) is refused.
 */
export function isTrustedUrl(url: string, devUrl: string | undefined, rendererFile: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.protocol === 'file:') {
    const expected = pathToFileURL(rendererFile)
    // Windows paths are case-insensitive; ignore query/hash, compare the decoded path.
    return u.host === expected.host && decodeURIComponent(u.pathname).toLowerCase() === decodeURIComponent(expected.pathname).toLowerCase()
  }
  if (devUrl) return u.origin === new URL(devUrl).origin
  return false
}

export function assertTrustedSender(e: IpcMainInvokeEvent): void {
  const url = e.senderFrame?.url ?? ''
  if (!isTrustedUrl(url, process.env.ELECTRON_RENDERER_URL, RENDERER_FILE)) throw new Error('Request refused: it did not come from the DriveKit window')
}
