import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Headphones, Keyboard, RefreshCw, Speaker, Waves } from 'lucide-react'
import { resolveOutput, type OutputDevice, type OutputRole } from '../../../../shared/sound-devices'
import { DUCK_LIMITS, type OutputSettings, type SoundsOutputs, type SoundsSettingsPatch, type SoundsSnapshot } from '../../../../shared/sounds'
import { errorMessage, invoke } from '../../api'
import { AsyncButton, Badge, Button, Card, Field, HotkeyInput, Notice, Segmented, SwitchRow } from '../../components/ui'

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

/** What the page needs to save a sounds setting: the patch goes through the main process and the new snapshot comes back. */
export function useSoundSettings(onSnapshot: (s: SoundsSnapshot) => void, run: Run): (patch: SoundsSettingsPatch) => void {
  return useCallback(
    (patch: SoundsSettingsPatch): void => {
      void run('Save setting', () => invoke('sounds:settings', patch)).then((n) => n && onSnapshot(n))
    },
    [onSnapshot, run]
  )
}

/** The output devices the player window can see. Opening a view that uses it starts the hidden player window (it is what can see the devices). */
export function useOutputDevices(): { outputs: SoundsOutputs | null; error: string | null; refresh: () => Promise<void> } {
  const [outputs, setOutputs] = useState<SoundsOutputs | null>(null)
  const [error, setError] = useState<string | null>(null)
  const refresh = useCallback(async (): Promise<void> => {
    try {
      setOutputs(await invoke('sounds:outputs'))
      setError(null)
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])
  useEffect(() => {
    void refresh()
  }, [refresh])
  return { outputs, error, refresh }
}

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

/** Master volume, what a new sound does to the ones playing, and the player's own problems. */
export function MasterCard({
  snap,
  save,
  error,
  labelsHidden,
  refresh
}: {
  snap: SoundsSnapshot
  save: (patch: SoundsSettingsPatch) => void
  error: string | null
  labelsHidden: boolean
  refresh: () => Promise<void>
}): ReactNode {
  const s = snap.file.settings
  const [master, setMaster] = useState(Math.round(s.masterVolume * 100))
  useEffect(() => setMaster(Math.round(s.masterVolume * 100)), [s.masterVolume])
  return (
    <Card
      title="Sound volume and overlap"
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
      {labelsHidden && (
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
  )
}

/** Where sounds go: the virtual cable (the call hears it) and your headphones (you hear it). */
export function SoundOutputs({ snap, save, devices }: { snap: SoundsSnapshot; save: (patch: SoundsSettingsPatch) => void; devices: OutputDevice[] | null }): ReactNode {
  const s = snap.file.settings
  return (
    <div className="grid cols-2">
      <OutputCard
        role="cable"
        title="Sounds into the virtual microphone cable"
        icon={Speaker}
        desc='The call hears this on the cable, together with your voice, when its microphone is "CABLE Output (VB-Audio Virtual Cable)". The cable device must be installed on this PC.'
        out={s.cable}
        devices={devices}
        onChange={(cable) => save({ cable })}
      />
      <OutputCard
        role="headphones"
        title="Sounds into your headphones"
        icon={Headphones}
        desc="So you hear the sound too, at its own volume."
        out={s.headphones}
        devices={devices}
        onChange={(headphones) => save({ headphones })}
      />
    </div>
  )
}

/** "Duck the mic while a sound plays": the amount and the speed. The switch is the same setting the soundboard has always had. */
export function DuckingCard({ snap, save, micRunning }: { snap: SoundsSnapshot; save: (patch: SoundsSettingsPatch) => void; micRunning: boolean }): ReactNode {
  const s = snap.file.settings
  const [amount, setAmount] = useState(s.duckAmountDb)
  const [attack, setAttack] = useState(s.duckAttackMs)
  const [release, setRelease] = useState(s.duckReleaseMs)
  useEffect(() => setAmount(s.duckAmountDb), [s.duckAmountDb])
  useEffect(() => setAttack(s.duckAttackMs), [s.duckAttackMs])
  useEffect(() => setRelease(s.duckReleaseMs), [s.duckReleaseMs])
  const L = DUCK_LIMITS
  return (
    <Card title="Duck the mic while a sound plays" icon={Waves} actions={snap.ducked ? <Badge tone="accent" live>Mic lowered</Badge> : undefined}>
      <SwitchRow
        title="Lower my microphone while a sound plays"
        desc="Your voice goes down a little while a sound plays, so the sound is clear on the call, then comes back to exactly where it was. It changes only the microphone's loudness; nothing is saved while it is lowered."
        checked={s.duckVoice}
        onChange={(duckVoice) => save({ duckVoice })}
      />
      <div className="stack" style={{ opacity: s.duckVoice ? 1 : 0.55, marginTop: 8 }}>
        <Field label={`Lower by ${amount} dB`} htmlFor="duck-amount" hint="6 dB is a gentle dip, 12 dB is clearly quieter, 24 dB is nearly silent.">
          <input id="duck-amount" type="range" min={L.amountDb.min} max={L.amountDb.max} step={1} value={amount} disabled={!s.duckVoice} onChange={(e) => setAmount(Number(e.target.value))} onPointerUp={() => save({ duckAmountDb: amount })} onKeyUp={() => save({ duckAmountDb: amount })} />
        </Field>
        <div className="grid cols-2">
          <Field label={`Goes down in ${attack} ms`} htmlFor="duck-attack">
            <input id="duck-attack" type="range" min={L.attackMs.min} max={500} step={10} value={Math.min(attack, 500)} disabled={!s.duckVoice} onChange={(e) => setAttack(Number(e.target.value))} onPointerUp={() => save({ duckAttackMs: attack })} onKeyUp={() => save({ duckAttackMs: attack })} />
          </Field>
          <Field label={`Comes back in ${release} ms`} htmlFor="duck-release">
            <input id="duck-release" type="range" min={L.releaseMs.min} max={2000} step={50} value={Math.min(release, 2000)} disabled={!s.duckVoice} onChange={(e) => setRelease(Number(e.target.value))} onPointerUp={() => save({ duckReleaseMs: release })} onKeyUp={() => save({ duckReleaseMs: release })} />
          </Field>
        </div>
        {s.duckVoice && !micRunning && (
          <p className="small muted" style={{ margin: 0 }}>
            The microphone is stopped, so there is nothing to lower yet. Press Start in the strip above.
          </p>
        )}
      </div>
    </Card>
  )
}

/** The sound hotkeys: the master switch, Stop all, and why any of them is not active. */
export function SoundHotkeysCard({ snap, save }: { snap: SoundsSnapshot; save: (patch: SoundsSettingsPatch) => void }): ReactNode {
  const s = snap.file.settings
  return (
    <Card title="Sound hotkeys" icon={Keyboard}>
      <SwitchRow title="Sound hotkeys on" desc="Master switch. Off unregisters every sound hotkey (also in the tray menu)." checked={s.hotkeysEnabled} onChange={(hotkeysEnabled) => save({ hotkeysEnabled })} />
      <SwitchRow title="Always" desc="Off: hotkeys only work while a game from the Games page is running." checked={s.hotkeysAlways} onChange={(hotkeysAlways) => save({ hotkeysAlways })} />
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
  )
}
