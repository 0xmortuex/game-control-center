import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Headphones, Keyboard, RefreshCw, Speaker, Waves } from 'lucide-react'
import { resolveOutput, type OutputDevice, type OutputRole } from '../../../../shared/sound-devices'
import { DUCK_LIMITS, type OutputSettings, type SoundsOutputs, type SoundsSettingsPatch, type SoundsSnapshot } from '../../../../shared/sounds'
import { errorMessage, invoke } from '../../api'
import { useI18n, useT } from '../../i18n'
import { AsyncButton, Badge, Button, Card, Field, HotkeyInput, Notice, Segmented, SwitchRow } from '../../components/ui'

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

/** What the page needs to save a sounds setting: the patch goes through the main process and the new snapshot comes back. */
export function useSoundSettings(onSnapshot: (s: SoundsSnapshot) => void, run: Run): (patch: SoundsSettingsPatch) => void {
  const t = useT()
  return useCallback(
    (patch: SoundsSettingsPatch): void => {
      void run(t('sounds.run.saveSetting'), () => invoke('sounds:settings', patch)).then((n) => n && onSnapshot(n))
    },
    [onSnapshot, run, t]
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
  const { t, fmt } = useI18n()
  const real = (devices ?? []).filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications')
  const resolution = devices === null ? null : resolveOutput(role, { deviceId: out.deviceId, deviceLabel: out.deviceLabel }, devices, t)
  const id = `out-${role}`
  return (
    <Card title={title} icon={icon}>
      <p className="muted small" style={{ marginTop: 0 }}>
        {desc}
      </p>
      <SwitchRow title={t('sounds.out.playHere')} checked={out.enabled} onChange={(enabled) => onChange({ ...out, enabled })} />
      <div className="stack" style={{ opacity: out.enabled ? 1 : 0.55 }}>
        <Field label={t('sounds.out.device')} htmlFor={`${id}-dev`}>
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
            <option value="">{role === 'cable' ? t('sounds.out.autoCable') : t('sounds.out.winDefault')}</option>
            {out.deviceId !== null && !real.some((d) => d.deviceId === out.deviceId) && (
              <option value={out.deviceId}>{t('sounds.out.notConnected', { device: out.deviceLabel ?? out.deviceId })}</option>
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
              <Badge tone="ok">{t('sounds.out.using', { device: resolution.label })}</Badge>
            ) : (
              <Notice tone="warn" title={t('sounds.out.willNotPlay')}>
                {resolution.problem}
              </Notice>
            )}
          </div>
        )}
        <Field label={t('sounds.volume', { value: fmt.percent(Math.round(out.volume * 100)) })} htmlFor={`${id}-vol`}>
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
  const { t, fmt } = useI18n()
  const s = snap.file.settings
  const [master, setMaster] = useState(Math.round(s.masterVolume * 100))
  useEffect(() => setMaster(Math.round(s.masterVolume * 100)), [s.masterVolume])
  return (
    <Card
      title={t('sounds.master.title')}
      icon={Waves}
      actions={
        <AsyncButton size="small" icon={RefreshCw} onRun={refresh}>
          {t('sounds.master.refresh')}
        </AsyncButton>
      }
    >
      <div className="grid cols-2">
        <Field label={t('sounds.master.volume', { value: fmt.percent(master) })} htmlFor="snd-master" hint={t('sounds.master.volumeHint')}>
          <input id="snd-master" type="range" min={0} max={100} step={1} value={master} onChange={(e) => setMaster(Number(e.target.value))} onPointerUp={() => save({ masterVolume: master / 100 })} onKeyUp={() => save({ masterVolume: master / 100 })} />
        </Field>
        <div className="field">
          <span className="label">{t('sounds.master.overlapLabel')}</span>
          <Segmented
            label={t('sounds.master.overlap')}
            value={s.overlap}
            onChange={(overlap) => save({ overlap })}
            options={[
              { value: 'stop-previous', label: t('sounds.master.stopPrevious') },
              { value: 'layer', label: t('sounds.master.layer') }
            ]}
          />
        </div>
      </div>
      {error && (
        <div style={{ marginTop: 12 }}>
          <Notice tone="danger" title={t('sounds.master.listFailed')}>
            {error}
          </Notice>
        </div>
      )}
      {labelsHidden && (
        <div style={{ marginTop: 12 }}>
          <Notice tone="warn" title={t('sounds.master.namesHidden')}>
            {t('sounds.master.namesHiddenBody')}
          </Notice>
        </div>
      )}
      {snap.engine.state === 'error' && snap.engine.message && (
        <div style={{ marginTop: 12 }}>
          <Notice tone="danger" title={t('sounds.master.playerStopped')}>
            {snap.engine.message}
          </Notice>
        </div>
      )}
    </Card>
  )
}

/** Where sounds go: the virtual cable (the call hears it) and your headphones (you hear it). */
export function SoundOutputs({ snap, save, devices }: { snap: SoundsSnapshot; save: (patch: SoundsSettingsPatch) => void; devices: OutputDevice[] | null }): ReactNode {
  const t = useT()
  const s = snap.file.settings
  return (
    <div className="grid cols-2">
      <OutputCard
        role="cable"
        title={t('sounds.out.cableTitle')}
        icon={Speaker}
        desc={t('sounds.out.cableDesc')}
        out={s.cable}
        devices={devices}
        onChange={(cable) => save({ cable })}
      />
      <OutputCard
        role="headphones"
        title={t('sounds.out.phonesTitle')}
        icon={Headphones}
        desc={t('sounds.out.phonesDesc')}
        out={s.headphones}
        devices={devices}
        onChange={(headphones) => save({ headphones })}
      />
    </div>
  )
}

/** "Duck the mic while a sound plays": the amount and the speed. The switch is the same setting the soundboard has always had. */
export function DuckingCard({ snap, save, micRunning }: { snap: SoundsSnapshot; save: (patch: SoundsSettingsPatch) => void; micRunning: boolean }): ReactNode {
  const { t, fmt } = useI18n()
  const s = snap.file.settings
  const [amount, setAmount] = useState(s.duckAmountDb)
  const [attack, setAttack] = useState(s.duckAttackMs)
  const [release, setRelease] = useState(s.duckReleaseMs)
  useEffect(() => setAmount(s.duckAmountDb), [s.duckAmountDb])
  useEffect(() => setAttack(s.duckAttackMs), [s.duckAttackMs])
  useEffect(() => setRelease(s.duckReleaseMs), [s.duckReleaseMs])
  const L = DUCK_LIMITS
  return (
    <Card title={t('sounds.duck.title')} icon={Waves} actions={snap.ducked ? <Badge tone="accent" live>{t('sounds.duck.micLowered')}</Badge> : undefined}>
      <SwitchRow
        title={t('sounds.duck.switch')}
        desc={t('sounds.duck.switchDesc')}
        checked={s.duckVoice}
        onChange={(duckVoice) => save({ duckVoice })}
      />
      <div className="stack" style={{ opacity: s.duckVoice ? 1 : 0.55, marginTop: 8 }}>
        <Field label={t('sounds.duck.amount', { db: fmt.number(amount) })} htmlFor="duck-amount" hint={t('sounds.duck.amountHint')}>
          <input id="duck-amount" type="range" min={L.amountDb.min} max={L.amountDb.max} step={1} value={amount} disabled={!s.duckVoice} onChange={(e) => setAmount(Number(e.target.value))} onPointerUp={() => save({ duckAmountDb: amount })} onKeyUp={() => save({ duckAmountDb: amount })} />
        </Field>
        <div className="grid cols-2">
          <Field label={t('sounds.duck.attack', { ms: fmt.number(attack) })} htmlFor="duck-attack">
            <input id="duck-attack" type="range" min={L.attackMs.min} max={500} step={10} value={Math.min(attack, 500)} disabled={!s.duckVoice} onChange={(e) => setAttack(Number(e.target.value))} onPointerUp={() => save({ duckAttackMs: attack })} onKeyUp={() => save({ duckAttackMs: attack })} />
          </Field>
          <Field label={t('sounds.duck.release', { ms: fmt.number(release) })} htmlFor="duck-release">
            <input id="duck-release" type="range" min={L.releaseMs.min} max={2000} step={50} value={Math.min(release, 2000)} disabled={!s.duckVoice} onChange={(e) => setRelease(Number(e.target.value))} onPointerUp={() => save({ duckReleaseMs: release })} onKeyUp={() => save({ duckReleaseMs: release })} />
          </Field>
        </div>
        {s.duckVoice && !micRunning && (
          <p className="small muted" style={{ margin: 0 }}>
            {t('sounds.duck.micStopped')}
          </p>
        )}
      </div>
    </Card>
  )
}

/** The sound hotkeys: the master switch, Stop all, and why any of them is not active. */
export function SoundHotkeysCard({ snap, save }: { snap: SoundsSnapshot; save: (patch: SoundsSettingsPatch) => void }): ReactNode {
  const t = useT()
  const s = snap.file.settings
  return (
    <Card title={t('sounds.hk.title')} icon={Keyboard}>
      <SwitchRow title={t('sounds.hk.on')} desc={t('sounds.hk.onDesc')} checked={s.hotkeysEnabled} onChange={(hotkeysEnabled) => save({ hotkeysEnabled })} />
      <SwitchRow title={t('sounds.hk.always')} desc={t('sounds.hk.alwaysDesc')} checked={s.hotkeysAlways} onChange={(hotkeysAlways) => save({ hotkeysAlways })} />
      <Field label={t('sounds.hk.stopAll')}>
        <div className="row" style={{ gap: 8 }}>
          <div style={{ flex: 1 }}>
            <HotkeyInput value={s.stopAllHotkey ?? t('sounds.board.none')} label={t('sounds.hk.stopAll')} onChange={(stopAllHotkey) => save({ stopAllHotkey })} />
          </div>
          <Button size="small" variant="ghost" disabled={s.stopAllHotkey === null} onClick={() => save({ stopAllHotkey: null })}>
            {t('sounds.board.clear')}
          </Button>
        </div>
      </Field>
      {snap.hotkeysNote && (
        <div style={{ marginTop: 10 }}>
          <Notice tone="info" title={t('sounds.hk.notRegistered')}>
            {snap.hotkeysNote}
          </Notice>
        </div>
      )}
      {Object.entries(snap.hotkeyProblems)
        .filter(([, p]) => p !== null && snap.hotkeysActive)
        .map(([k, p]) => (
          <div key={k} style={{ marginTop: 10 }}>
            <Notice tone="warn" title={t('sounds.hk.notActive')}>
              {p}
            </Notice>
          </div>
        ))}
      <p className="small muted" style={{ marginBottom: 0 }}>
        {t('sounds.hk.note')}
      </p>
    </Card>
  )
}
