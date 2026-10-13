import { useEffect, useState } from 'react'
import type { QuickState } from '../../shared/quick-actions' // sessions: types
import type { SessionsSnapshot } from '../../shared/sessions' // sessions: types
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

// sessions: begin
/** The quick-action strip's inputs besides the status and data (its hotkeys, Sounds and Microphone state). */
export function useQuickState(): { state: QuickState | null; error: string | null } {
  const [state, setState] = useState<QuickState | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    invoke('quick:state').then(
      (s) => alive && setState(s),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    const off = on('quick:state', setState)
    return () => {
      alive = false
      off()
    }
  }, [])
  return { state, error }
}

/** The play-session history; follows the main process while the page is open. */
export function useSessions(): { snapshot: SessionsSnapshot | null; error: string | null; setSnapshot: (s: SessionsSnapshot) => void } {
  const [snapshot, setSnapshot] = useState<SessionsSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    invoke('sessions:get').then(
      (s) => alive && setSnapshot(s),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    const off = on('sessions:snapshot', setSnapshot)
    return () => {
      alive = false
      off()
    }
  }, [])
  return { snapshot, error, setSnapshot }
}
// sessions: end
