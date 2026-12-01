/** Overlay window: only listens for metrics/settings/language (pushed by the main process); it never changes anything. */
import { StrictMode, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import './overlay.css'
import type { AppData } from '../../shared/schemas'
import type { OverlayMetrics } from '../../shared/types'
import { on } from './api'
import { I18nProvider } from './i18n'
import { OverlayCard } from './overlay-view'

function OverlayApp(): ReactNode {
  const [settings, setSettings] = useState<AppData['settings']['overlay'] | null>(null)
  const [metrics, setMetrics] = useState<OverlayMetrics | null>(null)
  useEffect(() => {
    const offs = [on('overlay:settings', setSettings), on('overlay:metrics', setMetrics)]
    return () => offs.forEach((o) => o())
  }, [])
  if (!settings) return null
  return <OverlayCard settings={settings} metrics={metrics} now={metrics?.at ?? Date.now()} />
}

const root = document.getElementById('root')
if (!root) throw new Error('#root missing')
createRoot(root).render(
  <StrictMode>
    <I18nProvider pushed>
      <OverlayApp />
    </I18nProvider>
  </StrictMode>
)
