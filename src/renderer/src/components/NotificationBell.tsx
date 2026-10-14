import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Bell } from 'lucide-react'
import type { NotificationsSnapshot } from '../../../shared/extras'
import { invoke, on } from '../api'
import { errorMessage } from '../errors'
import { useApp } from '../state'
import './notifications.css'

function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return new Date(iso).toLocaleDateString([], { dateStyle: 'medium' })
}

const KIND_LABEL = { problem: 'Problem', restore: 'Restore', helper: 'Helper', cleaner: 'Cleaner', boost: 'Boost', info: 'Info' } as const

/** The bell in the title bar: the last 50 events (kept on this PC), read/unread, clear. */
export function NotificationBell(): ReactNode {
  const { run } = useApp()
  const [snap, setSnap] = useState<NotificationsSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement | null>(null)
  const panel = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let alive = true
    invoke('notifications:get').then(
      (s) => alive && setSnap(s),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    const off = on('notifications:snapshot', setSnap)
    return () => {
      alive = false
      off()
    }
  }, [])

  const close = useCallback(() => {
    setOpen(false)
    button.current?.focus()
  }, [])
  useEffect(() => {
    if (!open) return
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    const click = (e: MouseEvent): void => {
      const t = e.target as Node
      if (!panel.current?.contains(t) && !button.current?.contains(t)) setOpen(false)
    }
    document.addEventListener('keydown', key)
    document.addEventListener('mousedown', click)
    return () => {
      document.removeEventListener('keydown', key)
      document.removeEventListener('mousedown', click)
    }
  }, [open, close])

  const unread = snap?.unread ?? 0
  const act = (label: string, fn: () => Promise<NotificationsSnapshot>): void => {
    void run(label, fn).then((s) => s && setSnap(s))
  }

  return (
    <>
      <button
        ref={button}
        type="button"
        className="notice-bell"
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Notifications"
        onClick={() => setOpen((o) => !o)}
      >
        <Bell size={16} aria-hidden="true" />
        {unread > 0 && (
          <span className="notice-count" aria-hidden="true">
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </button>
      {open &&
        createPortal(
          <div ref={panel} className="notice-panel" role="dialog" aria-label="Notifications">
            <div className="notice-head">
              <strong>Notifications</strong>
              <span className="grow" />
              <button type="button" className="btn small" disabled={unread === 0} onClick={() => act('Mark as read', () => invoke('notifications:markRead', null))}>
                Mark all read
              </button>
              <button type="button" className="btn small" disabled={(snap?.items.length ?? 0) === 0} onClick={() => act('Clear notifications', () => invoke('notifications:clear'))}>
                Clear
              </button>
            </div>
            {error && <p className="notice-empty">The notifications could not be read: {error}</p>}
            {snap?.loadError && (
              <div className="notice-empty">
                <p style={{ margin: '0 0 8px' }}>{snap.loadError}</p>
                <button type="button" className="btn small" onClick={() => act('Notifications', () => invoke('notifications:resetBroken'))}>
                  Keep a copy and start fresh
                </button>
              </div>
            )}
            {snap && snap.items.length === 0 && !snap.loadError && (
              <p className="notice-empty">Nothing yet. Restore problems, helper reconnects, a finished clean-up and an applied boost show up here.</p>
            )}
            <ul className="notice-list">
              {(snap?.items ?? []).map((n) => (
                <li key={n.id} className={n.read ? 'notice-item' : 'notice-item unread'}>
                  <div className="notice-line">
                    <span className="notice-kind">{KIND_LABEL[n.kind]}</span>
                    <span className="notice-title">{n.title}</span>
                    <span className="notice-when">{ago(n.at, Date.now())}</span>
                  </div>
                  {n.body && <div className="notice-body">{n.body}</div>}
                  {!n.read && (
                    <button type="button" className="btn ghost small" onClick={() => act('Mark as read', () => invoke('notifications:markRead', n.id))}>
                      Mark read
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>,
          document.body
        )}
    </>
  )
}
