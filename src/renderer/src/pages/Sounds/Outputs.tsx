import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Headphones, Keyboard, RefreshCw, Speaker, Waves } from 'lucide-react'
import { resolveOutput, type OutputDevice, type OutputRole } from '../../../../shared/sound-devices'
import type { OutputSettings, SoundsOutputs, SoundsSettingsPatch, SoundsSnapshot } from '../../../../shared/sounds'
import { errorMessage, invoke } from '../../api'
import { AsyncButton, Badge, Button, Card, Field, HotkeyInput, Notice, Segmented, SwitchRow } from '../../components/ui'

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

function OutputCard({
  role,
  title,
  icon,
  desc,
  out,
  devices,
  onChange
}: {
  role: OutputRole
  title: string
  icon: typeof Speaker
  desc: string
  out: OutputSettings
  devices: OutputDevice[] | null
  onChange: (next: OutputSettings) => void
}): ReactNode {
  const real = (devices ?? []).filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications')
  const resolution = devices === null ? null : resolveOutput(role, { deviceId: out.deviceId, deviceLabel: out.deviceLabel }, devices)
  const id = `out-${role}`
  return (
    <Card title={title} icon={icon}>
      <p className="muted small" style={{ marginTop: 0 }}>
        {desc}
      </p>
      <SwitchRow title="Play on this output" checked={out.enabled} onChange={(enabled) => onChange({ ...out, enabled })} />
      <div className="stack" style={{ opacity: out.enabled ? 1 : 0.55 }}>
        <Field label="Device" htmlFor={`${id}-dev`}>
          <select
            id={`${id}-dev`}
            className="input"
            disabled={!out.enabled || devices === null}
            value={out.deviceId ?? ''}
            onChange={(e) => {
              const picked = real.find((d) => d.deviceId === e.target.value)
              onChange({ ...out, deviceId: picked ? picked.deviceId : null, deviceLabel: picked ? picked.label : null })
            }}
          >
            <option value="">{role === 'cable' ? 'Automatic: the VB-Audio virtual cable' : "Windows' default playback device"}</option>
            {out.deviceId !== null && !real.some((d) => d.deviceId === out.deviceId) && (
              <option value={out.deviceId}>{out.deviceLabel ?? out.deviceId} (not connected)</option>
            )}
            {real.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || d.deviceId}
              </option>
            ))}
          </select>
        </Field>
        {out.enabled && resolution && (
          <div className="small">
            {resolution.ok ? (
              <Badge tone="ok">Using: {resolution.label}</Badge>
            ) : (
              <Notice tone="warn" title="This output will not play">
                {resolution.problem}
              </Notice>
            )}
          </div>
        )}
        <Field label={`Volume ${Math.round(out.volume * 100)}%`} htmlFor={`${id}-vol`}>
          <input id={`${id}-vol`} type="range" min={0} max={100} step={1} value={Math.round(out.volume * 100)} disabled={!out.enabled} onChange={(e) => onChange({ ...out, volume: Number(e.target.value) / 100 })} />
        </Field>
      </div>
    </Card>
  )
}

export function Outputs({ snap, onSnapshot, run }: { snap: SoundsSnapshot; onSnapshot: (s: SoundsSnapshot) => void; run: Run }): ReactNode {
  const s = snap.file.settings
  const [outputs, setOutputs] = useState<SoundsOutputs | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [master, setMaster] = useState(Math.round(s.masterVolume * 100))
  useEffect(() => setMaster(Math.round(s.masterVolume * 100)), [s.masterVolume])

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setOutputs(await invoke('sounds:outputs'))
      setError(null)
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])
  useEffect(() => {
    // Opening this tab starts the hidden player window (it is what can see the devices).
    void refresh()
  }, [refresh])

  const save = (patch: SoundsSettingsPatch): void => {
    void run('Save setting', () => invoke('sounds:settings', patch)).then((n) => n && onSnapshot(n))
  }
  const devices = outputs?.devices ?? null

  return (
    <div className="stack" style={{ gap: 16 }}>
      <Card
        title="Master and playing"
        icon={Waves}
        actions={
          <AsyncButton size="small" icon={RefreshCw} onRun={refresh}>
            Refresh devices
          </AsyncButton>
        }
      >
        <div className="grid cols-2">
          <Field label={`Master sound volume ${master}%`} htmlFor="snd-master" hint="Scales every sound on both outputs.">
            <input id="snd-master" type="range" min={0} max={100} step={1} value={master} onChange={(e) => setMaster(Number(e.target.value))} onPointerUp={() => save({ masterVolume: master / 100 })} onKeyUp={() => save({ masterVolume: master / 100 })} />
          </Field>
          <div className="field">
            <span className="label">When a sound starts while another plays</span>
            <Segmented
              label="Overlap"
              value={s.overlap}
              onChange={(overlap) => save({ overlap })}
              options={[
                { value: 'stop-previous', label: 'Stop the previous' },
                { value: 'layer', label: 'Play on top' }
              ]}
            />
          </div>
        </div>
        {error && (
          <div style={{ marginTop: 12 }}>
            <Notice tone="danger" title="The sound player could not list the devices">
              {error}
            </Notice>
          </div>
        )}
        {outputs?.labelsHidden && (
          <div style={{ marginTop: 12 }}>
            <Notice tone="warn" title="Device names are hidden">
              The player window was not allowed to read device names, so the lists show ids. Sounds still play on the default device; to choose devices, restart the app.
            </Notice>
          </div>
        )}
        {snap.engine.state === 'error' && snap.engine.message && (
          <div style={{ marginTop: 12 }}>
            <Notice tone="danger" title="The sound player stopped">
              {snap.engine.message}
            </Notice>
          </div>
        )}
      </Card>

      <div className="grid cols-2">
        <OutputCard
          role="cable"
          title="1. Virtual microphone cable"
          icon={Speaker}
          desc='Discord and games hear this mixed with your voice when their microphone is "CABLE Output (VB-Audio Virtual Cable)". The cable device must be installed on this PC.'
          out={s.cable}
          devices={devices}
          onChange={(cable) => save({ cable })}
        />
        <OutputCard
          role="headphones"
          title="2. Your headphones"
          icon={Headphones}
          desc="So you hear the sound too, at its own volume."
          out={s.headphones}
          devices={devices}
          onChange={(headphones) => save({ headphones })}
        />
      </div>

      <Card title="Voice ducking hook" icon={Waves}>
        <SwitchRow
          title="Lower my voice while a sound plays"
          desc="Only sends an internal event when a sound starts and when the last one ends. Nothing lowers your voice yet: it needs a microphone engine to be connected to this event."
          checked={s.duckVoice}
          onChange={(duckVoice) => save({ duckVoice })}
        />
      </Card>

      <Card title="Hotkeys" icon={Keyboard}>
        <SwitchRow
          title="Sound hotkeys on"
          desc="Master switch. Off unregisters every sound hotkey (also in the tray menu)."
          checked={s.hotkeysEnabled}
          onChange={(hotkeysEnabled) => save({ hotkeysEnabled })}
        />
        <SwitchRow
          title="Always"
          desc="Off: hotkeys only work while a game from the Games page is running."
          checked={s.hotkeysAlways}
          onChange={(hotkeysAlways) => save({ hotkeysAlways })}
        />
        <Field label="Stop all hotkey">
          <div className="row" style={{ gap: 8 }}>
            <div style={{ flex: 1 }}>
              <HotkeyInput value={s.stopAllHotkey ?? 'None'} label="Stop all hotkey" onChange={(stopAllHotkey) => save({ stopAllHotkey })} />
            </div>
            <Button size="small" variant="ghost" disabled={s.stopAllHotkey === null} onClick={() => save({ stopAllHotkey: null })}>
              Clear
            </Button>
          </div>
        </Field>
        {snap.hotkeysNote && (
          <div style={{ marginTop: 10 }}>
            <Notice tone="info" title="Hotkeys are not registered right now">
              {snap.hotkeysNote}
            </Notice>
          </div>
        )}
        {Object.entries(snap.hotkeyProblems)
          .filter(([, p]) => p !== null && snap.hotkeysActive)
          .map(([k, p]) => (
            <div key={k} style={{ marginTop: 10 }}>
              <Notice tone="warn" title="A hotkey is not active">
                {p}
              </Notice>
            </div>
          ))}
        <p className="small muted" style={{ marginBottom: 0 }}>
          Windows tells this app that a key combination was pressed, not that it was released, so &quot;play while the key is held&quot; (push to play) is not possible and is not faked here.
          A hotkey starts the sound; Stop all stops it. Combinations Windows or every program owns (Alt+F4, Ctrl+C, anything with the Windows key) are refused.
        </p>
      </Card>
    </div>
  )
}
