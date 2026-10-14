import { useMemo, useState, type DragEvent, type ReactNode } from 'react'
import { AlertTriangle, ArrowLeft, ArrowRight, FilePlus2, FolderPlus, Keyboard, Play, Repeat, Search, Shuffle, SkipForward, Square, Star, Volume2 } from 'lucide-react'
import { normaliseVolume, SOUND_ROUTE_LABELS } from '../../../../shared/audio-hub'
import { SOUND_COLORS, type AddSoundsResult, type ImportFolderResult, type Sound, type SoundColor, type SoundRoute, type SoundsSnapshot } from '../../../../shared/sounds'
import { invoke } from '../../api'
import { AsyncButton, Button, CheckRow, Field, HotkeyInput, Notice } from '../../components/ui'
import { pretty } from '../../format'
import { SoundEditor, fmtMs } from './SoundEditor'

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

const DRAG_TYPE = 'application/x-gcc-sound'
const CATEGORY_DRAG_TYPE = 'application/x-gcc-category'
const COLOR_NAMES: Record<SoundColor, string> = { violet: 'Violet', cyan: 'Cyan', green: 'Green', amber: 'Amber', red: 'Red', pink: 'Pink', blue: 'Blue', slate: 'Slate' }

const ROUTE_TAG: Record<SoundRoute, string | null> = { both: null, headphones: 'You only', mic: 'Call only' }

function Pad({
  sound,
  playing,
  missing,
  problem,
  onPlay,
  onStop,
  onEdit,
  onFavourite,
  onDropOn
}: {
  sound: Sound
  playing: boolean
  missing: boolean
  problem: string | null
  onPlay: () => void
  onStop: () => void
  onEdit: () => void
  onFavourite: () => void
  onDropOn: (draggedId: string) => void
}): ReactNode {
  const [over, setOver] = useState(false)
  const toggle = playing && sound.loop
  return (
    <div
      className={`snd-pad snd-${sound.color} ${playing ? 'is-playing' : ''} ${missing ? 'is-missing' : ''} ${over ? 'is-over' : ''}`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, sound.id)
        e.dataTransfer.effectAllowed = 'move'
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(DRAG_TYPE)) {
          e.preventDefault()
          setOver(true)
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false)
        const id = e.dataTransfer.getData(DRAG_TYPE)
        if (id) {
          e.preventDefault()
          e.stopPropagation()
          onDropOn(id)
        }
      }}
    >
      <button
        type="button"
        className="snd-pad-main"
        disabled={missing}
        aria-label={`${toggle ? 'Stop' : 'Play'} ${sound.name}`}
        aria-pressed={playing}
        onClick={toggle ? onStop : onPlay}
      >
        <span className="snd-pad-name">{sound.name}</span>
        <span className="snd-pad-meta">
          {sound.durationMs !== null && <span className="mono">{fmtMs(sound.durationMs)}</span>}
          {sound.loop && (
            <span title="Loops" className="snd-tag">
              <Repeat size={12} aria-hidden="true" />
              <span className="sr-only">Loops</span>
            </span>
          )}
          {sound.hotkey && (
            <span className={`snd-tag ${problem ? 'bad' : ''}`} title={problem ?? 'Global hotkey'}>
              <Keyboard size={12} aria-hidden="true" />
              {pretty(sound.hotkey)}
            </span>
          )}
          {(sound.trimStartMs !== null || sound.trimEndMs !== null) && <span className="snd-tag">trimmed</span>}
          {ROUTE_TAG[sound.route] && (
            <span className="snd-tag" title={SOUND_ROUTE_LABELS[sound.route]}>
              {ROUTE_TAG[sound.route]}
            </span>
          )}
        </span>
        {missing && (
          <span className="snd-missing">
            <AlertTriangle size={13} aria-hidden="true" /> File missing
          </span>
        )}
      </button>
      <div className="snd-pad-actions">
        <button
          type="button"
          className="btn small icon-only ghost"
          aria-label={`${sound.favourite ? 'Remove from' : 'Add to'} favourites: ${sound.name}`}
          aria-pressed={sound.favourite}
          title={sound.favourite ? 'Remove from favourites' : 'Add to favourites'}
          onClick={onFavourite}
        >
          <Star size={14} aria-hidden="true" fill={sound.favourite ? 'currentColor' : 'none'} />
        </button>
        {playing && (
          <button type="button" className="btn small icon-only ghost" aria-label={`Stop ${sound.name}`} onClick={onStop}>
            <Square size={14} aria-hidden="true" />
          </button>
        )}
        <button type="button" className="btn small ghost" aria-label={`Edit ${sound.name}`} onClick={onEdit}>
          Edit
        </button>
      </div>
    </div>
  )
}

export function Soundboard({ snap, onSnapshot, run }: { snap: SoundsSnapshot; onSnapshot: (s: SoundsSnapshot) => void; run: Run }): ReactNode {
  const { file } = snap
  const [category, setCategory] = useState<string>('all')
  const [query, setQuery] = useState('')
  const [copy, setCopy] = useState(file.settings.copyIntoDataFolder)
  const [editing, setEditing] = useState<string | null>(null)
  const [newCategory, setNewCategory] = useState('')
  const [report, setReport] = useState<AddSoundsResult | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [dropping, setDropping] = useState(false)
  const [folderResult, setFolderResult] = useState<ImportFolderResult | null>(null)
  const [normaliseNote, setNormaliseNote] = useState<string | null>(null)

  const cat = file.categories.find((c) => c.id === category) ?? null
  const categoryId = cat ? cat.id : null
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return file.sounds.filter((s) => (category === 'all' || s.categoryId === category) && (q === '' || s.name.toLowerCase().includes(q)))
  }, [file.sounds, category, query])
  const favourites = useMemo(() => file.sounds.filter((s) => s.favourite), [file.sounds])
  const setFavourite = (s: Sound): void => {
    void run('Favourite', () => invoke('sounds:update', s.id, { favourite: !s.favourite })).then((n) => n && onSnapshot(n))
  }
  /** Peak-based: each shown sound's volume is set so its loudest moment is about -3 dBFS. Sounds that cannot be read are listed, not skipped silently. */
  const normaliseShown = async (): Promise<void> => {
    let done = 0
    const problems: string[] = []
    for (const s of shown) {
      try {
        const peaks = await invoke('sounds:peaks', s.id)
        const r = normaliseVolume(peaks.peaks)
        if (Math.abs(r.volume - s.volume) >= 0.01) {
          const n = await invoke('sounds:update', s.id, { volume: r.volume })
          onSnapshot(n)
          done += 1
        }
      } catch (e) {
        problems.push(`${s.name}: ${(e as Error).message}`)
      }
    }
    setNormaliseNote(`Volume matched on ${done} of ${shown.length} sounds.${problems.length > 0 ? ` Not changed: ${problems.join(' ')}` : ''}`)
  }
  const moveCategory = async (id: string, delta: -1 | 1): Promise<void> => {
    const ids = file.categories.map((c) => c.id)
    const at = ids.indexOf(id)
    const to = at + delta
    if (at < 0 || to < 0 || to >= ids.length) return
    const [item] = ids.splice(at, 1)
    ids.splice(to, 0, item as string)
    const s = await run('Reorder categories', () => invoke('sounds:categoryReorder', ids))
    if (s) onSnapshot(s)
  }
  const dropCategory = async (draggedId: string, ontoId: string): Promise<void> => {
    if (draggedId === ontoId) return
    const ids = file.categories.map((c) => c.id).filter((i) => i !== draggedId)
    ids.splice(ids.indexOf(ontoId), 0, draggedId)
    const s = await run('Reorder categories', () => invoke('sounds:categoryReorder', ids))
    if (s) onSnapshot(s)
  }
  const order = useMemo(() => file.sounds.map((s) => s.id), [file.sounds])
  const editingSound = file.sounds.find((s) => s.id === editing) ?? null

  const afterAdd = (r: { snapshot: SoundsSnapshot; report: AddSoundsResult } | undefined): void => {
    if (!r) return
    onSnapshot(r.snapshot)
    setReport(r.report)
  }
  const play = async (id: string): Promise<void> => {
    const r = await run('Play', () => invoke('sounds:play', id))
    setWarnings(r?.warnings ?? [])
  }
  const playIn = async (mode: 'next' | 'random'): Promise<void> => {
    const r = await run('Play', () => invoke('sounds:playInCategory', categoryId, mode))
    setWarnings(r?.warnings ?? [])
  }
  const move = async (draggedId: string, ontoId: string): Promise<void> => {
    if (draggedId === ontoId) return
    const next = order.filter((i) => i !== draggedId)
    next.splice(next.indexOf(ontoId), 0, draggedId)
    const s = await run('Reorder', () => invoke('sounds:reorder', next))
    if (s) onSnapshot(s)
  }
  const onBoardDrop = async (e: DragEvent): Promise<void> => {
    e.preventDefault()
    setDropping(false)
    const files = Array.from(e.dataTransfer.files)
    if (files.length === 0) return
    const paths = files.map((f) => window.gcc.pathForFile(f))
    const missingPath = paths.filter((p) => p === '').length
    const real = paths.filter((p) => p !== '')
    if (real.length === 0) {
      setReport({ added: [], skipped: [{ path: files[0]?.name ?? 'dropped item', reason: 'it is not a file on disk' }] })
      return
    }
    const r = await run('Add sounds', () => invoke('sounds:addFiles', real, { copy, categoryId }))
    afterAdd(r)
    if (r && missingPath > 0) setReport({ ...r.report, skipped: [...r.report.skipped, { path: `${missingPath} dropped item(s)`, reason: 'not files on disk' }] })
  }

  return (
    <div
      className={`snd-board ${dropping ? 'is-dropping' : ''}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          setDropping(true)
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDropping(false)
      }}
      onDrop={(e) => void onBoardDrop(e)}
    >
      <div className="snd-toolbar">
        <Button variant="primary" icon={FilePlus2} onClick={() => void run('Add sounds', () => invoke('sounds:pickFiles', { copy, categoryId })).then(afterAdd)}>
          Add sounds
        </Button>
        <Button
          icon={FolderPlus}
          title="Adds every sound file in a folder you choose (sub-folders too). Only files already on this PC."
          onClick={() =>
            void run('Add a folder', () => invoke('sounds:importFolder', { copy, categoryId })).then((r) => {
              if (!r) return
              onSnapshot(r.snapshot)
              setFolderResult(r)
              setReport(r.report)
            })
          }
        >
          Add a folder
        </Button>
        <div className="lib-search" style={{ flex: '1 1 180px', maxWidth: 320 }}>
          <Search size={16} aria-hidden="true" />
          <input className="input" type="search" role="searchbox" aria-label="Search sounds" placeholder="Search sounds" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        {shown.length > 0 && (
          <AsyncButton
            icon={Volume2}
            title="Sets each sound shown here to a volume that puts its loudest moment at about -3 dB, so quiet and loud files sound alike. Your files are not changed."
            onRun={normaliseShown}
          >
            Match volumes
          </AsyncButton>
        )}
        <CheckRow
          label="Copy files into the app's data folder"
          desc="Off: the sound stays where it is and is played from there."
          checked={copy}
          onChange={(v) => {
            setCopy(v)
            void run('Save setting', () => invoke('sounds:settings', { copyIntoDataFolder: v })).then((s) => s && onSnapshot(s))
          }}
        />
      </div>

      <div className="lib-chips" role="group" aria-label="Categories">
        <button type="button" className="chip-btn" aria-pressed={category === 'all'} onClick={() => setCategory('all')}>
          All sounds ({file.sounds.length})
        </button>
        {file.categories.map((c) => (
          <button
            key={c.id}
            type="button"
            className={`chip-btn snd-chip snd-${c.color}`}
            aria-pressed={category === c.id}
            draggable
            title="Drag to change the order of the categories"
            onDragStart={(e) => {
              e.dataTransfer.setData(CATEGORY_DRAG_TYPE, c.id)
              e.dataTransfer.effectAllowed = 'move'
            }}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes(CATEGORY_DRAG_TYPE)) e.preventDefault()
            }}
            onDrop={(e) => {
              const id = e.dataTransfer.getData(CATEGORY_DRAG_TYPE)
              if (id) {
                e.preventDefault()
                e.stopPropagation()
                void dropCategory(id, c.id)
              }
            }}
            onClick={() => setCategory(c.id)}
          >
            <span className="snd-chip-dot" aria-hidden="true" />
            {c.name} ({file.sounds.filter((s) => s.categoryId === c.id).length})
          </button>
        ))}
        <form
          className="row"
          style={{ gap: 6 }}
          onSubmit={(e) => {
            e.preventDefault()
            const name = newCategory.trim()
            if (name === '') return
            void run('Add category', () => invoke('sounds:categoryAdd', name)).then((s) => {
              if (!s) return
              onSnapshot(s)
              setNewCategory('')
              const made = s.file.categories.find((c) => c.name === name)
              if (made) setCategory(made.id)
            })
          }}
        >
          <input className="input" style={{ height: 30, minHeight: 30, width: 150 }} placeholder="New category" aria-label="New category name" maxLength={40} value={newCategory} onChange={(e) => setNewCategory(e.target.value)} />
          <Button size="small" type="submit" disabled={newCategory.trim() === ''}>
            Add
          </Button>
        </form>
      </div>

      {cat && (
        <div className="snd-catbar">
          <Field label="Category name" htmlFor="snd-catname">
            <input
              id="snd-catname"
              key={cat.id + cat.name}
              className="input"
              defaultValue={cat.name}
              maxLength={40}
              onBlur={(e) => {
                const v = e.target.value.trim()
                if (v !== '' && v !== cat.name) void run('Rename category', () => invoke('sounds:categoryUpdate', cat.id, { name: v })).then((s) => s && onSnapshot(s))
              }}
            />
          </Field>
          <Field label="Play next hotkey">
            <div className="row" style={{ gap: 6 }}>
              <HotkeyInput value={cat.nextHotkey ?? 'None'} label="Play next hotkey" onChange={(a) => void run('Hotkey', () => invoke('sounds:categoryUpdate', cat.id, { nextHotkey: a })).then((s) => s && onSnapshot(s))} />
              <Button size="small" variant="ghost" disabled={cat.nextHotkey === null} onClick={() => void run('Hotkey', () => invoke('sounds:categoryUpdate', cat.id, { nextHotkey: null })).then((s) => s && onSnapshot(s))}>
                Clear
              </Button>
            </div>
          </Field>
          <Field label="Play random hotkey">
            <div className="row" style={{ gap: 6 }}>
              <HotkeyInput value={cat.randomHotkey ?? 'None'} label="Play random hotkey" onChange={(a) => void run('Hotkey', () => invoke('sounds:categoryUpdate', cat.id, { randomHotkey: a })).then((s) => s && onSnapshot(s))} />
              <Button size="small" variant="ghost" disabled={cat.randomHotkey === null} onClick={() => void run('Hotkey', () => invoke('sounds:categoryUpdate', cat.id, { randomHotkey: null })).then((s) => s && onSnapshot(s))}>
                Clear
              </Button>
            </div>
          </Field>
          <div className="field">
            <span className="label" id="snd-catcolour">
              Category colour
            </span>
            <div className="row" role="radiogroup" aria-labelledby="snd-catcolour" style={{ gap: 6, flexWrap: 'wrap' }}>
              {SOUND_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={c === cat.color}
                  aria-label={COLOR_NAMES[c]}
                  className={`snd-swatch snd-${c}`}
                  onClick={() => void run('Category colour', () => invoke('sounds:categoryUpdate', cat.id, { color: c })).then((s) => s && onSnapshot(s))}
                />
              ))}
            </div>
          </div>
          <div className="row" style={{ gap: 8, alignSelf: 'end' }}>
            <Button size="small" icon={ArrowLeft} disabled={file.categories[0]?.id === cat.id} onClick={() => void moveCategory(cat.id, -1)}>
              Move earlier
            </Button>
            <Button size="small" icon={ArrowRight} disabled={file.categories[file.categories.length - 1]?.id === cat.id} onClick={() => void moveCategory(cat.id, 1)}>
              Move later
            </Button>
          </div>
          <div className="row" style={{ gap: 8, alignSelf: 'end' }}>
            <Button size="small" icon={SkipForward} onClick={() => void playIn('next')}>
              Play next
            </Button>
            <Button size="small" icon={Shuffle} onClick={() => void playIn('random')}>
              Play random
            </Button>
            <Button size="small" variant="danger" onClick={() => void run('Delete category', () => invoke('sounds:categoryDelete', cat.id)).then((s) => (s ? (onSnapshot(s), setCategory('all')) : undefined))}>
              Delete category
            </Button>
          </div>
          {file.categories.length > 0 && cat.nextHotkey && snap.hotkeyProblems[`category-next:${cat.id}`] && <span className="small" style={{ color: 'var(--warn)' }}>{snap.hotkeyProblems[`category-next:${cat.id}`]}</span>}
          {cat.randomHotkey && snap.hotkeyProblems[`category-random:${cat.id}`] && <span className="small" style={{ color: 'var(--warn)' }}>{snap.hotkeyProblems[`category-random:${cat.id}`]}</span>}
        </div>
      )}

      {report && (report.added.length > 0 || report.skipped.length > 0) && (
        <Notice tone={report.skipped.length > 0 ? 'warn' : 'ok'} title={`${report.added.length} added${report.skipped.length > 0 ? `, ${report.skipped.length} skipped` : ''}`}>
          {report.skipped.map((s) => (
            <div key={s.path}>
              <span className="mono">{s.path.split(/[\\/]/).pop()}</span>: {s.reason}
            </div>
          ))}
        </Notice>
      )}
      {folderResult && folderResult.folder !== null && (
        <p className="small muted" style={{ margin: 0 }}>
          Read <span className="mono">{folderResult.folder}</span>: {folderResult.found} sound file{folderResult.found === 1 ? '' : 's'} found.
        </p>
      )}
      {normaliseNote && (
        <Notice tone="info" title="Volumes matched">
          {normaliseNote}
        </Notice>
      )}
      {warnings.length > 0 && (
        <Notice tone="warn" title="Played with a problem">
          {warnings.map((w) => (
            <div key={w}>{w}</div>
          ))}
        </Notice>
      )}

      {file.sounds.length === 0 ? (
        <div className="empty snd-empty">
          <h2>Drop sound files here</h2>
          <p className="muted">Or press Add sounds. mp3, wav, ogg, flac, m4a, aac and opus files work. They are your own files; nothing is downloaded or searched for.</p>
        </div>
      ) : shown.length === 0 ? (
        <div className="empty">
          <p className="muted">No sound matches{query ? ` "${query}"` : ''} in this category.</p>
        </div>
      ) : (
        <>
          {favourites.length > 0 && query.trim() === '' && (
            <section aria-label="Favourites">
              <h3 className="snd-section">
                <Star size={15} aria-hidden="true" /> Favourites
              </h3>
              <div className="snd-grid">
                {favourites.map((s) => (
                  <Pad
                    key={s.id}
                    sound={s}
                    playing={snap.playing.includes(s.id)}
                    missing={snap.missing.includes(s.id)}
                    problem={snap.hotkeyProblems[`sound:${s.id}`] ?? null}
                    onPlay={() => void play(s.id)}
                    onStop={() => void run('Stop', () => invoke('sounds:stop', s.id))}
                    onEdit={() => setEditing(s.id)}
                    onFavourite={() => setFavourite(s)}
                    onDropOn={(dragged) => void move(dragged, s.id)}
                  />
                ))}
              </div>
            </section>
          )}
          {favourites.length > 0 && query.trim() === '' && (
            <h3 className="snd-section">{cat ? cat.name : 'All sounds'}</h3>
          )}
          <div className="snd-grid" aria-label="Sounds">
            {shown.map((s) => (
              <Pad
                key={s.id}
                sound={s}
                playing={snap.playing.includes(s.id)}
                missing={snap.missing.includes(s.id)}
                problem={snap.hotkeyProblems[`sound:${s.id}`] ?? null}
                onPlay={() => void play(s.id)}
                onStop={() => void run('Stop', () => invoke('sounds:stop', s.id))}
                onEdit={() => setEditing(s.id)}
                onFavourite={() => setFavourite(s)}
                onDropOn={(dragged) => void move(dragged, s.id)}
              />
            ))}
          </div>
        </>
      )}
      {dropping && (
        <div className="snd-dropveil" aria-hidden="true">
          <Play size={22} /> Drop to add
        </div>
      )}
      {editingSound && (
        <SoundEditor
          sound={editingSound}
          categories={file.categories}
          order={order}
          problem={snap.hotkeyProblems[`sound:${editingSound.id}`] ?? null}
          onClose={() => setEditing(null)}
          onSnapshot={onSnapshot}
          run={run}
        />
      )}
    </div>
  )
}

