/**
 * The crosshair window's page. It only listens for the design to draw; it never sends anything.
 * Everything is measured in physical pixels so the centre pixel lands on the display's centre.
 */
import { StrictMode, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import './crosshair.css'
import type { CrosshairSpec } from '../../shared/schemas'
import { on } from './api'
import { CrosshairSvg } from './components/CrosshairSvg'

function measure(): { w: number; h: number; unit: number } {
  const dpr = window.devicePixelRatio || 1
  return { w: Math.max(2, Math.round(window.innerWidth * dpr)), h: Math.max(2, Math.round(window.innerHeight * dpr)), unit: 1 / dpr }
}

function CrosshairApp(): ReactNode {
  const [spec, setSpec] = useState<CrosshairSpec | null>(null)
  const [m, setM] = useState(measure)
  useEffect(() => {
    const off = on('crosshair:spec', (p) => setSpec(p.spec))
    const onResize = (): void => setM(measure())
    window.addEventListener('resize', onResize)
    return () => {
      off()
      window.removeEventListener('resize', onResize)
    }
  }, [])
  if (!spec) return null
  return <CrosshairSvg spec={spec} viewW={m.w} viewH={m.h} unit={m.unit} />
}

const root = document.getElementById('root')
if (!root) throw new Error('#root missing')
createRoot(root).render(
  <StrictMode>
    <CrosshairApp />
  </StrictMode>
)
