// Contract between the app shell and each feature module (repair, backup, partitions, ...).
//
// Every module lives in its own folders and registers its own IPC handlers:
//   src/main/modules/<id>/index.ts   export function register(ctx: ModuleContext): void
//   src/renderer/views/<id>.ts       export function createView(): HTMLElement
//   src/engine/<id>/                 pure logic, no Electron imports (unit-testable)
//   tests/<id>/                      vitest tests
// IPC channel names must start with "<id>:" and pushed event names with "<id>-".
// The preload script only lets the UI use channels and events with a known module prefix.

import type { BrowserWindow } from 'electron'

export const MODULE_IDS = ['repair', 'backup', 'partitions', 'clone', 'bootable', 'transfer', 'raid'] as const
export type ModuleId = (typeof MODULE_IDS)[number]

export interface ModuleContext {
  /** Registers an invoke handler. `channel` must start with "<id>:". Thrown errors reach the UI as messages. */
  handle(channel: string, fn: (...args: unknown[]) => unknown): void
  /** Pushes an event to the UI. `event` must start with "<id>-". */
  send(event: string, data: unknown): void
  /** The focused window, for native dialogs. */
  window(): BrowserWindow | null
  /** True when DriveKit itself runs as administrator. */
  elevated: boolean
  /** Folder for this module's own settings/state (created on demand by the module). */
  dataDir: string
}

export type RegisterFn = (ctx: ModuleContext) => void
