import { useEffect, useState } from 'react'
import type { NetworkTargetData } from '../../shared/types'
import { errorMessage, invoke, on } from './api'

/** Live ping data while the component is mounted (the main process only pings while someone watches). */
export function useNetworkSamples(): { targets: NetworkTargetData[]; error: string | null } {
  const [targets, setTargets] = useState<NetworkTargetData[]>([])
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    invoke('network:subscribe', true).then(
      (d) => alive && setTargets(d),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    const off = on('network:samples', setTargets)
    return () => {
      alive = false
      off()
      void invoke('network:subscribe', false)
    }
  }, [])
  return { targets, error }
}
