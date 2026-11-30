import { useState, type ReactNode } from 'react'
import { CircleHelp, X } from 'lucide-react'
import { AUDIO_TABS, type AudioTab } from '../../../../shared/audio-hub'
import { invoke } from '../../api'
import { Button, Notice, PageHead, Segmented, Spinner } from '../../components/ui'
import { useApp } from '../../state'
import { useT } from '../../i18n'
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
  const t = useT()
  const mic = useMicSnapshot()
  const sounds = useSounds()
  const [hideGuide, setHideGuide] = useState(guideDismissed())
  const [soundpad, setSoundpad] = useState(false)

  if (mic.loadError) {
    return (
      <div className="page">
        <PageHead title={t('audio.page.title')} />
        <Notice tone="danger" title={t('audio.page.loadError')}>
          {mic.loadError}
        </Notice>
      </div>
    )
  }
  if (!mic.snap || !sounds.snap) {
    return (
      <div className="page">
        <PageHead title={t('audio.page.title')} />
        {sounds.loadError ? (
          <Notice tone="danger" title={t('audio.page.soundsLoadError')}>
            {sounds.loadError}
          </Notice>
        ) : (
          <Spinner label={t('audio.page.loading')} />
        )}
      </div>
    )
  }
  const snap = mic.snap
  const ss = sounds.snap

  return (
    <div className="page">
      <PageHead
        title={t('audio.page.title')}
        sub={t('audio.page.sub')}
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
              {t('audio.page.howItWorks')}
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
          <Notice tone="danger" title={t('audio.page.soundsFileError')}>
            {t('audio.page.soundsFileErrorBody', { error: ss.loadError })}
            <div style={{ marginTop: 8 }}>
              <Button size="small" variant="danger" onClick={() => void run(t('audio.page.startFreshRun'), () => invoke('sounds:resetBroken')).then((s) => s && sounds.setSnap(s))}>
                {t('audio.page.startFresh')}
              </Button>
            </div>
          </Notice>
        </div>
      )}
      {sounds.problems.map((p) => (
        <div key={p.id} style={{ marginBottom: 12 }}>
          <Notice tone="danger" title={t('audio.page.problemTitle')}>
            {p.message}
            <div style={{ marginTop: 6 }}>
              <Button size="small" variant="ghost" icon={X} onClick={() => sounds.dismissProblem(p.id)}>
                {t('common.dismiss')}
              </Button>
            </div>
          </Notice>
        </div>
      ))}
      {ss.safeMode && (
        <div style={{ marginBottom: 16 }}>
          <Notice tone="info" title={t('audio.page.safeMode')}>
            {t('audio.page.safeModeBody')}
          </Notice>
        </div>
      )}

      <div className="audio-tabs">
        <Segmented<AudioTab> label={t('audio.page.sections')} value={audioTab} onChange={setAudioTab} options={AUDIO_TABS.map((id) => ({ value: id, label: t(`audio.tab.${id}`) }))} />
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
            {t('audio.page.soundboardIntro')}
          </p>
          <Segmented<'board' | 'soundpad'>
            label={t('audio.page.soundboardSections')}
            value={soundpad ? 'soundpad' : 'board'}
            onChange={(v) => setSoundpad(v === 'soundpad')}
            options={[
              { value: 'board', label: t('audio.page.yourSounds') },
              { value: 'soundpad', label: t('audio.page.soundpadBridge') }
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
