import { useState, type ReactNode } from 'react'
import { Activity, AudioLines, BatteryMedium, ChevronRight, CircleHelp, Crosshair, Ellipsis, Gamepad2, Gauge, History, LayoutDashboard, Library, Minus, Rocket, Search, Settings, ShieldCheck, Square, Star, Stethoscope, SunMedium, Wrench, X, type LucideIcon } from 'lucide-react'
import { APP_NAME } from '../../../shared/app'
import { effectiveFavourites, effectiveUiMode, favouriteNav, splitNav, toggleFavourite } from '../../../shared/friendly'
import { useApp, type PageId } from '../state'
import { useT } from '../i18n'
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
  const t = useT()
  return (
    <div className="titlebar">
      <div className="brand">
        <Logo size={18} />
        <span>{APP_NAME}</span>
        {info.safeMode && <span className="badge accent">{t('shell.safeModeBadge')}</span>}
        <VoiceListeningBadge /> {/* voice */}
      </div>
      <div className="spacer" />
      <div className="win-buttons">
        <button type="button" aria-label={t('shell.quickFind')} title={t('shell.quickFind')} onClick={() => window.dispatchEvent(new Event(SHOW_PALETTE_EVENT))}>
          <Search size={16} aria-hidden="true" />
        </button>
        {/* extras: begin */}
        <NotificationBell />
        {/* extras: end */}
        {/* guide: begin */}
        <button type="button" aria-label={t('shell.tourLabel')} title={t('shell.tourTitle')} onClick={showTour}>
          <CircleHelp size={16} aria-hidden="true" />
        </button>
        {/* guide: end */}
        <button type="button" aria-label={t('shell.minimize')} onClick={() => void invoke('window:minimize')}>
          <Minus size={16} aria-hidden="true" />
        </button>
        <button type="button" aria-label={t('shell.maximize')} onClick={() => void invoke('window:toggleMaximize')}>
          <Square size={13} aria-hidden="true" />
        </button>
        <button type="button" className="close" aria-label={t('shell.closeLabel')} title={t('shell.closeTitle')} onClick={() => void invoke('window:hide')}>
          <X size={17} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

/** The pages with a sidebar item ('microphone' and 'sounds' are old ids of the Audio page). Each has a name, t(`shell.nav.${id}`). */
export type NavPageId = Exclude<PageId, 'microphone' | 'sounds'>

export const NAV: { id: NavPageId; icon: LucideIcon }[] = [
  { id: 'dashboard', icon: LayoutDashboard },
  { id: 'games', icon: Gamepad2 },
  { id: 'library', icon: Library },
  { id: 'bypass', icon: ShieldCheck },
  { id: 'boost', icon: Rocket },
  { id: 'network', icon: Activity },
  { id: 'overlay', icon: Gauge },
  { id: 'crosshair', icon: Crosshair },
  { id: 'gamma', icon: SunMedium },
  { id: 'audio', icon: AudioLines }, // audio: the microphone and the soundboard in one place
  { id: 'battery', icon: BatteryMedium }, // battery: the wireless headset's and mouse's battery
  { id: 'tools', icon: Wrench }, // tools: nav item
  { id: 'doctor', icon: Stethoscope }, // doctor: nav item
  { id: 'sessions', icon: History }, // sessions: nav item
  { id: 'settings', icon: Settings }
]

export function Sidebar(): ReactNode {
  const { page, go, status, data, info, run } = useApp()
  const t = useT()
  const [moreOpen, setMoreOpen] = useState(false)
  // Advanced mode's "More" starts folded. Safe mode (demos and the probe scripts, which click sidebar items directly) starts with it open.
  const [favMoreOpen, setFavMoreOpen] = useState(info.safeMode)
  const mode = effectiveUiMode(data.settings)
  const split = splitNav(mode, NAV.map((n) => n.id), page)
  const showMore = moreOpen || split.moreForcedOpen
  const item = (n: (typeof NAV)[number]): ReactNode => (
    <button key={n.id} type="button" className="nav-item" data-nav={n.id} aria-current={page === n.id ? 'page' : undefined} onClick={() => go(n.id)}>
      <n.icon size={18} aria-hidden="true" />
      <span>{t(`shell.nav.${n.id}`)}</span>
      {active[n.id] && (
        <>
          <span className="nav-dot" title={t('shell.active')} aria-hidden="true" />
          <span className="sr-only">{t('shell.activeSr')}</span>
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
  const favourites = effectiveFavourites(data.settings)
  const fav = favouriteNav(
    NAV.map((n) => n.id),
    page,
    favMoreOpen,
    NAV.filter((n) => active[n.id]).map((n) => n.id),
    favourites
  )
  // Advanced mode: a page with its star. The star moves the page between the favourites and More.
  const starred = (n: (typeof NAV)[number]): ReactNode => {
    const isFavourite = favourites.includes(n.id)
    const what = t(isFavourite ? 'shell.favouriteRemove' : 'shell.favouriteAdd', { page: t(`shell.nav.${n.id}`) })
    return (
      <div key={n.id} className="nav-row">
        {item(n)}
        <button type="button" className="nav-star" aria-pressed={isFavourite} aria-label={what} title={what} onClick={() => void run(t('shell.favourites'), () => invoke('settings:update', { navFavourites: toggleFavourite(favourites, n.id) }))}>
          <Star size={14} aria-hidden="true" />
        </button>
      </div>
    )
  }
  return (
    <nav className="sidebar" aria-label={t('shell.sidebarLabel')}>
      {mode === 'advanced' ? (
        <>
          {fav.main.flatMap((id) => NAV.filter((n) => n.id === id)).map(starred)}
          {fav.more.length > 0 && (
            <div className="nav-section">
              <button type="button" className="nav-more nav-head" aria-expanded={fav.moreOpen} aria-controls="nav-fav-more" disabled={fav.moreForcedOpen} onClick={() => setFavMoreOpen((o) => !o)}>
                <Ellipsis size={16} aria-hidden="true" />
                <span>{t('shell.more')}</span>
                {!fav.moreOpen && fav.moreActive && (
                  <>
                    <span className="nav-dot" title={t('shell.moreActive')} aria-hidden="true" />
                    <span className="sr-only">{t('shell.moreActiveSr')}</span>
                  </>
                )}
                <ChevronRight className="nav-chevron" size={14} aria-hidden="true" />
              </button>
              {/* Folded items stay in the page (hidden) so the tour can still find and show them. */}
              <div className="nav-group" id="nav-fav-more" hidden={!fav.moreOpen}>
                {NAV.filter((n) => fav.more.includes(n.id)).map(starred)}
              </div>
            </div>
          )}
        </>
      ) : (
        NAV.filter((n) => split.primary.includes(n.id)).map(item)
      )}
      {split.more.length > 0 && (
        <>
          <button type="button" className="nav-more" aria-expanded={showMore} aria-controls="nav-more-list" disabled={split.moreForcedOpen} onClick={() => setMoreOpen((o) => !o)}>
            <ChevronRight size={16} aria-hidden="true" />
            <span>{t('shell.moreTools')}</span>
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
          <span>{t('shell.adminHelper')}</span>
          <HelperBadge h={status.helper} />
        </div>
        {status.helper.state === 'not-installed' && (
          <button type="button" className="btn small" onClick={() => go('settings')}>
            {t('shell.setUpOnce')}
          </button>
        )}
      </div>
    </nav>
  )
}
