import type { EventChannel, EventMap, InvokeChannel, InvokeMap } from '../../shared/ipc'

export function invoke<C extends InvokeChannel>(channel: C, ...args: InvokeMap[C]['args']): Promise<InvokeMap[C]['result']> {
  return window.gcc.invoke(channel, ...args)
}

export function on<E extends EventChannel>(channel: E, listener: (payload: EventMap[E]) => void): () => void {
  return window.gcc.on(channel, listener)
}

export { errorMessage } from './errors'
