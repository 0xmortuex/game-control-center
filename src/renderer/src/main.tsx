import { StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import { AppProvider, useApp } from './state'
import { Sidebar, TitleBar } from './components/Shell'
import { TourHost } from './components/Tour' // guide: the tour
import { CommandPalette } from './components/CommandPalette' // friendly: quick find (Ctrl+K)
import { Spinner, Toasts } from './components/ui'
import { installEditShortcuts } from './edit-shortcuts'
import { Dashboard } from './pages/Dashboard'
import { BypassPage } from './pages/Bypass'
import { BoostPage } from './pages/Boost'
import { NetworkPage } from './pages/Network'
import { OverlayPage } from './pages/Overlay'
import { CrosshairPage } from './pages/Crosshair'
import { GammaPage } from './pages/Gamma'
import { GamesPage } from './pages/Games'
import { LibraryPage } from './pages/Library'
import { SettingsPage } from './pages/Settings'
import { MicrophonePage } from './pages/Microphone' // mic: route
import { ToolsPage } from './pages/Tools' // tools: import
import { DoctorPage } from './pages/Doctor' // doctor: import
// sounds: begin
import { SoundsPage } from './pages/Sounds'
// sounds: end
// sessions: begin
import { SessionsPage } from './pages/Sessions'
// sessions: end

function Page(): ReactNode {
  const { page } = useApp()
  switch (page) {
    case 'dashboard':
      return <Dashboard />
    case 'bypass':
      return <BypassPage />
    case 'boost':
      return <BoostPage />
    case 'network':
      return <NetworkPage />
    case 'overlay':
      return <OverlayPage />
    case 'crosshair':
      return <CrosshairPage />
    case 'gamma':
      return <GammaPage />
    case 'games':
      return <GamesPage />
    case 'library':
      return <LibraryPage />
    case 'microphone': // mic: route
      return <MicrophonePage />
    case 'settings':
      return <SettingsPage />
    // tools: begin
    case 'tools':
      return <ToolsPage />
    // tools: end
    // sounds: begin
    case 'sounds':
      return <SoundsPage />
    // sounds: end
    // doctor: begin
    case 'doctor':
      return <DoctorPage />
    // doctor: end
    // sessions: begin
    case 'sessions':
      return <SessionsPage />
    // sessions: end
  }
}

function App(): ReactNode {
  const { page } = useApp()
  return (
    <div className="shell">
      <a
        className="skip-link"
        href="#main"
        onClick={(e) => {
          e.preventDefault()
          document.getElementById('main')?.focus()
        }}
      >
        Skip to the page
      </a>
      <TitleBar />
      <div className="body">
        <Sidebar />
        <main className="content" id="main" tabIndex={-1} key={page}>
          <Page />
        </main>
      </div>
      <Toasts />
      <TourHost /> {/* guide: the tour */}
      <CommandPalette /> {/* friendly: quick find (Ctrl+K) */}
    </div>
  )
}

installEditShortcuts(window)

const root = document.getElementById('root')
if (!root) throw new Error('#root missing')
createRoot(root).render(
  <StrictMode>
    <AppProvider>
      {(ready) =>
        ready ? (
          <App />
        ) : (
          <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}>
            <Spinner label="Loading" />
          </div>
        )
      }
    </AppProvider>
  </StrictMode>
)
