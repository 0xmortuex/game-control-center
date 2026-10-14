/**
 * App-wide state: data (settings/profiles/games), live status, app info,
 * toasts, and page navigation. Everything comes from the main process.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { AppData } from '../../shared/schemas'
import { plainErrorOrNull, type PlainError } from '../../shared/friendly'
import type { AppInfo, AppStatus } from '../../shared/types'
import { errorMessage, invoke, on } from './api'

export type PageId = 'dashboard' | 'bypass' | 'boost' | 'network' | 'overlay' | 'crosshair' | 'gamma' | 'games' | 'library' | 'settings' | 'microphone' | 'tools' | 'sounds' | 'doctor' | 'sessions' // mic: 'microphone'; tools: 'tools'; sounds: 'sounds'; doctor: 'doctor'
export interface Toast {
  id: number
  kind: 'error' | 'ok'
  text: string
  /** For a failure written in technical words: what happened, what to do, and the original text. */
  plain?: PlainError
}

interface AppState {
  data: AppData
  status: AppStatus
  info: AppInfo
  page: PageId
  focusGameId: string | null
  go: (page: PageId, gameId?: string) => void
  setData: (d: AppData) => void
  toasts: Toast[]
  dismissToast: (id: number) => void
  /** Run an action; failures become an error toast (and are not hidden). */
  run: <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>
}

const Ctx = createContext<AppState | null>(null)

export function useApp(): AppState {
  const v = useContext(Ctx)
  if (!v) throw new Error('useApp outside AppProvider')
  return v
}

let toastId = 0

export function AppProvider({ children }: { children: (ready: boolean) => ReactNode }): ReactNode {
  const [data, setData] = useState<AppData | null>(null)
  const [status, setStatus] = useState<AppStatus | null>(null)
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [page, setPage] = useState<PageId>('dashboard')
  const [focusGameId, setFocusGameId] = useState<string | null>(null)
  const [toasts, setToasts] = useState<Toast[]>([])
  const [fatal, setFatal] = useState<string | null>(null)

  const pushToast = useCallback((kind: Toast['kind'], text: string, plain?: PlainError) => {
    const id = ++toastId
    setToasts((t) => [...t.slice(-3), { id, kind, text, ...(plain ? { plain } : {}) }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? (plain ? 15000 : 9000) : 3500)
  }, [])

  useEffect(() => {
    Promise.all([invoke('data:get'), invoke('status:get'), invoke('app:info')]).then(
      ([d, s, i]) => {
        setData(d)
        setStatus(s)
        setInfo(i)
      },
      (err: unknown) => setFatal(errorMessage(err))
    )
    const offs = [
      on('status', setStatus),
      on('data', setData),
      on('navigate', (n) => {
        setPage(n.page as PageId)
        setFocusGameId(n.gameId ?? null)
      })
    ]
    return () => offs.forEach((off) => off())
  }, [])

  useEffect(() => {
    if (data) document.documentElement.dataset['theme'] = data.settings.theme
  }, [data])

  const go = useCallback((p: PageId, gameId?: string) => {
    setPage(p)
    setFocusGameId(gameId ?? null)
  }, [])

  const run = useCallback(
    async <T,>(label: string, action: () => Promise<T>, okText?: string): Promise<T | undefined> => {
      try {
        const r = await action()
        if (okText) pushToast('ok', okText)
        return r
      } catch (err) {
        const raw = errorMessage(err)
        const plain = plainErrorOrNull(label, raw)
        pushToast('error', plain ? `${plain.what} ${plain.todo}` : `${label}: ${raw}`, plain ?? undefined)
        return undefined
      }
    },
    [pushToast]
  )

  const value = useMemo<AppState | null>(
    () =>
      data && status && info
        ? {
            data,
            status,
            info,
            page,
            focusGameId,
            go,
            setData,
            toasts,
            dismissToast: (id) => setToasts((t) => t.filter((x) => x.id !== id)),
            run
          }
        : null,
    [data, status, info, page, focusGameId, go, toasts, run]
  )

  if (fatal) {
    return (
      <div role="alert" style={{ padding: 40 }}>
        <h1>Could not load the app state</h1>
        <p>{fatal}</p>
      </div>
    )
  }
  if (!value) return children(false)
  return <Ctx.Provider value={value}>{children(true)}</Ctx.Provider>
}

/** Re-render every second (for uptimes and the clock). */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(t)
  }, [intervalMs])
  return now
}
