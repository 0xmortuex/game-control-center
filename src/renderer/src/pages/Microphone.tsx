import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { AudioLines, FileInput, Mic, RefreshCw, SlidersHorizontal, Power } from 'lucide-react'
import {
  applyMicPatch,
  hasVirtualCable,
  micEchoWarnings,
  micSystemMismatch,
  splitOutputsForMic,
  MIC_PRESET_HINTS,
  MIC_PRESET_NAMES,
  MIC_RANGES,
  type MicImportResult,
  type MicNumericKey,
  type MicPresetName,
  type MicSettings,
  type MicSettingsPatch,
  type MicSnapshot
} from '../../../shared/mic'
import { plainMicEngineError } from '../../../shared/friendly'
import { errorMessage, invoke, on } from '../api'
import { DependencyCard } from '../components/DependencyCard' // deps
import { AsyncButton, Badge, Button, Card, Field, Notice, Segmented, SwitchRow } from '../components/ui'
import { MicLive } from './MicrophoneLive'
import './Microphone.css'

const NUMBER_FORMAT: Record<MicNumericKey, (v: number) => string> = {
  target: (v) => `${v.toFixed(0)} dB`,
  clarity: (v) => `${v.toFixed(0)} / 10`,
  denoise: (v) => `${(v * 100).toFixed(0)}%`,
  drive: (v) => `+${v.toFixed(0)} dB`,
  gain: (v) => `+${v.toFixed(0)} dB`,
  threshold: (v) => `${v.toFixed(0)} dB`,
  ratio: (v) => `${v.toFixed(1)} : 1`,
  makeup: (v) => `+${v.toFixed(0)} dB`,
  gate_threshold: (v) => `${v.toFixed(0)} dB`,
  gate_range: (v) => `${v.toFixed(0)} dB`,
  highpass: (v) => `${v.toFixed(0)} Hz`,
  release: (v) => `${v.toFixed(0)} ms`,
  ceiling: (v) => `${v.toFixed(1)} dB`,
  max_boost: (v) => `+${v.toFixed(0)} dB`,
  level_speed: (v) => `${v.toFixed(0)} ms`
}

const STEP: Partial<Record<MicNumericKey, number>> = { denoise: 0.01, ratio: 0.1, ceiling: 0.5, target: 1, threshold: 1 }

function MicSlider({ k, label, hint, value, onChange, disabled }: { k: MicNumericKey; label: string; hint?: string; value: number; onChange: (k: MicNumericKey, v: number) => void; disabled?: boolean }): ReactNode {
  const id = useId()
  const [lo, hi] = MIC_RANGES[k]
  const text = NUMBER_FORMAT[k](value)
  return (
    <Field label={`${label}: ${text}`} htmlFor={id} hint={hint}>
      <input id={id} type="range" min={lo} max={hi} step={STEP[k] ?? (hi - lo > 100 ? 1 : 0.5)} value={value} disabled={disabled} aria-valuetext={text} onChange={(e) => onChange(k, Number(e.target.value))} />
    </Field>
  )
}

/**
 * `unusable`: devices that exist but cannot start together with the chosen microphone (another Windows
 * audio system). They are listed apart and cannot be picked, so the broken pair cannot be chosen by hand.
 */
export function DevicePicker({ label, hint, value, options, unusable = [], onChange }: { label: string; hint?: string; value: string | null; options: string[]; unusable?: string[]; onChange: (v: string) => void }): ReactNode {
  const id = useId()
  const known = options.length + unusable.length
  const missing = value !== null && value !== '' && known > 0 && !options.includes(value) && !unusable.includes(value)
  const usableOptions = options.map((o) => (
    <option key={o} value={o}>
      {o}
    </option>
  ))
  return (
    <Field label={label} htmlFor={id} hint={missing ? `"${value}" is not in the list right now. Pick another device or plug it in and press Refresh.` : hint}>
      <select id={id} className="input" value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
        {value === null || value === '' ? <option value="">Choose a device</option> : null}
        {missing && <option value={value}>{`${value} (not found)`}</option>}
        {value !== null && value !== '' && known === 0 && <option value={value}>{value}</option>}
        {unusable.length === 0 ? (
          usableOptions
        ) : (
          <>
            <optgroup label="Works with your microphone">{usableOptions}</optgroup>
            <optgroup label="Cannot be used with this microphone">
              {unusable.map((o) => (
                <option key={o} value={o} disabled>
                  {o}
                </option>
              ))}
            </optgroup>
          </>
        )}
      </select>
    </Field>
  )
}

/**
 * On every Audio tab: the microphone and "Send your voice to" are on different Windows audio systems,
 * so the microphone cannot start. One button picks the same output on the microphone's system.
 */
export function MicSystemNotice({ snap, run }: { snap: MicSnapshot; run: <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined> }): ReactNode {
  const mismatch = micSystemMismatch(snap.settings, snap.status.devices?.outputs ?? [])
  if (mismatch === null) return null
  const fix = mismatch.fix
  return (
    <div style={{ marginBottom: 16 }}>
      <Notice tone="warn" title="Your microphone and Send your voice to cannot be used together">
        Your microphone is a [{mismatch.micSystem}] device and Send your voice to is a [{mismatch.outputSystem}] device. The microphone engine can only open two devices whose names begin with the same [...] label, so the
        microphone cannot start like this.
        {fix === null ? (
          <> Under Routing and devices, pick a Send your voice to device that begins with [{mismatch.micSystem}].</>
        ) : (
          <div className="btn-row" style={{ marginTop: 8 }}>
            <AsyncButton size="small" variant="primary" onRun={() => run('Microphone', () => invoke('mic:set', { output_name: fix }), 'Send your voice to now matches your microphone.')}>
              Fix it: use {fix}
            </AsyncButton>
          </div>
        )}
      </Notice>
    </div>
  )
}

/** The sliders the page shows while a drag is in flight, so the thumb never jumps back to an older engine echo. */
function usePendingSettings(snapshot: MicSnapshot, send: (patch: MicSettingsPatch) => Promise<void>): { settings: MicSettings; change: (patch: MicSettingsPatch) => void } {
  const [pending, setPending] = useState<MicSettingsPatch>({})
  const timer = useRef<number | null>(null)
  const latest = useRef<MicSettingsPatch>({})

  const flush = useCallback(() => {
    timer.current = null
    const patch = latest.current
    latest.current = {}
    if (Object.keys(patch).length === 0) return
    void send(patch).finally(() => {
      // Drop only the keys nobody changed since.
      setPending((p) => {
        const sent = patch as Record<string, unknown>
        const kept = Object.entries(p).filter(([k, v]) => sent[k] !== v)
        return Object.fromEntries(kept) as MicSettingsPatch
      })
    })
  }, [send])

  const change = useCallback(
    (patch: MicSettingsPatch) => {
      setPending((p) => ({ ...p, ...patch }))
      latest.current = { ...latest.current, ...patch }
      if (timer.current === null) timer.current = window.setTimeout(flush, 90)
    },
    [flush]
  )
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    []
  )
  // Pending values are applied the way micboost applies them (sliders make the sound Custom).
  const settings = useMemo(() => (Object.keys(pending).length === 0 ? snapshot.settings : applyMicPatch(snapshot.settings, pending)), [snapshot.settings, pending])
  return { settings, change }
}

/**
 * The microphone's state while the Audio page is open: the snapshot the main process keeps, pushed
 * whenever it changes. Opening it also tells the main process to send meters (and to start an idle
 * engine so the device lists are real); closing it stops them.
 */
export function useMicSnapshot(): { snap: MicSnapshot | null; loadError: string | null } {
  const [snap, setSnap] = useState<MicSnapshot | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    const off = on('mic:state', (s) => {
      if (active) setSnap(s)
    })
    invoke('mic:subscribe', true).then(
      (s) => {
        if (active) setSnap((cur) => cur ?? s)
      },
      (err: unknown) => setLoadError(errorMessage(err))
    )
    return () => {
      active = false
      off()
      void invoke('mic:subscribe', false)
    }
  }, [])

  return { snap, loadError }
}

/** The microphone tab of the Audio page: sound, live levels, devices, startup, import. Start and Stop live in the Audio page's top strip. */
export function MicPanel({ snap, run }: { snap: MicSnapshot; run: <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined> }): ReactNode {
  const { status, app } = snap
  const send = useCallback((patch: MicSettingsPatch) => run('Microphone', () => invoke('mic:set', patch)).then(() => undefined), [run])
  const { settings: s, change } = usePendingSettings(snap, send)
  const [importPath, setImportPath] = useState(app.importPath ?? '')
  const [importResult, setImportResult] = useState<MicImportResult | null>(null)
  const [enginePath, setEnginePath] = useState(app.enginePath ?? '')
  const importId = useId()
  const engineId = useId()

  const slider = (k: MicNumericKey, v: number): void => change({ [k]: v } as MicSettingsPatch)
  const devices = status.devices
  const blocked = (status.conflict?.processes.length ?? 0) > 0 && !status.safeMode
  const busy = status.phase === 'starting' || status.phase === 'restarting' || status.phase === 'stopping'
  const noEngine = status.engine.path === null
  const cableMissing = devices !== null && !hasVirtualCable(devices.outputs)
  const sendTo = splitOutputsForMic(s.input_name, devices?.outputs ?? [])
  const preset = s.preset
  const customPending = preset === 'Custom'

  return (
    <div>
      <div className="stack mic-notices" style={{ marginBottom: 16 }}>
        {status.phase === 'starting' && (
          <Notice tone="info" title="Starting the engine">
            The first start takes a few seconds while the engine unpacks itself.
          </Notice>
        )}
        {status.phase === 'restarting' && (
          <Notice tone="warn" title="The engine stopped and is restarting">
            {status.error}
          </Notice>
        )}
        {status.phase === 'failed' && (
          <Notice tone="danger" title="The microphone engine is not running">
            {status.error ?? 'It stopped and could not be restarted.'} Press Start to try again.
          </Notice>
        )}
        {blocked && status.conflict && (
          <Notice tone="danger" title="micboost is already running">
            {status.conflict.processes.map((p) => `${p.name}${p.path ? ` (${p.path})` : ''}, PID ${p.pid}`).join('; ')}. Two programs on the same virtual cable would fight, so the engine is not started. Close it, then check again.
            <div className="btn-row" style={{ marginTop: 8 }}>
              <AsyncButton size="small" onRun={() => run('Check', () => invoke('mic:checkConflict'))}>
                Check again
              </AsyncButton>
            </div>
          </Notice>
        )}
        {status.safeMode && (
          <Notice tone="info" title="Safe mode">
            The engine runs on a synthetic microphone. No real audio device is opened and nothing is sent to your cable.
            {status.conflict && status.conflict.processes.length > 0 ? ` micboost is running on this PC (${status.conflict.processes[0]?.name ?? ''}); that would block a normal start.` : ''}
          </Notice>
        )}
        {noEngine && (
          <Notice tone="danger" title="Engine not found">
            {status.error}
          </Notice>
        )}
        {status.error && !noEngine && status.phase !== 'failed' && status.phase !== 'restarting' && !blocked && (
          <Notice tone="danger" title="Problem">
            {plainMicEngineError(status.error)}
          </Notice>
        )}
        {status.engineWarning && (
          <Notice tone="warn" title="Different engine build">
            {status.engineWarning}
          </Notice>
        )}
        {micEchoWarnings(s, status.monitoring).map((w) => (
          <Notice key={w.title} tone="warn" title={w.title}>
            {w.text}
          </Notice>
        ))}
        {cableMissing && (
          <Notice tone="warn" title="VB-Audio Virtual Cable not found">
            No output called "CABLE Input" exists. Without it there is nothing to send your processed voice to. Install the VB-Audio Virtual Cable (it is a free driver; Windows asks for permission once), restart Windows if it asks, then press Refresh devices.
          </Notice>
        )}
        {cableMissing && <DependencyCard id="vbcable" /> /* deps */}
      </div>

      <div className="grid cols-2">
        <Card title="Sound" icon={SlidersHorizontal} actions={<Badge tone={customPending ? 'accent' : 'default'}>{preset}</Badge>}>
          <div className="stack">
            <div className="field">
              <span className="label">Preset</span>
              <Segmented<MicPresetName>
                label="Sound preset"
                value={preset as MicPresetName}
                options={MIC_PRESET_NAMES.map((n) => ({ value: n, label: n }))}
                onChange={(name) => void run('Preset', () => invoke('mic:preset', name))}
              />
              <span className="hint" id="mic-preset-hint">
                {MIC_PRESET_HINTS[(preset as keyof typeof MIC_PRESET_HINTS) in MIC_PRESET_HINTS ? (preset as keyof typeof MIC_PRESET_HINTS) : 'Custom']}
              </span>
            </div>
            {s.auto_level ? (
              <MicSlider k="target" label="Loudness" hint="How loud your voice should end up." value={s.target} onChange={slider} />
            ) : (
              <MicSlider k="gain" label="Loudness (fixed gain)" hint="Steady volume is off, so this fixed boost is used." value={s.gain} onChange={slider} />
            )}
            <MicSlider k="drive" label="Extra loud" hint="Packs the voice denser. More is louder and rougher." value={s.drive} onChange={slider} />
            <MicSlider k="clarity" label="Clarity" value={s.clarity} onChange={slider} />
            <MicSlider k="denoise" label="Noise clean" value={s.denoise} onChange={slider} />
            <SwitchRow title="Steady volume" desc="Keeps your level the same whether you whisper or shout." checked={s.auto_level} onChange={(v) => change({ auto_level: v })} />
            <SwitchRow title="Noise gate" desc="Silences the room between words." checked={s.gate} onChange={(v) => change({ gate: v })} />
            {s.gate && <MicSlider k="gate_threshold" label="Gate opens above" value={s.gate_threshold} onChange={slider} />}
            <SwitchRow title="Call safe" desc="Sends audio only while you are talking, so voices leaking from your headphones are not sent back." checked={s.call_safe} onChange={(v) => change({ call_safe: v })} />
            <details className="mic-advanced">
              <summary>Advanced</summary>
              <div className="stack" style={{ marginTop: 12 }}>
                {s.auto_level && <MicSlider k="gain" label="Fixed gain" hint="Only used when Steady volume is off." value={s.gain} onChange={slider} />}
                <MicSlider k="threshold" label="Compressor threshold" value={s.threshold} onChange={slider} />
                <MicSlider k="ratio" label="Compressor ratio" value={s.ratio} onChange={slider} />
                <MicSlider k="makeup" label="Makeup gain" value={s.makeup} onChange={slider} />
                <MicSlider k="gate_range" label="Gate range" hint="How far the gate turns the room down." value={s.gate_range} onChange={slider} />
                <MicSlider k="highpass" label="High-pass" hint="Cuts rumble below this frequency." value={s.highpass} onChange={slider} />
                <MicSlider k="release" label="Release" value={s.release} onChange={slider} />
                <MicSlider k="ceiling" label="Ceiling" hint="The output never goes above this." value={s.ceiling} onChange={slider} />
                <MicSlider k="max_boost" label="Most boost" value={s.max_boost} onChange={slider} />
                <MicSlider k="level_speed" label="Level speed" hint="Higher is smoother but slower." value={s.level_speed} onChange={slider} />
              </div>
            </details>
          </div>
        </Card>

        <div className="stack">
          <MicLive running={status.running} />
          <Card
            title="Devices"
            icon={Mic}
            actions={
              <AsyncButton size="small" icon={RefreshCw} disabled={blocked || noEngine || busy || status.running} onRun={() => run('Refresh devices', () => invoke('mic:refreshDevices'))}>
                Refresh devices
              </AsyncButton>
            }
          >
            <div className="stack">
              {devices === null && <p className="muted small">The device lists appear when the engine is up. The saved choices are shown until then.</p>}
              <DevicePicker label="Microphone" value={s.input_name} options={devices?.inputs ?? []} onChange={(v) => change({ input_name: v })} />
              <DevicePicker
                label="Send to (pick this as your mic in Discord)"
                value={s.output_name}
                options={sendTo.usable}
                unusable={sendTo.other}
                onChange={(v) => change({ output_name: v })}
                hint="Normally CABLE Input (VB-Audio Virtual Cable)."
              />
              <SwitchRow
                title="Hear yourself"
                desc="Plays your processed voice in your headphones. Use headphones only: speakers feed straight back into the mic. Turn it off during calls."
                checked={status.monitoring}
                disabled={!status.running}
                onChange={(v) => void run('Hear yourself', () => invoke('mic:monitor', v))}
              />
              <DevicePicker label="Headphones for Hear yourself" value={s.monitor_name} options={devices?.outputs ?? []} onChange={(v) => change({ monitor_name: v })} />
              <p className="faint small" style={{ margin: 0 }}>
                A device change takes effect the next time the microphone starts.
              </p>
            </div>
          </Card>
        </div>
      </div>

      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <Card title="Startup" icon={Power}>
          <div className="stack tight">
            <SwitchRow
              title="Start microphone processing when the app starts"
              checked={app.startProcessing}
              onChange={(v) => void run('Save', () => invoke('mic:saveApp', { startProcessing: v }))}
            />
            <SwitchRow
              title="Start minimised to tray"
              desc="Hides the window at start. The general Start minimised option in Settings does the same."
              checked={app.startMinimised}
              onChange={(v) => void run('Save', () => invoke('mic:saveApp', { startMinimised: v }))}
            />
          </div>
        </Card>
        <Card title="Import and engine" icon={FileInput}>
          <div className="stack">
            <Field label="micboost settings file" htmlFor={importId} hint="Read only. Your values are copied into this app's own file; micboost's file is never written.">
              <div className="row">
                <input id={importId} className="input" style={{ flex: 1 }} value={importPath} placeholder="C:\Users\...\mic-boost\settings.json" onChange={(e) => setImportPath(e.target.value)} />
                <Button
                  size="small"
                  icon={FileInput}
                  onClick={() => void run('Choose file', () => invoke('mic:browse', 'import')).then((p) => p && setImportPath(p))}
                >
                  Browse
                </Button>
              </div>
            </Field>
            <div className="btn-row">
              <AsyncButton
                icon={FileInput}
                onRun={async () => {
                  const r = await run('Import', () => invoke('mic:import', importPath.trim() === '' ? null : importPath.trim()), 'Settings imported')
                  if (r) setImportResult(r)
                }}
              >
                Import from micboost
              </AsyncButton>
            </div>
            {importResult && (
              <Notice tone="ok" title={`Imported ${importResult.imported} settings`}>
                {importResult.extraKeys.length > 0 ? `Kept unknown keys: ${importResult.extraKeys.join(', ')}. ` : ''}
                {importResult.clamped.length > 0 ? `Pulled into range: ${importResult.clamped.map((c) => `${c.key} ${c.requested} to ${c.applied}`).join(', ')}. ` : ''}
                {importResult.missing.length > 0 ? `Not in the file (defaults used): ${importResult.missing.join(', ')}. ` : ''}
                {importResult.notes.join(' ')}
              </Notice>
            )}
            {snap.extraKeys.length > 0 && <p className="small muted">Unknown keys kept from the import: {snap.extraKeys.join(', ')}.</p>}
            <Field label="Engine program" htmlFor={engineId} hint={status.engine.path ? `Using ${status.engine.path}` : 'Leave empty to look in the app folder, then in mic-boost\\dist.'}>
              <div className="row">
                <input id={engineId} className="input" style={{ flex: 1 }} value={enginePath} placeholder="micboost-engine.exe" onChange={(e) => setEnginePath(e.target.value)} />
                <Button size="small" onClick={() => void run('Choose file', () => invoke('mic:browse', 'engine')).then((p) => p && setEnginePath(p))}>
                  Browse
                </Button>
                <Button size="small" onClick={() => void run('Save', () => invoke('mic:saveApp', { enginePath: enginePath.trim() === '' ? null : enginePath.trim() }), 'Engine path saved')}>
                  Save
                </Button>
              </div>
            </Field>
            <p className="faint small" style={{ margin: 0 }}>
              <AudioLines size={13} aria-hidden="true" style={{ verticalAlign: '-2px' }} /> The engine keeps its own settings file: <span className="mono">{snap.engineSettingsPath}</span>. The micboost window app never shares it.
              {status.engineVersion ? ` Engine version ${status.engineVersion}.` : ''}
            </p>
          </div>
        </Card>
      </div>
      <p className="sr-only" aria-live="polite" role="status">
        {status.running ? 'Microphone processing is on' : 'Microphone processing is off'}
      </p>
    </div>
  )
}
