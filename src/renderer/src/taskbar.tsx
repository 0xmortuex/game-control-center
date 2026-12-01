/** battery: the bar on the Windows taskbar. It only listens for what to draw (and asks once for the language); it never changes anything. */
import { StrictMode, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Headphones, Mouse, Zap } from 'lucide-react'
import './taskbar.css'
import { TASKBAR_ITEM_WIDTH, type TaskbarPayload } from '../../shared/battery'
import { on } from './api'
import { I18nProvider, useI18n } from './i18n'

function TaskbarApp(): ReactNode {
  const [payload, setPayload] = useState<TaskbarPayload | null>(null)
  const { t, fmt } = useI18n()
  useEffect(() => on('battery:taskbar', setPayload), [])
  useEffect(() => {
    document.title = t('taskbar.title')
  }, [t])
  if (!payload) return null
  return (
    <div className={`tb-bar ${payload.light ? 'light' : ''}`}>
      {payload.items.map((item) => {
        const Icon = item.kind === 'headset' ? Headphones : Mouse
        const level = fmt.percent(item.percent)
        const name = t(item.kind === 'headset' ? 'taskbar.headset' : 'taskbar.mouse')
        return (
          <div
            key={item.id}
            className={`tb-item ${item.dim ? 'dim' : ''} ${item.low ? 'low' : ''}`}
            style={{ width: TASKBAR_ITEM_WIDTH }}
            aria-label={item.charging ? `${name}: ${level}, ${t('taskbar.charging')}` : `${name}: ${level}`}
          >
            <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
            <span className="tb-level" aria-hidden="true">
              {level}
            </span>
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
    <I18nProvider pushed>
      <TaskbarApp />
    </I18nProvider>
  </StrictMode>
)
