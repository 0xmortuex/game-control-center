import { app, BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import { register as backup } from './backup'
import { register as bootable } from './bootable'
import { register as clone } from './clone'
import { register as partitions } from './partitions'
import { register as raid } from './raid'
import { register as repair } from './repair'
import { register as transfer } from './transfer'
import type { ModuleId, RegisterFn } from './types'
import { assertTrustedSender } from '../trusted'

const MODULES: Record<ModuleId, RegisterFn> = { repair, backup, partitions, clone, bootable, transfer, raid }

export function registerModules(elevated: boolean): void {
  for (const [id, register] of Object.entries(MODULES) as [ModuleId, RegisterFn][]) {
    register({
      elevated,
      dataDir: join(app.getPath('userData'), id),
      window: () => BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null,
      handle(channel, fn) {
        if (!channel.startsWith(`${id}:`)) throw new Error(`Module ${id} cannot register channel ${channel}`)
        ipcMain.handle(channel, (e, ...args: unknown[]) => {
          assertTrustedSender(e)
          return fn(...args)
        })
      },
      send(event, data) {
        if (!event.startsWith(`${id}-`)) throw new Error(`Module ${id} cannot send event ${event}`)
        for (const w of BrowserWindow.getAllWindows()) w.webContents.send(event, data)
      }
    })
  }
}
