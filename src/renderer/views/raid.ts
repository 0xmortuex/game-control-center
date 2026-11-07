import { MODULES, renderPlanned } from '../modules'

/** Placeholder until the raid module's UI is built. */
export function createView(): HTMLElement {
  return renderPlanned(MODULES.find((m) => m.id === 'raid')!)
}
