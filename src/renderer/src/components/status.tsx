import type { ReactNode } from 'react'
import type { BypassStatus, HelperStatus } from '../../../shared/types'
import { Badge } from './ui'

export function BypassBadge({ s }: { s: BypassStatus }): ReactNode {
  switch (s.state) {
    case 'running':
      return (
        <Badge tone="ok" live>
          Running
        </Badge>
      )
    case 'external':
      return <Badge tone="accent">Running outside the app</Badge>
    case 'starting':
      return <Badge tone="warn">Starting</Badge>
    case 'stopping':
      return <Badge tone="warn">Stopping</Badge>
    case 'error':
      return <Badge tone="danger">Error</Badge>
    case 'stopped':
      return <Badge>Off</Badge>
  }
}

export function helperLabel(h: HelperStatus): string {
  switch (h.state) {
    case 'safe-mode':
      return 'Safe mode'
    case 'not-installed':
      return 'Not set up'
    case 'installed':
      return 'Ready (not running)'
    case 'starting':
      return 'Starting'
    case 'connected':
      return 'Connected'
    case 'error':
      return 'Error'
  }
}

export function HelperBadge({ h }: { h: HelperStatus }): ReactNode {
  const tone = h.state === 'connected' ? 'ok' : h.state === 'error' ? 'danger' : h.state === 'not-installed' ? 'warn' : h.state === 'safe-mode' ? 'accent' : 'default'
  return (
    <Badge tone={tone} live={h.state === 'connected'}>
      {helperLabel(h)}
    </Badge>
  )
}
