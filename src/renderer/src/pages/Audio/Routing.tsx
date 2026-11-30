import type { ReactNode } from 'react'
import { ArrowRight, Cable, Headphones, Mic, RefreshCw } from 'lucide-react'
import { compareCablePaths } from '../../../../shared/audio-hub'
import { hasVirtualCable, splitOutputsForMic, type MicSettingsPatch, type MicSnapshot } from '../../../../shared/mic'
import { findCableDevice, resolveOutput } from '../../../../shared/sound-devices'
import type { SoundsSnapshot } from '../../../../shared/sounds'
import { invoke } from '../../api'
import { useT } from '../../i18n'
import { AsyncButton, Badge, Card, Notice, SwitchRow } from '../../components/ui'
import { DependencyCard } from '../../components/DependencyCard' // deps
import { DevicePicker } from '../Microphone'
import { keep, rich } from './rich'
import { CABLE_MIC_NAME } from './AudioGuide'
import { DuckingCard, MasterCard, SoundOutputs, useOutputDevices, useSoundSettings } from '../Sounds/Outputs'

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

/**
 * Routing and devices: one picture of where your voice and your sounds go. The two features keep
 * their own settings (mic.json and sounds.json); this view reads and writes them through the
 * channels they already have.
 */
export function RoutingTab({ mic, sounds, onSounds, run }: { mic: MicSnapshot; sounds: SoundsSnapshot; onSounds: (s: SoundsSnapshot) => void; run: Run }): ReactNode {
  const t = useT()
  const { status, settings } = mic
  const { outputs, error, refresh } = useOutputDevices()
  const save = useSoundSettings(onSounds, run)
  const devices = outputs?.devices ?? null
  const micDevices = status.devices
  const s = sounds.file.settings

  const cableForSounds = devices === null ? null : findCableDevice(devices)
  const cableDetected = (micDevices !== null && hasVirtualCable(micDevices.outputs)) || cableForSounds !== null
  const cableUnknown = micDevices === null && devices === null
  const soundsCable = devices === null || !s.cable.enabled ? null : resolveOutput('cable', { deviceId: s.cable.deviceId, deviceLabel: s.cable.deviceLabel }, devices, t)
  const path = compareCablePaths(settings.output_name, soundsCable && soundsCable.ok ? soundsCable.label : null, t)
  const setMic = (patch: MicSettingsPatch): void => {
    void run(t('audio.routing.micRun'), () => invoke('mic:set', patch))
  }
  const busy = status.phase === 'starting' || status.phase === 'restarting' || status.phase === 'stopping'
  const sendTo = splitOutputsForMic(settings.input_name, micDevices?.outputs ?? [])

  return (
    <div className="stack" style={{ gap: 16 }}>
      <Card
        title={t('audio.routing.title')}
        icon={Cable}
        actions={
          cableUnknown ? (
            <Badge>{t('audio.routing.looking')}</Badge>
          ) : cableDetected ? (
            <Badge tone="ok">{t('audio.routing.found')}</Badge>
          ) : (
            <Badge tone="warn">{t('audio.routing.notFound')}</Badge>
          )
        }
      >
        <ol className="audio-flow">
          <li>
            <span className="audio-step" aria-hidden="true">
              <Mic size={14} />
            </span>
            <span>
              {rich(t(status.running ? 'audio.routing.flow.micRunning' : 'audio.routing.flow.micStopped', { ...keep('label'), device: settings.input_name ?? t('audio.routing.defaultMic') }), {
                label: <strong>{t('audio.routing.yourMic')}</strong>
              })}
            </span>
          </li>
          <li>
            <span className="audio-step" aria-hidden="true">
              <ArrowRight size={14} />
            </span>
            <span>
              {rich(t('audio.routing.flow.engine', keep('label', 'device')), {
                label: <strong>{t('audio.routing.engine')}</strong>,
                device: <span className="mono">{settings.output_name ?? t('audio.routing.engineDefault')}</span>
              })}
            </span>
          </li>
          <li>
            <span className="audio-step" aria-hidden="true">
              <ArrowRight size={14} />
            </span>
            <span>
              {!s.cable.enabled
                ? rich(t('audio.routing.flow.soundsOff', keep('label')), { label: <strong>{t('audio.routing.soundboard')}</strong> })
                : rich(t('audio.routing.flow.soundsOn', keep('label', 'device')), {
                    label: <strong>{t('audio.routing.soundboard')}</strong>,
                    device: <span className="mono">{soundsCable && soundsCable.ok ? soundsCable.label : t('audio.routing.cableNotYet')}</span>
                  })}
            </span>
          </li>
          <li>
            <span className="audio-step" aria-hidden="true">
              <Headphones size={14} />
            </span>
            <span>
              {rich(t(s.headphones.enabled ? 'audio.routing.flow.call' : 'audio.routing.flow.callOff', keep('call', 'device', 'you')), {
                call: <strong>{t('audio.routing.theCall')}</strong>,
                device: <span className="mono">{CABLE_MIC_NAME}</span>,
                you: <strong>{t('audio.routing.you')}</strong>
              })}
            </span>
          </li>
        </ol>
        <div style={{ marginTop: 12 }}>
          <Notice tone={path.kind === 'same' ? 'ok' : path.kind === 'different' ? 'warn' : 'info'} title={path.kind === 'same' ? t('audio.routing.same') : path.kind === 'different' ? t('audio.routing.different') : t('audio.routing.note')}>
            {path.message}
          </Notice>
        </div>
        {!cableUnknown && !cableDetected && (
          <div style={{ marginTop: 12 }}>
            <Notice tone="warn" title={t('audio.routing.noCableTitle')}>
              {t('audio.routing.noCableBody')}
            </Notice>
            <DependencyCard id="vbcable" /> {/* deps */}
          </div>
        )}
      </Card>

      <div className="grid cols-2">
        <Card
          title={t('audio.routing.devicesTitle')}
          icon={Mic}
          actions={
            <AsyncButton size="small" icon={RefreshCw} disabled={busy || status.running || status.engine.path === null} onRun={() => run(t('audio.routing.refreshRun'), () => invoke('mic:refreshDevices'))}>
              {t('audio.routing.refresh')}
            </AsyncButton>
          }
        >
          <div className="stack">
            {micDevices === null && <p className="muted small">{t('audio.routing.listsLater')}</p>}
            <DevicePicker label={t('audio.routing.yourMic')} value={settings.input_name} options={micDevices?.inputs ?? []} onChange={(v) => setMic({ input_name: v })} />
            <DevicePicker
              label={t('audio.routing.sendTo')}
              value={settings.output_name}
              options={sendTo.usable}
              unusable={sendTo.other}
              onChange={(v) => setMic({ output_name: v })}
              hint={t('audio.routing.sendToHint')}
            />
            <SwitchRow
              title={t('audio.routing.hearYourself')}
              desc={t('audio.routing.hearYourselfDesc')}
              checked={status.monitoring}
              disabled={!status.running}
              onChange={(v) => void run(t('audio.routing.hearYourself'), () => invoke('mic:monitor', v))}
            />
            <DevicePicker label={t('audio.routing.monitorDevice')} value={settings.monitor_name} options={micDevices?.outputs ?? []} onChange={(v) => setMic({ monitor_name: v })} />
            <p className="faint small" style={{ margin: 0 }}>
              {t('audio.routing.nextStart')}
            </p>
          </div>
        </Card>
        <div className="stack">
          <MasterCard snap={sounds} save={save} error={error} labelsHidden={outputs?.labelsHidden ?? false} refresh={refresh} />
        </div>
      </div>

      <SoundOutputs snap={sounds} save={save} devices={devices} />
      <DuckingCard snap={sounds} save={save} micRunning={status.running} />
    </div>
  )
}
