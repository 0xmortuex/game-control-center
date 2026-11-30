import { useEffect, useState, type ReactNode } from 'react'
import { Play, Trash2, Volume2 } from 'lucide-react'
import { normaliseVolume, SOUND_ROUTE_LABELS } from '../../../../shared/audio-hub'
import { SOUND_COLORS, SOUND_ROUTES, type Sound, type SoundCategory, type SoundColor, type SoundPatch, type SoundRoute, type SoundsSnapshot, type SoundPeaks } from '../../../../shared/sounds'
import { errorMessage, invoke } from '../../api'
import { useI18n } from '../../i18n'
import { Button, Field, HotkeyInput, Modal, Notice, Spinner, SwitchRow } from '../../components/ui'
import { Waveform } from './Waveform'

export function fmtMs(ms: number): string {
  const s = ms / 1000
  const m = Math.floor(s / 60)
  return `${m}:${(s - m * 60).toFixed(2).padStart(5, '0')}`
}

export function SoundEditor({
  sound,
  categories,
  order,
  problem,
  onClose,
  onSnapshot,
  run
}: {
  sound: Sound
  categories: SoundCategory[]
  order: string[]
  /** Why this sound's hotkey is not active right now. */
  problem: string | null
  onClose: () => void
  onSnapshot: (s: SoundsSnapshot) => void
  run: <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>
}): ReactNode {
  const { t, fmt } = useI18n()
  const [name, setName] = useState(sound.name)
  const [categoryId, setCategoryId] = useState(sound.categoryId)
  const [volume, setVolume] = useState(Math.round(sound.volume * 100))
  const [loop, setLoop] = useState(sound.loop)
  const [color, setColor] = useState<SoundColor>(sound.color)
  const [route, setRoute] = useState<SoundRoute>(sound.route)
  const [favourite, setFavourite] = useState(sound.favourite)
  const [normNote, setNormNote] = useState<string | null>(null)
  const [hotkey, setHotkey] = useState(sound.hotkey)
  const [start, setStart] = useState(sound.trimStartMs)
  const [end, setEnd] = useState(sound.trimEndMs)
  const [wave, setWave] = useState<SoundPeaks | null>(null)
  const [waveError, setWaveError] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)

  useEffect(() => {
    let alive = true
    invoke('sounds:peaks', sound.id).then(
      (p) => alive && setWave(p),
      (e: unknown) => alive && setWaveError(errorMessage(e))
    )
    return () => {
      alive = false
    }
  }, [sound.id])

  const duration = wave?.durationMs ?? sound.durationMs
  const patch: SoundPatch = {}
  if (name.trim() !== sound.name) patch.name = name.trim()
  if (categoryId !== sound.categoryId) patch.categoryId = categoryId
  if (volume / 100 !== sound.volume) patch.volume = volume / 100
  if (loop !== sound.loop) patch.loop = loop
  if (color !== sound.color) patch.color = color
  if (route !== sound.route) patch.route = route
  if (favourite !== sound.favourite) patch.favourite = favourite
  if (hotkey !== sound.hotkey) patch.hotkey = hotkey
  if (start !== sound.trimStartMs) patch.trimStartMs = start
  if (end !== sound.trimEndMs) patch.trimEndMs = end
  const dirty = Object.keys(patch).length > 0
  const at = order.indexOf(sound.id)

  const save = async (): Promise<void> => {
    const snap = await run(t('sounds.run.saveSound'), () => (dirty ? invoke('sounds:update', sound.id, patch) : Promise.resolve(null)))
    if (snap === undefined) return
    if (snap) onSnapshot(snap)
    onClose()
  }
  const move = async (delta: -1 | 1): Promise<void> => {
    const next = [...order]
    const to = at + delta
    if (to < 0 || to >= next.length) return
    const [item] = next.splice(at, 1)
    next.splice(to, 0, item as string)
    const snap = await run(t('sounds.run.moveSound'), () => invoke('sounds:reorder', next))
    if (snap) onSnapshot(snap)
  }

  return (
    <Modal
      title={t('sounds.editor.title', { name: sound.name })}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('sounds.editor.cancel')}
          </Button>
          <Button
            icon={Play}
            disabled={dirty}
            title={dirty ? t('sounds.editor.saveFirst') : t('sounds.editor.playSaved')}
            onClick={() => void run(t('sounds.run.play'), () => invoke('sounds:play', sound.id))}
          >
            {t('sounds.editor.test')}
          </Button>
          <Button variant="primary" disabled={!dirty || name.trim() === ''} onClick={() => void save()}>
            {t('common.save')}
          </Button>
        </>
      }
    >
      <div className="stack" style={{ minWidth: 520 }}>
        <Field label={t('sounds.editor.name')} htmlFor="snd-name">
          <input id="snd-name" className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className="grid cols-2">
          <Field label={t('sounds.editor.category')} htmlFor="snd-cat">
            <select id="snd-cat" className="input" value={categoryId ?? ''} onChange={(e) => setCategoryId(e.target.value === '' ? null : e.target.value)}>
              <option value="">{t('sounds.editor.noCategory')}</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('sounds.volume', { value: fmt.percent(volume) })} htmlFor="snd-vol" hint={t('sounds.editor.volumeHint')}>
            <input id="snd-vol" type="range" min={0} max={200} step={1} value={volume} onChange={(e) => setVolume(Number(e.target.value))} />
            <div className="row" style={{ gap: 8, marginTop: 6 }}>
              <Button
                size="small"
                icon={Volume2}
                disabled={!wave}
                title={wave ? t('sounds.editor.matchTitle') : t('sounds.editor.waitingRead')}
                onClick={() => {
                  if (!wave) return
                  try {
                    const r = normaliseVolume(wave.peaks)
                    setVolume(Math.round(r.volume * 100))
                    setNormNote(r.limited ? t('sounds.editor.tooQuiet') : t('sounds.editor.setTo', { value: fmt.percent(Math.round(r.volume * 100)) }))
                  } catch (e) {
                    setNormNote((e as Error).message)
                  }
                }}
              >
                {t('sounds.editor.matchVolume')}
              </Button>
              {normNote && <span className="small muted">{normNote}</span>}
            </div>
          </Field>
        </div>
        <div className="grid cols-2">
          <Field label={t('sounds.editor.playsTo')} htmlFor="snd-route" hint={t('sounds.editor.playsToHint')}>
            <select id="snd-route" className="input" value={route} onChange={(e) => setRoute(e.target.value as SoundRoute)}>
              {SOUND_ROUTES.map((r) => (
                <option key={r} value={r}>
                  {SOUND_ROUTE_LABELS[r]}
                </option>
              ))}
            </select>
          </Field>
          <SwitchRow title={t('sounds.editor.favourite')} desc={t('sounds.editor.favouriteDesc')} checked={favourite} onChange={setFavourite} />
        </div>

        <Field label={t('sounds.editor.hotkey')} hint={t('sounds.editor.hotkeyHint')}>
          <div className="row" style={{ gap: 8 }}>
            <div style={{ flex: 1 }}>
              <HotkeyInput value={hotkey ?? t('sounds.board.none')} label={t('sounds.editor.soundHotkey')} onChange={setHotkey} />
            </div>
            <Button size="small" variant="ghost" disabled={hotkey === null} onClick={() => setHotkey(null)}>
              {t('sounds.board.clear')}
            </Button>
          </div>
          {problem && hotkey === sound.hotkey && <span className="small" style={{ color: 'var(--warn)' }}>{problem}</span>}
        </Field>

        <SwitchRow title={t('sounds.editor.loop')} desc={t('sounds.editor.loopDesc')} checked={loop} onChange={setLoop} />

        <div className="field">
          <span className="label" id="snd-colour">
            {t('sounds.editor.colour')}
          </span>
          <div className="row" role="radiogroup" aria-labelledby="snd-colour" style={{ gap: 8, flexWrap: 'wrap' }}>
            {SOUND_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={c === color}
                aria-label={t(`sounds.color.${c}`)}
                className={`snd-swatch snd-${c}`}
                onClick={() => setColor(c)}
              />
            ))}
          </div>
        </div>

        <div className="field">
          <span className="label">{t('sounds.editor.trim')}</span>
          {waveError && (
            <Notice tone="warn" title={t('sounds.editor.waveFailed')}>
              {waveError}
            </Notice>
          )}
          {!wave && !waveError && (
            <div className="row" style={{ gap: 8 }}>
              <Spinner label={t('sounds.editor.reading')} />
              <span className="small muted">{t('sounds.editor.readingDots')}</span>
            </div>
          )}
          {wave && duration !== null && (
            <>
              <Waveform peaks={wave.peaks} durationMs={duration} startMs={start} endMs={end} onChange={(s, e) => (setStart(s), setEnd(e))} label={t('sounds.editor.waveLabel', { name: sound.name, length: fmtMs(duration) })} />
              <div className="grid cols-2">
                <Field label={t('sounds.editor.start')} htmlFor="snd-start">
                  <input
                    id="snd-start"
                    className="input mono"
                    type="number"
                    min={0}
                    step={0.01}
                    value={start === null ? 0 : (start / 1000).toFixed(2)}
                    onChange={(e) => {
                      const v = Number(e.target.value)
                      setStart(Number.isFinite(v) && v > 0 ? Math.round(v * 1000) : null)
                    }}
                  />
                </Field>
                <Field label={t('sounds.editor.end', { length: fmt.number(duration / 1000, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) })} htmlFor="snd-end">
                  <input
                    id="snd-end"
                    className="input mono"
                    type="number"
                    min={0}
                    step={0.01}
                    value={end === null ? (duration / 1000).toFixed(2) : (end / 1000).toFixed(2)}
                    onChange={(e) => {
                      const v = Number(e.target.value)
                      setEnd(Number.isFinite(v) && v > 0 && v * 1000 < duration ? Math.round(v * 1000) : null)
                    }}
                  />
                </Field>
              </div>
              <span className="small muted">
                {t('sounds.editor.plays', { part: fmtMs((end ?? duration) - (start ?? 0)), total: fmtMs(duration) })}{' '}
                {(start !== null || end !== null) && (
                  <button type="button" className="link-btn" onClick={() => (setStart(null), setEnd(null))}>
                    {t('sounds.editor.resetTrim')}
                  </button>
                )}
              </span>
            </>
          )}
        </div>

        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <Button size="small" disabled={at <= 0} onClick={() => void move(-1)}>
            {t('sounds.board.moveEarlier')}
          </Button>
          <Button size="small" disabled={at < 0 || at >= order.length - 1} onClick={() => void move(1)}>
            {t('sounds.board.moveLater')}
          </Button>
          {!sound.file.copied && (
            <Button size="small" onClick={() => void run(t('sounds.run.copyFile'), () => invoke('sounds:copyIn', sound.id)).then((s) => s && onSnapshot(s))}>
              {t('sounds.editor.copyIn')}
            </Button>
          )}
          <div className="grow" />
          {confirmRemove ? (
            <>
              <span className="small">{sound.file.copied ? t('sounds.editor.confirmRemoveCopy') : t('sounds.editor.confirmRemove')}</span>
              <Button
                size="small"
                variant="danger"
                icon={Trash2}
                onClick={() =>
                  void run(t('sounds.run.removeSound'), () => invoke('sounds:remove', sound.id)).then((s) => {
                    if (s) {
                      onSnapshot(s)
                      onClose()
                    }
                  })
                }
              >
                {t('sounds.editor.yesRemove')}
              </Button>
              <Button size="small" variant="ghost" onClick={() => setConfirmRemove(false)}>
                {t('sounds.editor.no')}
              </Button>
            </>
          ) : (
            <Button size="small" variant="danger" icon={Trash2} onClick={() => setConfirmRemove(true)}>
              {t('sounds.editor.remove')}
            </Button>
          )}
        </div>
        <span className="small faint mono" style={{ overflowWrap: 'anywhere' }}>
          {sound.file.copied ? t('sounds.editor.appCopy', { path: sound.file.path }) : t('sounds.editor.original', { path: sound.file.path })}
        </span>
      </div>
    </Modal>
  )
}
