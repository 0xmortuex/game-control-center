/** battery: the bar on the Windows taskbar. It only listens for what to draw; it never sends anything. */
import { StrictMode, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Headphones, Mouse, Zap } from 'lucide-react'
import './taskbar.css'
import { TASKBAR_ITEM_WIDTH, type TaskbarPayload } from '../../shared/battery'
import { on } from './api'

function TaskbarApp(): ReactNode {
  const [payload, setPayload] = useState<TaskbarPayload | null>(null)
  useEffect(() => on('battery:taskbar', setPayload), [])
  if (!payload) return null
  return (
    <div className={`tb-bar ${payload.light ? 'light' : ''}`}>
      {payload.items.map((item) => {
        const Icon = item.kind === 'headset' ? Headphones : Mouse
        return (
          <div key={item.id} className={`tb-item ${item.dim ? 'dim' : ''} ${item.low ? 'low' : ''}`} style={{ width: TASKBAR_ITEM_WIDTH }}>
            <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
            <span className="tb-level">{item.percent}%</span>
            {item.charging && <Zap className="tb-zap" size={11} strokeWidth={2.5} aria-hidden="true" />}
          </div>
        )
      })}
    </div>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('#root missing')
createRoot(root).render(
  <StrictMode>
    <TaskbarApp />
  </StrictMode>
)
