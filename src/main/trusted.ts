import type { IpcMainInvokeEvent } from 'electron'

/**
 * True when an IPC request comes from DriveKit's own page: the packaged renderer (file://) or,
 * in development, the electron-vite dev server. Navigation and network are blocked anyway; this
 * keeps a page that somehow got loaded from calling disk operations.
 */
export function isTrustedUrl(url: string, devUrl: string | undefined): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.protocol === 'file:') return u.pathname.endsWith('/renderer/index.html')
  if (devUrl) {
    const d = new URL(devUrl)
    return u.origin === d.origin
  }
  return false
}

export function assertTrustedSender(e: IpcMainInvokeEvent): void {
  const url = e.senderFrame?.url ?? ''
  if (!isTrustedUrl(url, process.env.ELECTRON_RENDERER_URL)) throw new Error('Request refused: it did not come from the DriveKit window')
}
