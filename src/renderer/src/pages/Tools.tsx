import { useState, type ReactNode } from 'react'
import { PageHead, Segmented } from '../components/ui'
import { CleanerTool } from './ToolsCleaner'
import { LaunchersCard } from './ToolsLaunchers'
import { MemoryTool } from './ToolsMemory'
import { SpaceTool } from './ToolsSpace'
import { StartupTool } from './ToolsStartup' // extras
import { SafeRunTool } from './ToolsSafeRun' // saferun
import './tools.css'

type Tab = 'cleaner' | 'space' | 'memory' | 'startup' | 'saferun' // extras: 'startup'; saferun

const TABS: { value: Tab; label: string }[] = [
  { value: 'cleaner', label: 'Disk cleaner' },
  { value: 'space', label: 'Space viewer' },
  { value: 'memory', label: 'Memory' },
  { value: 'startup', label: 'Startup' }, // extras
  { value: 'saferun', label: 'Safe Run' } // saferun
]

export function ToolsPage(): ReactNode {
  const [tab, setTab] = useState<Tab>('cleaner')
  return (
    <div className="page">
      <PageHead
        title="Tools"
        sub="Clean junk files, see what fills a drive, look at memory and choose what starts with Windows, or try an unknown file in Windows Sandbox. Everything here only reads until you click an action and confirm it."
        actions={<Segmented label="Tool" value={tab} options={TABS} onChange={setTab} />}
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
