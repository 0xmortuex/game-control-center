/** The startup:*, display:* and notifications:* IPC handlers. Thin: validated arguments go straight to the services. */
import type { ExtrasChannel, InvokeMap } from '../../shared/ipc'
import type { DisplayService } from './display'
import type { NotificationsService } from './notifications'
import type { StartupService } from './startup'

export type ExtrasHandlers = {
  [C in ExtrasChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export interface ExtrasHandlerDeps {
  startup: StartupService
  display: DisplayService
  notifications: NotificationsService
  /** Ids of the games on the Games page: a refresh rate can only be chosen for one of them. */
  gameIds: () => string[]
}

export function createExtrasHandlers(d: ExtrasHandlerDeps): ExtrasHandlers {
  return {
    'startup:list': () => d.startup.list(),
    'startup:set': (entryId, enabled) => d.startup.setEnabled(entryId, enabled),
    'startup:undo': (changeId) => d.startup.undo(changeId),
    'display:get': () => d.display.state(),
    'display:setGame': (gameId, hz) => {
      if (!d.gameIds().includes(gameId)) throw new Error(`game "${gameId}" does not exist`)
      return d.display.setGameHz(gameId, hz)
    },
    'notifications:get': () => d.notifications.snapshot(),
    'notifications:markRead': (id) => d.notifications.markRead(id),
    'notifications:clear': () => d.notifications.clear(),
    'notifications:resetBroken': () => d.notifications.resetBroken()
  }
}
