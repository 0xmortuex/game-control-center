/** Registers the IPC handlers: allow-listed channels, trusted sender only, validated arguments. */
import { ipcMain, type BrowserWindow } from 'electron'
import { INVOKE_CHANNELS, type InvokeChannel, type InvokeMap } from '../shared/ipc'
import { isTrustedSenderUrl, validateIpcArgs } from './ipc-validation'

export type IpcHandlers = {
  [C in InvokeChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export function registerIpc(
  handlers: IpcHandlers,
  trusted: { devServerUrl: string | null; rendererIndexUrl: string },
  mainWindow: () => BrowserWindow | null
): void {
  for (const channel of INVOKE_CHANNELS) {
    ipcMain.handle(channel, async (event, ...rawArgs: unknown[]) => {
      const win = mainWindow()
      const frameUrl = event.senderFrame?.url ?? ''
      if (!win || event.sender !== win.webContents || !isTrustedSenderUrl(frameUrl, trusted)) {
        throw new Error(`IPC "${channel}" refused: it did not come from the app window`)
      }
      const args = validateIpcArgs(channel, rawArgs)
      const handler = handlers[channel] as (...a: unknown[]) => unknown
      return handler(...args)
    })
  }
}
