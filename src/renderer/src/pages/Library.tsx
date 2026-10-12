import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Library, RefreshCw, Search } from 'lucide-react'
import type { GamePreset } from '../../../shared/preset-schema'
import { antiCheatLabel, exeStatus, GENRE_LABELS, presentGenres, sectionPresets, type PresetGenre } from '../../../shared/library'
import type { DetectionResult, LibrarySnapshot } from '../../../shared/types'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Card, Notice, PageHead, Spinner } from '../components/ui'
import { LibraryDetail } from './LibraryDetail'

export const LIBRARY_HEADER = 'Suggestions from public sources, not guarantees. Nothing here promises FPS.'

function PresetCard({ p, installed, hasProfile, confirmed, onOpen }: { p: GamePreset; installed: boolean; hasProfile: boolean; confirmed: Record<string, string>; onOpen: () => void }): ReactNode {
  const status = exeStatus(p, confirmed)
  return (
    <button type="button" className="lib-card" onClick={onOpen} aria-label={`${p.name}. ${GENRE_LABELS[p.genre]}. ${installed ? 'On this PC. ' : ''}Open details.`}>
      <span className="lib-card-title">{p.name}</span>
      <span className="lib-card-meta">
        {GENRE_LABELS[p.genre]}
        {' · '}
        {antiCheatLabel(p)}
      </span>
      <span className="lib-card-badges">
        {installed && <Badge tone="ok">On this PC</Badge>}
        {hasProfile && <Badge tone="accent">Profile exists</Badge>}
        <Badge>{p.confidence === 'high' ? 'High' : p.confidence === 'medium' ? 'Medium' : 'Low'} confidence</Badge>
        {status.kind === 'unconfirmed' && <Badge tone="warn">Unconfirmed program name</Badge>}
      </span>
    </button>
  )
}

function Section({ title, count, children, note }: { title: string; count: number; children: ReactNode; note?: string }): ReactNode {
  if (count === 0) return null
  return (
    <section aria-label={title} className="lib-section">
      <h2 className="lib-section-title">
        {title} <span className="faint">({count})</span>
      </h2>
      {note && <p className="muted small lib-section-note">{note}</p>}
      <div className="lib-grid">{children}</div>
    </section>
  )
}

export function useLibraryData(): {
  snap: LibrarySnapshot | null
  snapError: string | null
  detection: DetectionResult | null
  detectError: string | null
  scanning: boolean
  scan: () => Promise<void>
} {
  const [snap, setSnap] = useState<LibrarySnapshot | null>(null)
  const [snapError, setSnapError] = useState<string | null>(null)
  const [detection, setDetection] = useState<DetectionResult | null>(null)
  const [detectError, setDetectError] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)

  const scan = useCallback(async () => {
    setScanning(true)
    setDetectError(null)
    try {
      setDetection(await invoke('library:detect'))
    } catch (err) {
      setDetectError(errorMessage(err))
    } finally {
      setScanning(false)
    }
  }, [])

  useEffect(() => {
    let alive = true
    invoke('library:get').then(
      (s) => alive && setSnap(s),
      (e: unknown) => alive && setSnapError(errorMessage(e))
    )
    void scan()
    return () => {
      alive = false
    }
  }, [scan])

  return { snap, snapError, detection, detectError, scanning, scan }
}

export function LibraryPage(): ReactNode {
  const { data, focusGameId } = useApp()
  const { snap, snapError, detection, detectError, scanning, scan } = useLibraryData()
  const [query, setQuery] = useState('')
  const [genres, setGenres] = useState<ReadonlySet<PresetGenre>>(new Set())
  const [openId, setOpenId] = useState<string | null>(focusGameId)

  const confirmed = data.library.confirmedExes
  const installedIds = useMemo(() => new Set(detection?.games.map((g) => g.presetId) ?? []), [detection])
  const profileIds = useMemo(() => new Set(data.games.map((g) => g.presetId).filter((x): x is string => typeof x === 'string')), [data.games])
  const presets = useMemo(() => snap?.presets ?? [], [snap])
  const sections = useMemo(() => sectionPresets(presets, installedIds, { query, genres }, confirmed), [presets, installedIds, query, genres, confirmed])
  const shown = sections.installed.length + sections.others.length + sections.generic.length

  const open = presets.find((p) => p.id === openId) ?? null
  if (open) {
    return <LibraryDetail preset={open} detection={detection} onBack={() => setOpenId(null)} />
  }

  const toggleGenre = (g: PresetGenre): void => {
    setGenres((cur) => {
      const next = new Set(cur)
      if (next.has(g)) next.delete(g)
      else next.add(g)
      return next
    })
  }

  return (
    <div className="page">
      <PageHead
        title="Library"
        sub="Ready-made suggestions for each game: what the Control Center can do for it, what players usually need, and where that comes from."
        actions={
          <AsyncButton icon={RefreshCw} onRun={scan}>
            Scan this PC again
          </AsyncButton>
        }
      />
      <Notice tone="info" title={LIBRARY_HEADER}>
        Every entry says what its sources say and how sure it is. Nothing is applied by itself: you tick what you want in a game's detail view and create a profile. Anti-cheat compatibility is "not documented" unless a source says otherwise; it is never "safe".
      </Notice>

      {snapError && (
        <Notice tone="danger" title="The game presets could not be loaded">
          {snapError}
        </Notice>
      )}
      {snap && snap.skipped.length > 0 && (
        <Notice tone="warn" title={`${snap.skipped.length} preset file${snap.skipped.length === 1 ? ' was' : 's were'} skipped because ${snap.skipped.length === 1 ? 'it is' : 'they are'} not valid`}>
          <ul className="lib-problems">
            {snap.skipped.map((s) => (
              <li key={s.file}>
                <span className="mono">{s.file}</span>: {s.reason}
              </li>
            ))}
          </ul>
          The other presets work normally. The same lines are in the helper log.
        </Notice>
      )}
      {snap?.indexNote && (
        <Notice tone="warn" title="The preset index does not match the files">
          {snap.indexNote}
        </Notice>
      )}
      {detectError && (
        <Notice tone="danger" title="Looking for installed games failed">
          {detectError}
        </Notice>
      )}
      {detection && <DetectionNotices detection={detection} />}

      <div className="lib-toolbar">
        <div className="lib-search">
          <Search size={16} aria-hidden="true" />
          <input
            className="input"
            type="search"
            aria-label="Search games by name, genre or program name"
            placeholder="Search by name, genre or program (for example valorant, racing, cs2.exe)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="lib-chips" role="group" aria-label="Filter by genre">
          <button type="button" className="chip-btn" aria-pressed={genres.size === 0} onClick={() => setGenres(new Set())}>
            All
          </button>
          {presentGenres(presets).map((g) => (
            <button key={g} type="button" className="chip-btn" aria-pressed={genres.has(g)} onClick={() => toggleGenre(g)}>
              {GENRE_LABELS[g]}
            </button>
          ))}
        </div>
      </div>

      {!snap && !snapError ? (
        <div className="row">
          <Spinner label="Loading presets" /> <span className="muted">Loading the game presets</span>
        </div>
      ) : (
        <>
          <div className="small muted" role="status">
            {scanning ? 'Looking for installed games...' : `${shown} entr${shown === 1 ? 'y' : 'ies'} shown.${presets.some((p) => p.confidence === 'high') ? '' : ' No entry is rated high confidence: every one is Medium or Low.'}`}
          </div>
          <Section title="Installed on this PC" count={sections.installed.length} note="Found by reading launcher manifests and standard install folders. Nothing is started or changed.">
            {sections.installed.map((p) => (
              <PresetCard key={p.id} p={p} installed hasProfile={profileIds.has(p.id)} confirmed={confirmed} onOpen={() => setOpenId(p.id)} />
            ))}
          </Section>
          <Section title="Other games" count={sections.others.length}>
            {sections.others.map((p) => (
              <PresetCard key={p.id} p={p} installed={false} hasProfile={profileIds.has(p.id)} confirmed={confirmed} onOpen={() => setOpenId(p.id)} />
            ))}
          </Section>
          <Section title="Any game of this kind" count={sections.generic.length} note="For a game this library does not know: attach one of these to the game's program from the list of running programs.">
            {sections.generic.map((p) => (
              <PresetCard key={p.id} p={p} installed={false} hasProfile={profileIds.has(p.id)} confirmed={confirmed} onOpen={() => setOpenId(p.id)} />
            ))}
          </Section>
          {shown === 0 && (
            <div className="empty">
              <Library size={22} aria-hidden="true" />
              <p>No game matches "{query}"{genres.size > 0 ? ' in the chosen genres' : ''}. Try a shorter name, or clear the genre filter.</p>
            </div>
          )}
        </>
      )}
    </div>
  )
}

/** Plain-words explanation when detection finds little or nothing. */
export function DetectionNotices({ detection }: { detection: DetectionResult }): ReactNode {
  const steam = detection.launchers.find((l) => l.launcher === 'steam')
  return (
    <>
      {detection.games.length === 0 && (
        <Notice tone="info" title="No library game was found on this PC">
          Detection reads Steam's library files and the standard folders of Epic, Riot, Battle.net, the EA app, Ubisoft Connect, Roblox and the Minecraft launcher. It found none of the games in this library. Games installed somewhere else are not seen; you can still open any game below and confirm its program yourself.
          {steam && !steam.found && ` Steam: ${steam.detail}`}
        </Notice>
      )}
      {detection.games.length > 0 && steam && !steam.found && (
        <Notice tone="info" title="Steam was not found">
          {steam.detail} Games from other launchers were still checked.
        </Notice>
      )}
      {detection.problems.length > 0 && (
        <Card title="Things detection could not read" className="lib-problem-card">
          <ul className="lib-problems">
            {detection.problems.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        </Card>
      )}
    </>
  )
}
