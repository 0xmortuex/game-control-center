import { MODULES, renderPlanned } from '../modules'

/** Placeholder until the backup module's UI is built. */
export function createView(): HTMLElement {
  return renderPlanned(MODULES.find((m) => m.id === 'backup')!)
}
