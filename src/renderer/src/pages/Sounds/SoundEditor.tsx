import { useEffect, useState, type ReactNode } from 'react'
import { Play, Trash2, Volume2 } from 'lucide-react'
import { normaliseVolume, SOUND_ROUTE_LABELS } from '../../../../shared/audio-hub'
import { SOUND_COLORS, SOUND_ROUTES, type Sound, type SoundCategory, type SoundColor, type SoundPatch, type SoundRoute, type SoundsSnapshot, type SoundPeaks } from '../../../../shared/sounds'
import { errorMessage, invoke } from '../../api'
import { Button, Field, HotkeyInput, Modal, Notice, Spinner, SwitchRow } from '../../components/ui'
import { Waveform } from './Waveform'

export function fmtMs(ms: number): string {
  const s = ms / 1000
  const m = Math.floor(s / 60)
  return `${m}:${(s - m * 60).toFixed(2).padStart(5, '0')}`
}

const COLOR_NAMES: Record<SoundColor, string> = {
  violet: 'Violet',
  cyan: 'Cyan',
  green: 'Green',
  amber: 'Amber',
  red: 'Red',
  pink: 'Pink',
  blue: 'Blue',
  slate: 'Slate'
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
    const snap = await run('Save sound', () => (dirty ? invoke('sounds:update', sound.id, patch) : Promise.resolve(null)))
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
    const snap = await run('Move sound', () => invoke('sounds:reorder', next))
    if (snap) onSnapshot(snap)
  }

  return (
    <Modal
      title={`Edit sound: ${sound.name}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            icon={Play}
            disabled={dirty}
            title={dirty ? 'Save first: the sound plays as it is saved' : 'Play it as saved'}
            onClick={() => void run('Play', () => invoke('sounds:play', sound.id))}
          >
            Test
          </Button>
          <Button variant="primary" disabled={!dirty || name.trim() === ''} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="stack" style={{ minWidth: 520 }}>
        <Field label="Name" htmlFor="snd-name">
          <input id="snd-name" className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className="grid cols-2">
          <Field label="Category" htmlFor="snd-cat">
            <select id="snd-cat" className="input" value={categoryId ?? ''} onChange={(e) => setCategoryId(e.target.value === '' ? null : e.target.value)}>
              <option value="">None (All sounds only)</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label={`Volume ${volume}%`} htmlFor="snd-vol" hint="Above 100% boosts a quiet file. On top of the master and output volumes.">
            <input id="snd-vol" type="range" min={0} max={200} step={1} value={volume} onChange={(e) => setVolume(Number(e.target.value))} />
            <div className="row" style={{ gap: 8, marginTop: 6 }}>
              <Button
                size="small"
                icon={Volume2}
                disabled={!wave}
                title={wave ? 'Set the volume so the loudest moment of this sound lands at about -3 dB' : 'Waiting for the file to be read'}
                onClick={() => {
                  if (!wave) return
                  try {
                    const r = normaliseVolume(wave.peaks)
                    setVolume(Math.round(r.volume * 100))
                    setNormNote(r.limited ? 'This file is very quiet: the volume reached the 200% limit and it may still sound quiet.' : `Set to ${Math.round(r.volume * 100)}%.`)
                  } catch (e) {
                    setNormNote((e as Error).message)
                  }
                }}
              >
                Match volume
              </Button>
              {normNote && <span className="small muted">{normNote}</span>}
            </div>
          </Field>
        </div>
        <div className="grid cols-2">
          <Field label="Plays to" htmlFor="snd-route" hint="Headphones only is for sounds you want for yourself. Microphone cable only is for the call alone.">
            <select id="snd-route" className="input" value={route} onChange={(e) => setRoute(e.target.value as SoundRoute)}>
              {SOUND_ROUTES.map((r) => (
                <option key={r} value={r}>
                  {SOUND_ROUTE_LABELS[r]}
                </option>
              ))}
            </select>
          </Field>
          <SwitchRow title="Favourite" desc="Shown in the favourites row at the top of the board." checked={favourite} onChange={setFavourite} />
        </div>

        <Field label="Hotkey" hint="A global shortcut. It starts the sound; Windows cannot report when you let go, so there is no play-while-held.">
          <div className="row" style={{ gap: 8 }}>
            <div style={{ flex: 1 }}>
              <HotkeyInput value={hotkey ?? 'None'} label="Sound hotkey" onChange={setHotkey} />
            </div>
            <Button size="small" variant="ghost" disabled={hotkey === null} onClick={() => setHotkey(null)}>
              Clear
            </Button>
          </div>
          {problem && hotkey === sound.hotkey && <span className="small" style={{ color: 'var(--warn)' }}>{problem}</span>}
        </Field>

        <SwitchRow title="Loop" desc="Repeats until you press Stop all or stop this sound." checked={loop} onChange={setLoop} />

        <div className="field">
          <span className="label" id="snd-colour">
            Colour
          </span>
          <div className="row" role="radiogroup" aria-labelledby="snd-colour" style={{ gap: 8, flexWrap: 'wrap' }}>
            {SOUND_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={c === color}
                aria-label={COLOR_NAMES[c]}
                className={`snd-swatch snd-${c}`}
                onClick={() => setColor(c)}
              />
            ))}
          </div>
        </div>

        <div className="field">
          <span className="label">Trim: play only a part</span>
          {waveError && (
            <Notice tone="warn" title="The waveform could not be shown">
              {waveError}
            </Notice>
          )}
          {!wave && !waveError && (
            <div className="row" style={{ gap: 8 }}>
              <Spinner label="Reading the file" />
              <span className="small muted">Reading the file...</span>
            </div>
          )}
          {wave && duration !== null && (
            <>
              <Waveform peaks={wave.peaks} durationMs={duration} startMs={start} endMs={end} onChange={(s, e) => (setStart(s), setEnd(e))} label={`Waveform of ${sound.name}, ${fmtMs(duration)} long`} />
              <div className="grid cols-2">
                <Field label="Start (seconds)" htmlFor="snd-start">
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
                <Field label={`End (seconds, file is ${(duration / 1000).toFixed(2)})`} htmlFor="snd-end">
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
                Plays {fmtMs((end ?? duration) - (start ?? 0))} of {fmtMs(duration)}.{' '}
                {(start !== null || end !== null) && (
                  <button type="button" className="link-btn" onClick={() => (setStart(null), setEnd(null))}>
                    Reset trim
                  </button>
                )}
              </span>
            </>
          )}
        </div>

        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <Button size="small" disabled={at <= 0} onClick={() => void move(-1)}>
            Move earlier
          </Button>
          <Button size="small" disabled={at < 0 || at >= order.length - 1} onClick={() => void move(1)}>
            Move later
          </Button>
          {!sound.file.copied && (
            <Button size="small" onClick={() => void run('Copy file', () => invoke('sounds:copyIn', sound.id)).then((s) => s && onSnapshot(s))}>
              Copy file into the app folder
            </Button>
          )}
          <div className="grow" />
          {confirmRemove ? (
            <>
              <span className="small">{sound.file.copied ? 'Remove and delete the app’s copy?' : 'Remove from the soundboard? (your file stays)'}</span>
              <Button
                size="small"
                variant="danger"
                icon={Trash2}
                onClick={() =>
                  void run('Remove sound', () => invoke('sounds:remove', sound.id)).then((s) => {
                    if (s) {
                      onSnapshot(s)
                      onClose()
                    }
                  })
                }
              >
                Yes, remove
              </Button>
              <Button size="small" variant="ghost" onClick={() => setConfirmRemove(false)}>
                No
              </Button>
            </>
          ) : (
            <Button size="small" variant="danger" icon={Trash2} onClick={() => setConfirmRemove(true)}>
              Remove
            </Button>
          )}
        </div>
        <span className="small faint mono" style={{ overflowWrap: 'anywhere' }}>
          {sound.file.path} {sound.file.copied ? '(the app’s copy)' : '(your original file, used in place)'}
        </span>
      </div>
    </Modal>
  )
}
