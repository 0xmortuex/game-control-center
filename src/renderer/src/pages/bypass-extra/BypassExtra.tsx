import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { ZapretOverview } from '../../../../shared/zapret'
import { invoke } from '../../api'
import { useApp } from '../../state'
import { useT } from '../../i18n'
import { Notice, Segmented } from '../../components/ui'
import { Term } from '../../components/Term'
import { Autostart } from './Autostart'
import { Hostlists } from './Hostlists'
import { OtherStarters } from './OtherStarters'
import { ZapretFiles } from './ZapretFiles'

type Section = 'files' | 'hostlists' | 'autostart' | 'others'

/** A translated sentence with one marked spot ("\u0001") where an element (a glossary term) goes. */
function around(text: string, node: ReactNode): ReactNode {
  const [before, after = ''] = text.split('\u0001')
  return (
    <>
      {before}
      {node}
      {after}
    </>
  )
}

/** The self-contained Zapret sections of the Bypass page (own folder, hostlists, sign-in start, other starters). */
export function BypassExtra({ onOverview }: { onOverview?: (o: ZapretOverview) => void } = {}): ReactNode {
  const { run } = useApp()
  const t = useT()
  const [section, setSection] = useState<Section>('files')
  const [overview, setOverview] = useState<ZapretOverview | null>(null)

  const reload = useCallback(async (): Promise<void> => {
    const o = await run(t('bypass.extra.readStatus'), () => invoke('zapret:overview'))
    if (o) {
      setOverview(o)
      onOverview?.(o)
    }
  }, [run, onOverview, t])

  useEffect(() => {
    void reload()
  }, [reload])

  return (
    <section aria-label={t('bypass.extra.title')} style={{ marginTop: 24 }}>
      <h2 style={{ margin: '0 0 4px' }}>{t('bypass.extra.title')}</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        {around(t('bypass.extra.intro', { hostlists: '\u0001' }), <Term id="hostlist">{t('bypass.extra.introHostlists')}</Term>)}
      </p>
      <Notice tone="warn" title={t('bypass.extra.oneToolTitle')}>
        {around(t('bypass.extra.oneToolText', { windivert: '\u0001' }), <Term id="windivert" />)}
      </Notice>
      <div style={{ margin: '12px 0' }}>
        <Segmented
          label={t('bypass.extra.sections')}
          value={section}
          onChange={setSection}
          options={[
            { value: 'files', label: t('bypass.extra.files') },
            { value: 'hostlists', label: t('bypass.extra.hostlists') },
            { value: 'autostart', label: t('bypass.extra.autostart') },
            { value: 'others', label: t('bypass.extra.others') }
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
