import { MODULES, renderPlanned } from '../modules'

/** Placeholder until the bootable module's UI is built. */
export function createView(): HTMLElement {
  return renderPlanned(MODULES.find((m) => m.id === 'bootable')!)
}
