import { useState, type ReactNode } from 'react'
import { Square, X } from 'lucide-react'
import { invoke } from '../../api'
import { useApp } from '../../state'
import { Badge, Button, Card, Notice, PageHead, Segmented, Spinner } from '../../components/ui'
import './sounds.css'
import { Outputs } from './Outputs'
import { Soundboard } from './Soundboard'
import { SoundpadPanel } from './SoundpadPanel'
import { useSounds } from './useSounds'

type Tab = 'board' | 'outputs' | 'soundpad'

export function SoundsPage(): ReactNode {
  const { run } = useApp()
  const { snap, setSnap, loadError, problems, dismissProblem } = useSounds()
  const [tab, setTab] = useState<Tab>('board')

  if (loadError) {
    return (
      <div className="page">
        <PageHead title="Sounds" />
        <Notice tone="danger" title="The Sounds page could not load">
          {loadError}
        </Notice>
      </div>
    )
  }
  if (!snap) {
    return (
      <div className="page">
        <PageHead title="Sounds" />
        <Spinner label="Loading sounds" />
      </div>
    )
  }

  return (
    <div className="page">
      <PageHead
        title="Sounds"
        sub="A soundboard that plays into your virtual microphone cable and your headphones at once, with global hotkeys, plus a bridge to Soundpad."
        actions={
          <>
            {snap.playing.length > 0 && <Badge tone="ok" live>Playing {snap.playing.length}</Badge>}
            <Button icon={Square} onClick={() => void run('Stop all', () => invoke('sounds:stop', null))}>
              Stop all
            </Button>
          </>
        }
      />

      {snap.loadError && (
        <div style={{ marginBottom: 16 }}>
          <Notice tone="danger" title="sounds.json could not be read">
            {snap.loadError} It was not changed. Until you choose below, nothing on this page can be saved.
            <div style={{ marginTop: 8 }}>
              <Button size="small" variant="danger" onClick={() => void run('Start fresh', () => invoke('sounds:resetBroken')).then((s) => s && setSnap(s))}>
                Keep a copy and start fresh
              </Button>
            </div>
          </Notice>
        </div>
      )}
      {problems.map((p) => (
        <div key={p.id} style={{ marginBottom: 12 }}>
          <Notice tone="danger" title="A sound action failed in the background">
            {p.message}
            <div style={{ marginTop: 6 }}>
              <Button size="small" variant="ghost" icon={X} onClick={() => dismissProblem(p.id)}>
                Dismiss
              </Button>
            </div>
          </Notice>
        </div>
      ))}
      {snap.safeMode && (
        <div style={{ marginBottom: 16 }}>
          <Notice tone="info" title="Safe mode">
            Hotkeys are not registered and Soundpad is not contacted. Sounds still play on the devices you choose.
          </Notice>
        </div>
      )}

      <div style={{ marginBottom: 16 }}>
        <Segmented<Tab>
          label="Sounds sections"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'board', label: 'Soundboard' },
            { value: 'outputs', label: 'Outputs and hotkeys' },
            { value: 'soundpad', label: 'Soundpad' }
          ]}
        />
      </div>

      {tab === 'board' && <Soundboard snap={snap} onSnapshot={setSnap} run={run} />}
      {tab === 'outputs' && <Outputs snap={snap} onSnapshot={setSnap} run={run} />}
      {tab === 'soundpad' && <SoundpadPanel run={run} />}

      <div style={{ marginTop: 20 }}>
        <Card title="What this page does and does not do">
          <ul className="small muted" style={{ margin: 0, paddingLeft: 18 }}>
            <li>Sounds are your own files. The app does not ship, download or search for sound clips.</li>
            <li>Playing into your voice needs the virtual cable device (for example VB-Audio Virtual Cable) to be installed; the app does not install it.</li>
            <li>Sounds are kept by reference (the file stays where it is) unless you choose to copy them into the app&apos;s data folder.</li>
            <li>It only plays sounds. It does not touch your microphone.</li>
          </ul>
        </Card>
      </div>
    </div>
  )
}
