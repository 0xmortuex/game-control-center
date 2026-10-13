import { useCallback, useEffect, useState } from 'react'
import type { NetqSnapshot } from '../../../../shared/netq'
import { errorMessage, invoke, on } from '../../api'

/**
 * The quality monitor's live snapshot while the component is mounted.
 * Subscribing is what starts the probing; the cleanup stops it again, so
 * leaving the page leaves no timer behind in the main process.
 */
export function useNetqSnapshot(): { snapshot: NetqSnapshot | null; error: string | null; set: (s: NetqSnapshot) => void } {
  const [snapshot, setSnapshot] = useState<NetqSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    invoke('netq:subscribe', true).then(
      (s) => alive && setSnapshot(s),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    const off = on('netq:snapshot', (s) => {
      if (alive) setSnapshot(s)
    })
    return () => {
      alive = false
      off()
      void invoke('netq:subscribe', false)
    }
  }, [])
  const set = useCallback((s: NetqSnapshot) => setSnapshot(s), [])
  return { snapshot, error, set }
}
