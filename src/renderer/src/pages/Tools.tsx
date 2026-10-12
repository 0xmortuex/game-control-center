import { useState, type ReactNode } from 'react'
import { PageHead, Segmented } from '../components/ui'
import { CleanerTool } from './ToolsCleaner'
import { LaunchersCard } from './ToolsLaunchers'
import { MemoryTool } from './ToolsMemory'
import { SpaceTool } from './ToolsSpace'
import './tools.css'

type Tab = 'cleaner' | 'space' | 'memory'

const TABS: { value: Tab; label: string }[] = [
  { value: 'cleaner', label: 'Disk cleaner' },
  { value: 'space', label: 'Space viewer' },
  { value: 'memory', label: 'Memory' }
]

export function ToolsPage(): ReactNode {
  const [tab, setTab] = useState<Tab>('cleaner')
  return (
    <div className="page">
      <PageHead
        title="Tools"
        sub="Clean junk files, see what fills a drive, and look at memory. Everything here only reads until you click an action and confirm it."
        actions={<Segmented label="Tool" value={tab} options={TABS} onChange={setTab} />}
      />
      <div className="stack">
        <div hidden={tab !== 'cleaner'}>
          <CleanerTool />
        </div>
        <div hidden={tab !== 'space'}>
          <SpaceTool />
        </div>
        <div hidden={tab !== 'memory'}>
          <MemoryTool active={tab === 'memory'} />
        </div>
        <LaunchersCard />
      </div>
    </div>
  )
}
