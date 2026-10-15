import { useState, type ReactNode } from 'react'
import { Activity, AudioLines, ChevronRight, CircleHelp, Crosshair, Gamepad2, Gauge, History, LayoutDashboard, Library, Minus, Rocket, Search, Settings, ShieldCheck, Square, Stethoscope, SunMedium, Wrench, X, type LucideIcon } from 'lucide-react'
import { APP_NAME } from '../../../shared/app'
import { effectiveUiMode, splitNav } from '../../../shared/friendly'
import { useApp, type PageId } from '../state'
import './friendly.css'

/** The quick find (Ctrl+K) listens for this; the title bar button fires it. */
export const SHOW_PALETTE_EVENT = 'gcc:show-palette'
import { HelperBadge } from './status'
import { invoke } from '../api'
import { showTour } from './Tour' // guide: the tour
import { NotificationBell } from './NotificationBell' // extras: notification centre
import { VoiceListeningBadge } from './VoicePanel' // voice: the microphone-open mark

export function Logo({ size = 22 }: { size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <defs>
        <linearGradient id="logo-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#7c6cff" />
          <stop offset="1" stopColor="#22d3ee" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="15" fill="url(#logo-g)" />
      <path d="M22.5 20.5a17 17 0 1 0 19 0" fill="none" stroke="#fff" strokeWidth="3.6" strokeLinecap="round" />
      <path d="M32 13v13" stroke="#fff" strokeWidth="3.6" strokeLinecap="round" />
      <circle cx="32" cy="34.5" r="4.4" fill="#fff" />
    </svg>
  )
}

export function TitleBar(): ReactNode {
  const { info } = useApp()
  return (
    <div className="titlebar">
      <div className="brand">
        <Logo size={18} />
        <span>{APP_NAME}</span>
        {info.safeMode && <span className="badge accent">Safe mode: no system changes</span>}
        <VoiceListeningBadge /> {/* voice */}
      </div>
      <div className="spacer" />
      <div className="win-buttons">
        <button type="button" aria-label="Quick find (Ctrl+K)" title="Quick find (Ctrl+K)" onClick={() => window.dispatchEvent(new Event(SHOW_PALETTE_EVENT))}>
          <Search size={16} aria-hidden="true" />
        </button>
        {/* extras: begin */}
        <NotificationBell />
        {/* extras: end */}
        {/* guide: begin */}
        <button type="button" aria-label="Show the getting-started tour" title="Getting-started tour" onClick={showTour}>
          <CircleHelp size={16} aria-hidden="true" />
        </button>
        {/* guide: end */}
        <button type="button" aria-label="Minimize" onClick={() => void invoke('window:minimize')}>
          <Minus size={16} aria-hidden="true" />
        </button>
        <button type="button" aria-label="Maximize or restore" onClick={() => void invoke('window:toggleMaximize')}>
          <Square size={13} aria-hidden="true" />
        </button>
        <button type="button" className="close" aria-label="Close to tray" title="Close to tray (the app keeps running)" onClick={() => void invoke('window:hide')}>
          <X size={17} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

export const NAV: { id: PageId; label: string; icon: LucideIcon }[] = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'games', label: 'Games', icon: Gamepad2 },
  { id: 'library', label: 'Library', icon: Library },
  { id: 'bypass', label: 'Bypass', icon: ShieldCheck },
  { id: 'boost', label: 'Game boost', icon: Rocket },
  { id: 'network', label: 'Network', icon: Activity },
  { id: 'overlay', label: 'Overlay', icon: Gauge },
  { id: 'crosshair', label: 'Crosshair', icon: Crosshair },
  { id: 'gamma', label: 'Gamma light', icon: SunMedium },
  { id: 'audio', label: 'Audio', icon: AudioLines }, // audio: the microphone and the soundboard in one place
  { id: 'tools', label: 'Tools', icon: Wrench }, // tools: nav item
  { id: 'doctor', label: 'Doctor', icon: Stethoscope }, // doctor: nav item
  { id: 'sessions', label: 'Sessions', icon: History }, // sessions: nav item
  { id: 'settings', label: 'Settings', icon: Settings }
]

export function Sidebar(): ReactNode {
  const { page, go, status, data } = useApp()
  const [moreOpen, setMoreOpen] = useState(false)
  const split = splitNav(effectiveUiMode(data.settings), NAV.map((n) => n.id), page)
  const showMore = moreOpen || split.moreForcedOpen
  const item = (n: (typeof NAV)[number]): ReactNode => (
    <button key={n.id} type="button" className="nav-item" data-nav={n.id} aria-current={page === n.id ? 'page' : undefined} onClick={() => go(n.id)}>
      <n.icon size={18} aria-hidden="true" />
      <span>{n.label}</span>
      {active[n.id] && (
        <>
          <span className="nav-dot" title="Active" aria-hidden="true" />
          <span className="sr-only">(active)</span>
        </>
      )}
    </button>
  )
  const active: Partial<Record<PageId, boolean>> = {
    bypass: status.bypass.state === 'running',
    boost: status.boost.active !== null,
    overlay: status.overlay.visible,
    crosshair: status.crosshair.visible,
    gamma: status.gamma.active !== 'off',
    games: status.runningGames.length > 0
  }
  return (
    <nav className="sidebar" aria-label="Main">
      {NAV.filter((n) => split.primary.includes(n.id)).map(item)}
      {split.more.length > 0 && (
        <>
          <button type="button" className="nav-more" aria-expanded={showMore} aria-controls="nav-more-list" disabled={split.moreForcedOpen} onClick={() => setMoreOpen((o) => !o)}>
            <ChevronRight size={16} aria-hidden="true" />
            <span>More tools</span>
          </button>
          {showMore && (
            <div className="nav-group" id="nav-more-list">
              {NAV.filter((n) => split.more.includes(n.id)).map(item)}
            </div>
          )}
        </>
      )}
      <div className="grow" />
      <div className="sidebar-foot">
        <div className="row between">
          <span>Admin helper</span>
          <HelperBadge h={status.helper} />
        </div>
        {status.helper.state === 'not-installed' && (
          <button type="button" className="btn small" onClick={() => go('settings')}>
            Set up once
          </button>
        )}
      </div>
    </nav>
  )
}
