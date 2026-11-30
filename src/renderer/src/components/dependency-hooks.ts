import { useEffect, useRef } from 'react'
import type { DepId, DepStatus } from '../../../shared/deps'
import { invoke, on } from '../api'

/**
 * Calls `onReady(dir)` once for each finished, verified download of `id` (now or when it finishes later).
 * The Zapret import uses it to check the downloaded folder in its normal confirm screen.
 */
export function useReadyDownload(id: DepId, onReady: (dir: string) => void): void {
  const cb = useRef(onReady)
  cb.current = onReady
  useEffect(() => {
    let live = true
    let handled: string | null = null
    const take = (s: DepStatus): void => {
      if (!live || s.id !== id || s.phase !== 'ready' || s.readyDir === null || s.readyDir === handled) return
      handled = s.readyDir
      cb.current(s.readyDir)
    }
    const off = on('deps:state', take)
    invoke('deps:status', id).then(take, (err: unknown) => console.error(`deps:status ${id}`, err))
    return () => {
      live = false
      off()
    }
  }, [id])
}
