import type { ReactNode } from 'react'
import { ArrowRight, Cable, Headphones, Mic, RefreshCw } from 'lucide-react'
import { compareCablePaths } from '../../../../shared/audio-hub'
import { hasVirtualCable, splitOutputsForMic, type MicSettingsPatch, type MicSnapshot } from '../../../../shared/mic'
import { findCableDevice, resolveOutput } from '../../../../shared/sound-devices'
import type { SoundsSnapshot } from '../../../../shared/sounds'
import { invoke } from '../../api'
import { AsyncButton, Badge, Card, Notice, SwitchRow } from '../../components/ui'
import { DependencyCard } from '../../components/DependencyCard' // deps
import { DevicePicker } from '../Microphone'
import { DuckingCard, MasterCard, SoundOutputs, useOutputDevices, useSoundSettings } from '../Sounds/Outputs'

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

/**
 * Routing and devices: one picture of where your voice and your sounds go. The two features keep
 * their own settings (mic.json and sounds.json); this view reads and writes them through the
 * channels they already have.
 */
export function RoutingTab({ mic, sounds, onSounds, run }: { mic: MicSnapshot; sounds: SoundsSnapshot; onSounds: (s: SoundsSnapshot) => void; run: Run }): ReactNode {
  const { status, settings } = mic
  const { outputs, error, refresh } = useOutputDevices()
  const save = useSoundSettings(onSounds, run)
  const devices = outputs?.devices ?? null
  const micDevices = status.devices
  const s = sounds.file.settings

  const cableForSounds = devices === null ? null : findCableDevice(devices)
  const cableDetected = (micDevices !== null && hasVirtualCable(micDevices.outputs)) || cableForSounds !== null
  const cableUnknown = micDevices === null && devices === null
  const soundsCable = devices === null || !s.cable.enabled ? null : resolveOutput('cable', { deviceId: s.cable.deviceId, deviceLabel: s.cable.deviceLabel }, devices)
  const path = compareCablePaths(settings.output_name, soundsCable && soundsCable.ok ? soundsCable.label : null)
  const setMic = (patch: MicSettingsPatch): void => {
    void run('Microphone', () => invoke('mic:set', patch))
  }
  const busy = status.phase === 'starting' || status.phase === 'restarting' || status.phase === 'stopping'
  const sendTo = splitOutputsForMic(settings.input_name, micDevices?.outputs ?? [])

  return (
    <div className="stack" style={{ gap: 16 }}>
      <Card
        title="Where your voice and your sounds go"
        icon={Cable}
        actions={
          cableUnknown ? (
            <Badge>Looking for the cable</Badge>
          ) : cableDetected ? (
            <Badge tone="ok">Virtual cable found</Badge>
          ) : (
            <Badge tone="warn">Virtual cable not found</Badge>
          )
        }
      >
        <ol className="audio-flow">
          <li>
            <span className="audio-step" aria-hidden="true">
              <Mic size={14} />
            </span>
            <span>
              <strong>Your microphone</strong>: {settings.input_name ?? 'the default microphone'} goes into the microphone engine
              {status.running ? ' (running).' : ' (stopped: press Start in the strip above).'}
            </span>
          </li>
          <li>
            <span className="audio-step" aria-hidden="true">
              <ArrowRight size={14} />
            </span>
            <span>
              <strong>The engine</strong> sends your cleaned voice to <span className="mono">{settings.output_name ?? 'its default output'}</span>.
            </span>
          </li>
          <li>
            <span className="audio-step" aria-hidden="true">
              <ArrowRight size={14} />
            </span>
            <span>
              <strong>The soundboard</strong>{' '}
              {!s.cable.enabled ? (
                <>has its cable output switched off, so sounds do not go to the call (only to your headphones).</>
              ) : (
                <>
                  plays your sounds by itself to <span className="mono">{soundsCable && soundsCable.ok ? soundsCable.label : 'the virtual cable (not found yet)'}</span>. Windows mixes the sounds with your voice there; the
                  microphone engine does not mix them.
                </>
              )}
            </span>
          </li>
          <li>
            <span className="audio-step" aria-hidden="true">
              <Headphones size={14} />
            </span>
            <span>
              <strong>The call</strong> hears the cable when its microphone is <span className="mono">CABLE Output (VB-Audio Virtual Cable)</span>. <strong>You</strong> hear sounds on your headphones
              {s.headphones.enabled ? '' : ' (that output is off)'}, and yourself when Hear yourself is on.
            </span>
          </li>
        </ol>
        <div style={{ marginTop: 12 }}>
          <Notice tone={path.kind === 'same' ? 'ok' : path.kind === 'different' ? 'warn' : 'info'} title={path.kind === 'same' ? 'Same cable' : path.kind === 'different' ? 'Different devices' : 'Not compared yet'}>
            {path.message}
          </Notice>
        </div>
        {!cableUnknown && !cableDetected && (
          <div style={{ marginTop: 12 }}>
            <Notice tone="warn" title="VB-Audio Virtual Cable not found">
              Without it there is nothing to send your voice or your sounds to. Install the VB-Audio Virtual Cable (a free driver; Windows asks for permission once), restart Windows if it asks, then press Refresh devices.
            </Notice>
            <DependencyCard id="vbcable" /> {/* deps */}
          </div>
        )}
      </Card>

      <div className="grid cols-2">
        <Card
          title="Microphone devices"
          icon={Mic}
          actions={
            <AsyncButton size="small" icon={RefreshCw} disabled={busy || status.running || status.engine.path === null} onRun={() => run('Refresh devices', () => invoke('mic:refreshDevices'))}>
              Refresh
            </AsyncButton>
          }
        >
          <div className="stack">
            {micDevices === null && <p className="muted small">The device lists appear when the engine is up. The saved choices are shown until then.</p>}
            <DevicePicker label="Your microphone" value={settings.input_name} options={micDevices?.inputs ?? []} onChange={(v) => setMic({ input_name: v })} />
            <DevicePicker
              label="Send your voice to"
              value={settings.output_name}
              options={sendTo.usable}
              unusable={sendTo.other}
              onChange={(v) => setMic({ output_name: v })}
              hint="Normally CABLE Input (VB-Audio Virtual Cable)."
            />
            <SwitchRow
              title="Hear yourself"
              desc="Plays your processed voice in your headphones. Use headphones only: speakers feed straight back into the mic. Turn it off during calls."
              checked={status.monitoring}
              disabled={!status.running}
              onChange={(v) => void run('Hear yourself', () => invoke('mic:monitor', v))}
            />
            <DevicePicker label="Your headphones for Hear yourself" value={settings.monitor_name} options={micDevices?.outputs ?? []} onChange={(v) => setMic({ monitor_name: v })} />
            <p className="faint small" style={{ margin: 0 }}>
              A device change takes effect the next time the microphone starts.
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
