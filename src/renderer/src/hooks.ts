import { useCallback, useEffect, useState } from 'react'
import type { GuidePatch, GuideState } from '../../shared/guide' // guide: types
import type { QuickState } from '../../shared/quick-actions' // sessions: types
import type { VoiceState } from '../../shared/voice' // voice: types
import type { SessionsSnapshot } from '../../shared/sessions' // sessions: types
import type { LagLive } from '../../shared/lag' // lag: types
import type { BatterySnapshot } from '../../shared/battery' // battery: types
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

// voice: begin
/** Voice command settings, listening state and the "heard" log; follows the main process. */
export function useVoiceState(): { state: VoiceState | null; error: string | null } {
  const [state, setState] = useState<VoiceState | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    invoke('voice:state').then(
      (s) => alive && setState(s),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    const off = on('voice:state', setState)
    return () => {
      alive = false
      off()
    }
  }, [])
  return { state, error }
}
// voice: end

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

// lag: begin
/** The lag detective's live state (event counts per running game, the measured cost); follows the main process. */
export function useLagLive(): { live: LagLive | null; error: string | null } {
  const [live, setLive] = useState<LagLive | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    invoke('lag:get').then(
      (l) => alive && setLive(l),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    const off = on('lag:live', setLive)
    return () => {
      alive = false
      off()
    }
  }, [])
  return { live, error }
}
// lag: end

// guide: begin
/** What the getting-started help remembers (guide.json). `update` raises when the file cannot be changed. */
export function useGuide(): { state: GuideState | null; error: string | null; update: (patch: GuidePatch) => Promise<GuideState>; resetBroken: () => Promise<GuideState> } {
  const [state, setState] = useState<GuideState | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    invoke('guide:get').then(
      (s) => alive && setState(s),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    return () => {
      alive = false
    }
  }, [])
  const update = useCallback(async (patch: GuidePatch): Promise<GuideState> => {
    const s = await invoke('guide:update', patch)
    setState(s)
    return s
  }, [])
  const resetBroken = useCallback(async (): Promise<GuideState> => {
    const s = await invoke('guide:resetBroken')
    setState(s)
    return s
  }, [])
  return { state, error, update, resetBroken }
}
// guide: end

// battery: begin
/** The wireless devices' battery levels; follows the main process while the page is open. */
export function useBattery(): { snapshot: BatterySnapshot | null; error: string | null; setSnapshot: (s: BatterySnapshot) => void } {
  const [snapshot, setSnapshot] = useState<BatterySnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    invoke('battery:get').then(
      (s) => alive && setSnapshot(s),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    const off = on('battery:snapshot', setSnapshot)
    return () => {
      alive = false
      off()
    }
  }, [])
  return { snapshot, error, setSnapshot }
}
// battery: end
