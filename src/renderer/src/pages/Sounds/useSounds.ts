import { useCallback, useEffect, useState } from 'react'
import type { SoundsSnapshot } from '../../../../shared/sounds'
import { errorMessage, invoke, on } from '../../api'

export interface BackgroundProblem {
  id: number
  message: string
}

let problemId = 0

/** The Sounds page's data: the snapshot the main process keeps, pushed whenever it changes. */
export function useSounds(): {
  snap: SoundsSnapshot | null
  setSnap: (s: SoundsSnapshot) => void
  loadError: string | null
  problems: BackgroundProblem[]
  dismissProblem: (id: number) => void
} {
  const [snap, setSnap] = useState<SoundsSnapshot | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [problems, setProblems] = useState<BackgroundProblem[]>([])

  useEffect(() => {
    let alive = true
    invoke('sounds:get').then(
      (s) => alive && setSnap(s),
      (e: unknown) => alive && setLoadError(errorMessage(e))
    )
    const offs = [
      on('sounds:snapshot', (s) => setSnap(s)),
      on('sounds:error', (e) => setProblems((p) => [...p.slice(-3), { id: ++problemId, message: e.message }]))
    ]
    return () => {
      alive = false
      offs.forEach((off) => off())
    }
  }, [])

  const dismissProblem = useCallback((id: number) => setProblems((p) => p.filter((x) => x.id !== id)), [])
  return { snap, setSnap, loadError, problems, dismissProblem }
}
