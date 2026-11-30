import { useState, type ReactNode } from 'react'
import { CircleHelp, X } from 'lucide-react'
import { AUDIO_TAB_LABELS, AUDIO_TABS, type AudioTab } from '../../../../shared/audio-hub'
import { invoke } from '../../api'
import { Button, Notice, PageHead, Segmented, Spinner } from '../../components/ui'
import { useApp } from '../../state'
import { MicPanel, MicSystemNotice, useMicSnapshot } from '../Microphone'
import '../Microphone.css'
import { Soundboard } from '../Sounds/Soundboard'
import { SoundpadPanel } from '../Sounds/SoundpadPanel'
import { useSounds } from '../Sounds/useSounds'
import '../Sounds/sounds.css'
import './audio.css'
import { AudioGuide, guideDismissed, showGuideAgain } from './AudioGuide'
import { AudioStrip } from './AudioStrip'
import { HotkeysTab } from './Hotkeys'
import { GamePresetsCard, TestMicCard } from './MicTools'
import { MixerTab } from './MixerTab' // mixer
import { RoutingTab } from './Routing'

/**
 * Audio: your microphone and your soundboard in one place. The microphone engine (micboost) and the
 * sound player keep their own files and their own processes; this page is the one place that shows
 * both and the routing between them.
 */
export function AudioPage(): ReactNode {
  const { run, audioTab, setAudioTab } = useApp()
  const mic = useMicSnapshot()
  const sounds = useSounds()
  const [hideGuide, setHideGuide] = useState(guideDismissed())
  const [soundpad, setSoundpad] = useState(false)

  if (mic.loadError) {
    return (
      <div className="page">
        <PageHead title="Audio" />
        <Notice tone="danger" title="The Audio page could not load">
          {mic.loadError}
        </Notice>
      </div>
    )
  }
  if (!mic.snap || !sounds.snap) {
    return (
      <div className="page">
        <PageHead title="Audio" />
        {sounds.loadError ? (
          <Notice tone="danger" title="The soundboard could not load">
            {sounds.loadError}
          </Notice>
        ) : (
          <Spinner label="Loading audio" />
        )}
      </div>
    )
  }
  const snap = mic.snap
  const ss = sounds.snap

  return (
    <div className="page">
      <PageHead
        title="Audio"
        sub="Your microphone and your soundboard in one place: clean up your voice, play sounds into the call, and see where everything goes."
        actions={
          hideGuide ? (
            <Button
              size="small"
              variant="ghost"
              icon={CircleHelp}
              onClick={() => {
                showGuideAgain()
                setHideGuide(false)
              }}
            >
              How this works
            </Button>
          ) : undefined
        }
      />

      <AudioStrip mic={snap} sounds={ss} run={run} />
      <MicSystemNotice snap={snap} run={run} />

      {!hideGuide && (
        <div style={{ marginBottom: 16 }}>
          <AudioGuide run={run} onDismissed={() => setHideGuide(true)} />
        </div>
      )}

      {ss.loadError && (
        <div style={{ marginBottom: 16 }}>
          <Notice tone="danger" title="sounds.json could not be read">
            {ss.loadError} It was not changed. Until you choose below, nothing about sounds can be saved.
            <div style={{ marginTop: 8 }}>
              <Button size="small" variant="danger" onClick={() => void run('Start fresh', () => invoke('sounds:resetBroken')).then((s) => s && sounds.setSnap(s))}>
                Keep a copy and start fresh
              </Button>
            </div>
          </Notice>
        </div>
      )}
      {sounds.problems.map((p) => (
        <div key={p.id} style={{ marginBottom: 12 }}>
          <Notice tone="danger" title="A sound action failed in the background">
            {p.message}
            <div style={{ marginTop: 6 }}>
              <Button size="small" variant="ghost" icon={X} onClick={() => sounds.dismissProblem(p.id)}>
                Dismiss
              </Button>
            </div>
          </Notice>
        </div>
      ))}
      {ss.safeMode && (
        <div style={{ marginBottom: 16 }}>
          <Notice tone="info" title="Safe mode">
            Hotkeys are not registered and Soundpad is not contacted. Sounds still play on the devices you choose.
          </Notice>
        </div>
      )}

      <div className="audio-tabs">
        <Segmented<AudioTab> label="Audio sections" value={audioTab} onChange={setAudioTab} options={AUDIO_TABS.map((t) => ({ value: t, label: AUDIO_TAB_LABELS[t] }))} />
      </div>

      {audioTab === 'microphone' && (
        <div className="stack" style={{ gap: 16 }}>
          <MicPanel snap={snap} run={run} />
          <div className="grid cols-2">
            <TestMicCard snap={snap} run={run} />
            <GamePresetsCard snap={snap} run={run} />
          </div>
        </div>
      )}
      {audioTab === 'soundboard' && (
        <div className="stack" style={{ gap: 16 }}>
          <p className="small muted" style={{ margin: 0 }}>
            Sounds play on your microphone cable, so the call hears them together with your voice, and on your headphones, so you hear them too. Each sound can go to both, to
            you only, or to the call only. Your sounds are your own files; nothing is downloaded or searched for.
          </p>
          <Segmented<'board' | 'soundpad'>
            label="Soundboard sections"
            value={soundpad ? 'soundpad' : 'board'}
            onChange={(v) => setSoundpad(v === 'soundpad')}
            options={[
              { value: 'board', label: 'Your sounds' },
              { value: 'soundpad', label: 'Soundpad bridge' }
            ]}
          />
          {soundpad ? <SoundpadPanel run={run} /> : <Soundboard snap={ss} onSnapshot={sounds.setSnap} run={run} />}
        </div>
      )}
      {audioTab === 'mixer' && <MixerTab run={run} />}
      {audioTab === 'routing' && <RoutingTab mic={snap} sounds={ss} onSounds={sounds.setSnap} run={run} />}
      {audioTab === 'hotkeys' && <HotkeysTab sounds={ss} onSounds={sounds.setSnap} run={run} />}
    </div>
  )
}
