import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Bell } from 'lucide-react'
import type { NotificationsSnapshot } from '../../../shared/extras'
import type { I18n } from '../../../shared/i18n'
import { invoke, on } from '../api'
import { errorMessage } from '../errors'
import { useI18n } from '../i18n'
import { useApp } from '../state'
import './notifications.css'

function ago(iso: string, now: number, { t, fmt }: Pick<I18n, 't' | 'fmt'>): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (s < 60) return t('assist.bell.justNow')
  if (s < 3600) return t('assist.bell.minAgo', { n: Math.floor(s / 60) })
  if (s < 86400) return t('assist.bell.hAgo', { n: Math.floor(s / 3600) })
  return fmt.date(Date.parse(iso), { dateStyle: 'medium' })
}

/** The bell in the title bar: the last 50 events (kept on this PC), read/unread, clear. */
export function NotificationBell(): ReactNode {
  const { run } = useApp()
  const i18n = useI18n()
  const { t } = i18n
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
      const target = e.target as Node
      if (!panel.current?.contains(target) && !button.current?.contains(target)) setOpen(false)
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
        aria-label={unread > 0 ? t('assist.bell.unreadAria', { count: unread }) : t('assist.bell.title')}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={t('assist.bell.title')}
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
          <div ref={panel} className="notice-panel" role="dialog" aria-label={t('assist.bell.title')}>
            <div className="notice-head">
              <strong>{t('assist.bell.title')}</strong>
              <span className="grow" />
              <button type="button" className="btn small" disabled={unread === 0} onClick={() => act(t('assist.bell.markReadRun'), () => invoke('notifications:markRead', null))}>
                {t('assist.bell.markAll')}
              </button>
              <button type="button" className="btn small" disabled={(snap?.items.length ?? 0) === 0} onClick={() => act(t('assist.bell.clearRun'), () => invoke('notifications:clear'))}>
                {t('assist.bell.clear')}
              </button>
            </div>
            {error && <p className="notice-empty">{t('assist.bell.readError', { error })}</p>}
            {snap?.loadError && (
              <div className="notice-empty">
                <p style={{ margin: '0 0 8px' }}>{snap.loadError}</p>
                <button type="button" className="btn small" onClick={() => act(t('assist.bell.title'), () => invoke('notifications:resetBroken'))}>
                  {t('assist.bell.resetBroken')}
                </button>
              </div>
            )}
            {snap && snap.items.length === 0 && !snap.loadError && (
              <p className="notice-empty">{t('assist.bell.empty')}</p>
            )}
            <ul className="notice-list">
              {(snap?.items ?? []).map((n) => (
                <li key={n.id} className={n.read ? 'notice-item' : 'notice-item unread'}>
                  <div className="notice-line">
                    <span className="notice-kind">{t(`assist.bell.kind.${n.kind}`)}</span>
                    <span className="notice-title">{n.title}</span>
                    <span className="notice-when">{ago(n.at, Date.now(), i18n)}</span>
                  </div>
                  {n.body && <div className="notice-body">{n.body}</div>}
                  {!n.read && (
                    <button type="button" className="btn ghost small" onClick={() => act(t('assist.bell.markReadRun'), () => invoke('notifications:markRead', n.id))}>
                      {t('assist.bell.markRead')}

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
