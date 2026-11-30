/**
 * The in-app notification centre: the last 50 events (restore problems, helper reconnects, cleaner
 * finished, boost applied, background problems). Own file notifications.json with its own version.
 * It only records what the app already tells the person elsewhere; it triggers nothing.
 */
import {
  MAX_NOTICES,
  NOTIFICATIONS_FILE_VERSION,
  notificationsFileSchema,
  type Notice,
  type NoticeKind,
  type NotificationsFile,
  type NotificationsSnapshot
} from '../../shared/extras'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import { t as tr } from '../i18n'

export const NOTIFICATIONS_SPEC: VersionedFileSpec<NotificationsFile> = {
  label: 'notifications.json',
  version: NOTIFICATIONS_FILE_VERSION,
  schema: notificationsFileSchema,
  migrations: {},
  createDefault: () => ({ version: NOTIFICATIONS_FILE_VERSION, items: [] })
}

/** The same event inside this window is recorded once (a background error can repeat every second). */
export const DEDUPE_WINDOW_MS = 10 * 60 * 1000
const RECENT_TO_COMPARE = 15

export interface NotificationsDeps {
  filePath: string
  now: () => number
  newId: () => string
  emit: (snapshot: NotificationsSnapshot) => void
  // blackbox: begin (told once per notice that was really added; a failure there never blocks the centre)
  onAdded?: (notice: Notice) => void
  // blackbox: end
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text
}

export class NotificationsService {
  private readonly store: VersionedStore<NotificationsFile>

  constructor(private readonly d: NotificationsDeps) {
    this.store = VersionedStore.open(d.filePath, NOTIFICATIONS_SPEC)
  }

  snapshot(): NotificationsSnapshot {
    const items = [...this.store.get().items].reverse()
    return { items, unread: items.filter((i) => !i.read).length, loadError: this.store.loadError }
  }

  /** Record one event. Never raises: a notice that cannot be saved must not break what caused it (the reason is returned). */
  add(kind: NoticeKind, title: string, body: string): string | null {
    if (this.store.loadError) return this.store.loadError
    const at = this.d.now()
    const t = clip(title.trim() || tr('assist.notice.defaultTitle'), 200)

    const b = clip(body.trim(), 600)
    const recent = this.store.get().items.slice(-RECENT_TO_COMPARE)
    if (recent.some((n) => n.kind === kind && n.title === t && n.body === b && at - Date.parse(n.at) < DEDUPE_WINDOW_MS)) return null
    const notice: Notice = { id: this.d.newId(), at: new Date(at).toISOString(), kind, title: t, body: b, read: false }
    try {
      this.store.update((f) => ({ ...f, items: [...f.items, notice].slice(-MAX_NOTICES) }))
    } catch (err) {
      return (err as Error).message
    }
    this.d.emit(this.snapshot())
    // blackbox: begin
    try {
      this.d.onAdded?.(notice)
    } catch {
      // the observer reports its own problems; the centre must not fail because of it
    }
    // blackbox: end
    return null
  }

  /** One notice by id, or all of them when `id` is null. */
  markRead(id: string | null): NotificationsSnapshot {
    this.store.update((f) => ({ ...f, items: f.items.map((n) => (id === null || n.id === id ? { ...n, read: true } : n)) }))
    this.d.emit(this.snapshot())
    return this.snapshot()
  }

  clear(): NotificationsSnapshot {
    this.store.update((f) => ({ ...f, items: [] }))
    this.d.emit(this.snapshot())
    return this.snapshot()
  }

  resetBroken(): NotificationsSnapshot {
    this.store.resetBroken(this.d.now)
    this.d.emit(this.snapshot())
    return this.snapshot()
  }
}
