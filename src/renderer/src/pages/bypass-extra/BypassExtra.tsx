import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { ZapretOverview } from '../../../../shared/zapret'
import { invoke } from '../../api'
import { useApp } from '../../state'
import { Notice, Segmented } from '../../components/ui'
import { Term } from '../../components/Term'
import { Autostart } from './Autostart'
import { Hostlists } from './Hostlists'
import { OtherStarters } from './OtherStarters'
import { ZapretFiles } from './ZapretFiles'

type Section = 'files' | 'hostlists' | 'autostart' | 'others'

/** The self-contained Zapret sections of the Bypass page (own folder, hostlists, sign-in start, other starters). */
export function BypassExtra({ onOverview }: { onOverview?: (o: ZapretOverview) => void } = {}): ReactNode {
  const { run } = useApp()
  const [section, setSection] = useState<Section>('files')
  const [overview, setOverview] = useState<ZapretOverview | null>(null)

  const reload = useCallback(async (): Promise<void> => {
    const o = await run('Read Zapret status', () => invoke('zapret:overview'))
    if (o) {
      setOverview(o)
      onOverview?.(o)
    }
  }, [run, onOverview])

  useEffect(() => {
    void reload()
  }, [reload])

  return (
    <section aria-label="Zapret in the app" style={{ marginTop: 24 }}>
      <h2 style={{ margin: '0 0 4px' }}>Zapret in the app</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        Keep winws, its <Term id="hostlist">hostlists</Term> and its sign-in start inside this app instead of a separate folder and scheduled tasks.
      </p>
      <Notice tone="warn" title="Only one packet tool at a time">
        winws, GoodbyeDPI and other packet tools share the <Term id="windivert" /> driver and conflict if they run together. The app starts only one winws and tells you when another one is already running.
      </Notice>
      <div style={{ margin: '12px 0' }}>
        <Segmented
          label="Zapret sections"
          value={section}
          onChange={setSection}
          options={[
            { value: 'files', label: 'Zapret files' },
            { value: 'hostlists', label: 'Hostlists' },
            { value: 'autostart', label: 'Start at sign-in' },
            { value: 'others', label: 'Other starters' }
          ]}
        />
      </div>
      {section === 'files' && <ZapretFiles overview={overview} reload={reload} />}
      {section === 'hostlists' && <Hostlists />}
      {section === 'autostart' && <Autostart overview={overview} reload={reload} />}
      {section === 'others' && <OtherStarters overview={overview} />}
    </section>
  )
}
