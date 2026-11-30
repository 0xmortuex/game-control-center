import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { AudioLines, FileInput, Mic, RefreshCw, SlidersHorizontal, Power } from 'lucide-react'
import {
  applyMicPatch,
  hasVirtualCable,
  micEchoWarnings,
  micPresetHint,
  micPresetLabel,
  micSystemMismatch,
  splitOutputsForMic,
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
import type { Formatter } from '../../../shared/i18n'
import { useI18n, useT } from '../i18n'
import { keep, rich } from './Audio/rich'
import { MicLive } from './MicrophoneLive'
import './Microphone.css'

/** Slider values in the active language's digits ("12,5" in Turkish, "%50"); the units dB, Hz and ms are the same in both. */
const NUMBER_FORMAT: Record<MicNumericKey, (v: number, fmt: Formatter) => string> = {
  target: (v, f) => `${fixed(f, v, 0)} dB`,
  clarity: (v, f) => `${fixed(f, v, 0)} / 10`,
  denoise: (v, f) => f.percent(v * 100),
  drive: (v, f) => `+${fixed(f, v, 0)} dB`,
  gain: (v, f) => `+${fixed(f, v, 0)} dB`,
  threshold: (v, f) => `${fixed(f, v, 0)} dB`,
  ratio: (v, f) => `${fixed(f, v, 1)} : 1`,
  makeup: (v, f) => `+${fixed(f, v, 0)} dB`,
  gate_threshold: (v, f) => `${fixed(f, v, 0)} dB`,
  gate_range: (v, f) => `${fixed(f, v, 0)} dB`,
  highpass: (v, f) => `${fixed(f, v, 0)} Hz`,
  release: (v, f) => `${fixed(f, v, 0)} ms`,
  ceiling: (v, f) => `${fixed(f, v, 1)} dB`,
  max_boost: (v, f) => `+${fixed(f, v, 0)} dB`,
  level_speed: (v, f) => `${fixed(f, v, 0)} ms`
}

/** Like toFixed(digits), in the active language. */
function fixed(fmt: Formatter, v: number, digits: number): string {
  return fmt.number(v, { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

const STEP: Partial<Record<MicNumericKey, number>> = { denoise: 0.01, ratio: 0.1, ceiling: 0.5, target: 1, threshold: 1 }

function MicSlider({ k, label, hint, value, onChange, disabled }: { k: MicNumericKey; label: string; hint?: string; value: number; onChange: (k: MicNumericKey, v: number) => void; disabled?: boolean }): ReactNode {
  const id = useId()
  const { t, fmt } = useI18n()
  const [lo, hi] = MIC_RANGES[k]
  const text = NUMBER_FORMAT[k](value, fmt)
  return (
    <Field label={t('mic.slider.label', { label, value: text })} htmlFor={id} hint={hint}>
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
  const t = useT()
  const known = options.length + unusable.length
  const missing = value !== null && value !== '' && known > 0 && !options.includes(value) && !unusable.includes(value)
  const usableOptions = options.map((o) => (
    <option key={o} value={o}>
      {o}
    </option>
  ))
  return (
    <Field label={label} htmlFor={id} hint={missing ? t('mic.picker.missing', { device: value }) : hint}>
      <select id={id} className="input" value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
        {value === null || value === '' ? <option value="">{t('mic.picker.choose')}</option> : null}
        {missing && <option value={value}>{t('mic.picker.notFound', { device: value })}</option>}
        {value !== null && value !== '' && known === 0 && <option value={value}>{value}</option>}
        {unusable.length === 0 ? (
          usableOptions
        ) : (
          <>
            <optgroup label={t('mic.picker.works')}>{usableOptions}</optgroup>
            <optgroup label={t('mic.picker.cannot')}>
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
  const t = useT()
  const mismatch = micSystemMismatch(snap.settings, snap.status.devices?.outputs ?? [])
  if (mismatch === null) return null
  const fix = mismatch.fix
  return (
    <div style={{ marginBottom: 16 }}>
      <Notice tone="warn" title={t('mic.system.title')}>
        {t('mic.system.text', { micSystem: mismatch.micSystem, outputSystem: mismatch.outputSystem })}
        {fix === null ? (
          <> {t('mic.system.pick', { micSystem: mismatch.micSystem })}</>
        ) : (
          <div className="btn-row" style={{ marginTop: 8 }}>
            <AsyncButton size="small" variant="primary" onRun={() => run(t('mic.run.microphone'), () => invoke('mic:set', { output_name: fix }), t('mic.system.fixed'))}>
              {t('mic.system.fix', { device: fix })}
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
  const { t, fmt } = useI18n()
  const send = useCallback((patch: MicSettingsPatch) => run(t('mic.run.microphone'), () => invoke('mic:set', patch)).then(() => undefined), [run, t])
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
          <Notice tone="info" title={t('mic.notice.startingTitle')}>
            {t('mic.notice.starting')}
          </Notice>
        )}
        {status.phase === 'restarting' && (
          <Notice tone="warn" title={t('mic.notice.restartingTitle')}>
            {status.error}
          </Notice>
        )}
        {status.phase === 'failed' && (
          <Notice tone="danger" title={t('mic.notice.failedTitle')}>
            {status.error ?? t('mic.notice.failedDefault')} {t('mic.notice.failedRetry')}
          </Notice>
        )}
        {blocked && status.conflict && (
          <Notice tone="danger" title={t('mic.notice.conflictTitle')}>
            {t('mic.notice.conflictText', {
              processes: status.conflict.processes
                .map((p) => (p.path ? t('mic.notice.conflictProcess', { name: p.name, path: p.path, pid: String(p.pid) }) : t('mic.notice.conflictProcessNoPath', { name: p.name, pid: String(p.pid) })))
                .join('; ')
            })}
            <div className="btn-row" style={{ marginTop: 8 }}>
              <AsyncButton size="small" onRun={() => run(t('mic.run.check'), () => invoke('mic:checkConflict'))}>
                {t('mic.notice.checkAgain')}
              </AsyncButton>
            </div>
          </Notice>
        )}
        {status.safeMode && (
          <Notice tone="info" title={t('mic.notice.safeModeTitle')}>
            {t('mic.notice.safeMode')}
            {status.conflict && status.conflict.processes.length > 0 ? ` ${t('mic.notice.safeModeConflict', { name: status.conflict.processes[0]?.name ?? '' })}` : ''}
          </Notice>
        )}
        {noEngine && (
          <Notice tone="danger" title={t('mic.notice.noEngineTitle')}>
            {status.error}
          </Notice>
        )}
        {status.error && !noEngine && status.phase !== 'failed' && status.phase !== 'restarting' && !blocked && (
          <Notice tone="danger" title={t('mic.notice.problemTitle')}>
            {plainMicEngineError(status.error, t)}
          </Notice>
        )}
        {status.engineWarning && (
          <Notice tone="warn" title={t('mic.notice.engineBuildTitle')}>
            {status.engineWarning}
          </Notice>
        )}
        {micEchoWarnings(s, status.monitoring, t).map((w) => (
          <Notice key={w.title} tone="warn" title={w.title}>
            {w.text}
          </Notice>
        ))}
        {cableMissing && (
          <Notice tone="warn" title={t('mic.notice.cableTitle')}>
            {t('mic.notice.cable')}
          </Notice>
        )}
        {cableMissing && <DependencyCard id="vbcable" /> /* deps */}
      </div>

      <div className="grid cols-2">
        <Card title={t('mic.sound.title')} icon={SlidersHorizontal} actions={<Badge tone={customPending ? 'accent' : 'default'}>{micPresetLabel(preset, t)}</Badge>}>
          <div className="stack">
            <div className="field">
              <span className="label">{t('mic.sound.preset')}</span>
              <Segmented<MicPresetName>
                label={t('mic.sound.presetLabel')}
                value={preset as MicPresetName}
                options={MIC_PRESET_NAMES.map((n) => ({ value: n, label: micPresetLabel(n, t) }))}
                onChange={(name) => void run(t('mic.run.preset'), () => invoke('mic:preset', name))}
              />
              <span className="hint" id="mic-preset-hint">
                {micPresetHint(preset, t)}
              </span>
            </div>
            {s.auto_level ? (
              <MicSlider k="target" label={t('mic.sound.loudness')} hint={t('mic.sound.loudnessHint')} value={s.target} onChange={slider} />
            ) : (
              <MicSlider k="gain" label={t('mic.sound.loudnessFixed')} hint={t('mic.sound.loudnessFixedHint')} value={s.gain} onChange={slider} />
            )}
            <MicSlider k="drive" label={t('mic.sound.drive')} hint={t('mic.sound.driveHint')} value={s.drive} onChange={slider} />
            <MicSlider k="clarity" label={t('mic.sound.clarity')} value={s.clarity} onChange={slider} />
            <MicSlider k="denoise" label={t('mic.sound.denoise')} value={s.denoise} onChange={slider} />
            <SwitchRow title={t('mic.sound.steady')} desc={t('mic.sound.steadyDesc')} checked={s.auto_level} onChange={(v) => change({ auto_level: v })} />
            <SwitchRow title={t('mic.sound.gate')} desc={t('mic.sound.gateDesc')} checked={s.gate} onChange={(v) => change({ gate: v })} />
            {s.gate && <MicSlider k="gate_threshold" label={t('mic.sound.gateThreshold')} value={s.gate_threshold} onChange={slider} />}
            <SwitchRow title={t('mic.sound.callSafe')} desc={t('mic.sound.callSafeDesc')} checked={s.call_safe} onChange={(v) => change({ call_safe: v })} />
            <details className="mic-advanced">
              <summary>{t('mic.sound.advanced')}</summary>
              <div className="stack" style={{ marginTop: 12 }}>
                {s.auto_level && <MicSlider k="gain" label={t('mic.sound.fixedGain')} hint={t('mic.sound.fixedGainHint')} value={s.gain} onChange={slider} />}
                <MicSlider k="threshold" label={t('mic.sound.threshold')} value={s.threshold} onChange={slider} />
                <MicSlider k="ratio" label={t('mic.sound.ratio')} value={s.ratio} onChange={slider} />
                <MicSlider k="makeup" label={t('mic.sound.makeup')} value={s.makeup} onChange={slider} />
                <MicSlider k="gate_range" label={t('mic.sound.gateRange')} hint={t('mic.sound.gateRangeHint')} value={s.gate_range} onChange={slider} />
                <MicSlider k="highpass" label={t('mic.sound.highpass')} hint={t('mic.sound.highpassHint')} value={s.highpass} onChange={slider} />
                <MicSlider k="release" label={t('mic.sound.release')} value={s.release} onChange={slider} />
                <MicSlider k="ceiling" label={t('mic.sound.ceiling')} hint={t('mic.sound.ceilingHint')} value={s.ceiling} onChange={slider} />
                <MicSlider k="max_boost" label={t('mic.sound.maxBoost')} value={s.max_boost} onChange={slider} />
                <MicSlider k="level_speed" label={t('mic.sound.levelSpeed')} hint={t('mic.sound.levelSpeedHint')} value={s.level_speed} onChange={slider} />
              </div>
            </details>
          </div>
        </Card>

        <div className="stack">
          <MicLive running={status.running} />
          <Card
            title={t('mic.devices.title')}
            icon={Mic}
            actions={
              <AsyncButton size="small" icon={RefreshCw} disabled={blocked || noEngine || busy || status.running} onRun={() => run(t('mic.run.refresh'), () => invoke('mic:refreshDevices'))}>
                {t('mic.devices.refresh')}
              </AsyncButton>
            }
          >
            <div className="stack">
              {devices === null && <p className="muted small">{t('mic.devices.waiting')}</p>}
              <DevicePicker label={t('mic.devices.mic')} value={s.input_name} options={devices?.inputs ?? []} onChange={(v) => change({ input_name: v })} />
              <DevicePicker
                label={t('mic.devices.sendTo')}
                value={s.output_name}
                options={sendTo.usable}
                unusable={sendTo.other}
                onChange={(v) => change({ output_name: v })}
                hint={t('mic.devices.sendToHint')}
              />
              <SwitchRow
                title={t('mic.devices.hear')}
                desc={t('mic.devices.hearDesc')}
                checked={status.monitoring}
                disabled={!status.running}
                onChange={(v) => void run(t('mic.run.hearYourself'), () => invoke('mic:monitor', v))}
              />
              <DevicePicker label={t('mic.devices.headphones')} value={s.monitor_name} options={devices?.outputs ?? []} onChange={(v) => change({ monitor_name: v })} />
              <p className="faint small" style={{ margin: 0 }}>
                {t('mic.devices.nextStart')}
              </p>
            </div>
          </Card>
        </div>
      </div>

      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <Card title={t('mic.startup.title')} icon={Power}>
          <div className="stack tight">
            <SwitchRow
              title={t('mic.startup.processing')}
              checked={app.startProcessing}
              onChange={(v) => void run(t('mic.run.save'), () => invoke('mic:saveApp', { startProcessing: v }))}
            />
            <SwitchRow
              title={t('mic.startup.minimised')}
              desc={t('mic.startup.minimisedDesc')}
              checked={app.startMinimised}
              onChange={(v) => void run(t('mic.run.save'), () => invoke('mic:saveApp', { startMinimised: v }))}
            />
          </div>
        </Card>
        <Card title={t('mic.import.title')} icon={FileInput}>
          <div className="stack">
            <Field label={t('mic.import.file')} htmlFor={importId} hint={t('mic.import.fileHint')}>
              <div className="row">
                <input id={importId} className="input" style={{ flex: 1 }} value={importPath} placeholder="C:\Users\...\mic-boost\settings.json" onChange={(e) => setImportPath(e.target.value)} />
                <Button
                  size="small"
                  icon={FileInput}
                  onClick={() => void run(t('mic.run.chooseFile'), () => invoke('mic:browse', 'import')).then((p) => p && setImportPath(p))}
                >
                  {t('mic.import.browse')}
                </Button>
              </div>
            </Field>
            <div className="btn-row">
              <AsyncButton
                icon={FileInput}
                onRun={async () => {
                  const r = await run(t('mic.run.import'), () => invoke('mic:import', importPath.trim() === '' ? null : importPath.trim()), t('mic.run.imported'))
                  if (r) setImportResult(r)
                }}
              >
                {t('mic.import.button')}
              </AsyncButton>
            </div>
            {importResult && (
              <Notice tone="ok" title={t('mic.import.done', { count: importResult.imported })}>
                {importResult.extraKeys.length > 0 ? `${t('mic.import.kept', { keys: importResult.extraKeys.join(', ') })} ` : ''}
                {importResult.clamped.length > 0
                  ? `${t('mic.import.clamped', { items: importResult.clamped.map((c) => t('mic.import.clampItem', { key: c.key, requested: fmt.number(c.requested), applied: fmt.number(c.applied) })).join(', ') })} `
                  : ''}
                {importResult.missing.length > 0 ? `${t('mic.import.missing', { keys: importResult.missing.join(', ') })} ` : ''}
                {importResult.notes.join(' ')}
              </Notice>
            )}
            {snap.extraKeys.length > 0 && <p className="small muted">{t('mic.import.unknownKeys', { keys: snap.extraKeys.join(', ') })}</p>}
            <Field label={t('mic.import.engine')} htmlFor={engineId} hint={status.engine.path ? t('mic.import.engineUsing', { path: status.engine.path }) : t('mic.import.engineEmpty')}>
              <div className="row">
                <input id={engineId} className="input" style={{ flex: 1 }} value={enginePath} placeholder="micboost-engine.exe" onChange={(e) => setEnginePath(e.target.value)} />
                <Button size="small" onClick={() => void run(t('mic.run.chooseFile'), () => invoke('mic:browse', 'engine')).then((p) => p && setEnginePath(p))}>
                  {t('mic.import.browse')}
                </Button>
                <Button size="small" onClick={() => void run(t('mic.run.save'), () => invoke('mic:saveApp', { enginePath: enginePath.trim() === '' ? null : enginePath.trim() }), t('mic.run.enginePathSaved'))}>
                  {t('mic.import.save')}
                </Button>
              </div>
            </Field>
            <p className="faint small" style={{ margin: 0 }}>
              <AudioLines size={13} aria-hidden="true" style={{ verticalAlign: '-2px' }} /> {rich(t('mic.import.engineFile', keep('path')), { path: <span className="mono">{snap.engineSettingsPath}</span> })}
              {status.engineVersion ? ` ${t('mic.import.engineVersion', { version: status.engineVersion })}` : ''}
            </p>
          </div>
        </Card>
      </div>
      <p className="sr-only" aria-live="polite" role="status">
        {status.running ? t('mic.status.on') : t('mic.status.off')}
      </p>
    </div>
  )
}
