import { useEffect, useState, type ReactNode } from 'react'
import { Activity } from 'lucide-react'
import type { NetqSnapshot } from '../../../../shared/netq'
import { errorMessage, invoke } from '../../api'
import { Card, Notice, SwitchRow } from '../../components/ui'
import { useApp } from '../../state'

/** The "monitor while a game runs" switch, also on the Settings page. Reading this does not start any measuring. */
export function NetqSettingsCard(): ReactNode {
  const { run } = useApp()
  const [snapshot, setSnapshot] = useState<NetqSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    invoke('netq:get').then(
      (s) => alive && setSnapshot(s),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    return () => {
      alive = false
    }
  }, [])
  return (
    <Card title="Network quality" icon={Activity}>
      <div className="stack">
        {error && <Notice tone="danger">{error}</Notice>}
        <SwitchRow
          title="Monitor while a game runs"
          desc="While one of your games runs, measure the targets from the Network page (and that game's servers) every 2 seconds in the background. Nothing is measured otherwise, and never at startup."
          checked={snapshot?.file.settings.monitorWhileGame ?? false}
          disabled={snapshot === null}
          onChange={(v) => void run('Save setting', () => invoke('netq:settings', { monitorWhileGame: v })).then((s) => s && setSnapshot(s))}
        />
      </div>
    </Card>
  )
}
