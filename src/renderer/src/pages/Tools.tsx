import { useState, type ReactNode } from 'react'
import { PageHead, Segmented } from '../components/ui'
import { CleanerTool } from './ToolsCleaner'
import { LaunchersCard } from './ToolsLaunchers'
import { MemoryTool } from './ToolsMemory'
import { SpaceTool } from './ToolsSpace'
import { StartupTool } from './ToolsStartup' // extras
import { SafeRunTool } from './ToolsSafeRun' // saferun
import { useT } from '../i18n'
import './tools.css'

type Tab = 'cleaner' | 'space' | 'memory' | 'startup' | 'saferun' // extras: 'startup'; saferun

const TABS: readonly Tab[] = ['cleaner', 'space', 'memory', 'startup', 'saferun'] // extras: 'startup'; saferun

export function ToolsPage(): ReactNode {
  const t = useT()
  const [tab, setTab] = useState<Tab>('cleaner')
  return (
    <div className="page">
      <PageHead
        title={t('tools.title')}
        sub={t('tools.sub')}
        actions={<Segmented label={t('tools.tabLabel')} value={tab} options={TABS.map((value) => ({ value, label: t(`tools.tab.${value}`) }))} onChange={setTab} />}
      />
      <div className="stack">
        <div hidden={tab !== 'cleaner'}>
          <CleanerTool />
        </div>
        <div hidden={tab !== 'space'}>
          <SpaceTool onOpenCleaner={() => setTab('cleaner')} /> {/* storagechat */}
        </div>
        <div hidden={tab !== 'memory'}>
          <MemoryTool active={tab === 'memory'} />
        </div>
        {/* extras: begin */}
        <div hidden={tab !== 'startup'}>
          <StartupTool active={tab === 'startup'} />
        </div>
        {/* extras: end */}
        {/* saferun: begin */}
        <div hidden={tab !== 'saferun'}>
          <SafeRunTool active={tab === 'saferun'} />
        </div>
        {/* saferun: end */}
        <LaunchersCard />
      </div>
    </div>
  )
}
