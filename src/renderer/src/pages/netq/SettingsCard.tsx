import { useEffect, useState, type ReactNode } from 'react'
import { Activity } from 'lucide-react'
import type { NetqSnapshot } from '../../../../shared/netq'
import { errorMessage, invoke } from '../../api'
import { Card, Notice, SwitchRow } from '../../components/ui'
import { useApp } from '../../state'
import { useT } from '../../i18n'

/** The "monitor while a game runs" switch, also on the Settings page. Reading this does not start any measuring. */
export function NetqSettingsCard(): ReactNode {
  const { run } = useApp()
  const t = useT()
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
    <Card title={t('network.settings.title')} icon={Activity}>
      <div className="stack">
        {error && <Notice tone="danger">{error}</Notice>}
        <SwitchRow
          title={t('network.settings.monitor')}
          desc={t('network.settings.monitorDesc')}
          checked={snapshot?.file.settings.monitorWhileGame ?? false}
          disabled={snapshot === null}
          onChange={(v) => void run(t('network.settings.save'), () => invoke('netq:settings', { monitorWhileGame: v })).then((s) => s && setSnapshot(s))}
        />
      </div>
    </Card>
  )
}
