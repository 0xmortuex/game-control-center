import type { GccApi } from '../shared/ipc'

declare global {
  interface Window {
    gcc: GccApi
  }
}

export {}
