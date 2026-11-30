import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Library, RefreshCw, Search } from 'lucide-react'
import type { GamePreset } from '../../../shared/preset-schema'
import { antiCheatLabel, exeStatus, genreLabel, presentGenres, sectionPresets, type PresetGenre } from '../../../shared/library'
import type { DetectionResult, ExeCandidate, LibrarySnapshot, UnmatchedSteamApp } from '../../../shared/types'
import { buildWeakNameIndex, weakReason } from '../../../shared/weak-names'
import { errorMessage, invoke } from '../api'
import { useT } from '../i18n'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, Modal, Notice, PageHead, Spinner } from '../components/ui'
import { LibraryDetail } from './LibraryDetail'

function PresetCard({ p, installed, hasProfile, confirmed, onOpen }: { p: GamePreset; installed: boolean; hasProfile: boolean; confirmed: Record<string, string>; onOpen: () => void }): ReactNode {
  const t = useT()
  const status = exeStatus(p, confirmed)
  const genre = genreLabel(p.genre, t)
  return (
    <button type="button" className="lib-card" onClick={onOpen} aria-label={installed ? t('library.cardAriaInstalled', { name: p.name, genre }) : t('library.cardAria', { name: p.name, genre })}>
      <span className="lib-card-title">{p.name}</span>
      <span className="lib-card-meta">
        {genre}
        {' · '}
        {antiCheatLabel(p, t)}
      </span>
      <span className="lib-card-badges">
        {installed && <Badge tone="ok">{t('library.onThisPc')}</Badge>}
        {hasProfile && <Badge tone="accent">{t('library.profileExists')}</Badge>}
        <Badge>{t(`library.confidence.${p.confidence}`)}</Badge>
        {status.kind === 'unconfirmed' && <Badge tone="warn">{t('library.unconfirmedExe')}</Badge>}
      </span>
    </button>
  )
}

/** One installed Steam app with no preset: only the general options exist for it. */
function UnmatchedCard({ app, hasProfile, onCreate }: { app: UnmatchedSteamApp; hasProfile: boolean; onCreate: () => void }): ReactNode {
  const t = useT()
  return (
    <div className="lib-card lib-card-static">
      <span className="lib-card-title">{app.name}</span>
      <span className="lib-card-meta">{t('library.unmatched.meta', { appId: app.appId, note: t('library.noPresetNote') })}</span>
      <span className="lib-card-badges">
        <Badge tone="ok">{t('library.onThisPc')}</Badge>
        <Badge>{t('library.noPresetYet')}</Badge>
        {hasProfile && <Badge tone="accent">{t('library.profileExists')}</Badge>}
      </span>
      <div className="btn-row">
        <Button size="small" onClick={onCreate} aria-label={t('library.basic.createAria', { name: app.name })}>
          {hasProfile ? t('library.basic.update') : t('library.basic.create')}
        </Button>
      </div>
    </div>
  )
}

/** Pick the program of an installed app that has no preset and create a basic profile (everything unticked, auto-apply off). */
function BasicProfileModal({ app, onClose }: { app: UnmatchedSteamApp; onClose: () => void }): ReactNode {
  const { run } = useApp()
  const t = useT()
  const [candidates, setCandidates] = useState<ExeCandidate[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState('')
  const [name, setName] = useState(app.name.slice(0, 60))
  const noIndex = useMemo(() => buildWeakNameIndex([]), [])

  useEffect(() => {
    let alive = true
    invoke('library:unmatchedCandidates', app.appId).then(
      (c) => alive && setCandidates(c),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    return () => {
      alive = false
    }
  }, [app.appId])

  return (
    <Modal
      title={t('library.basic.title', { name: app.name })}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('library.cancel')}
          </Button>
          <AsyncButton
            variant="primary"
            disabled={picked === '' || name.trim() === ''}
            onRun={async () => {
              const r = await run(t('library.basic.run'), () => invoke('library:createBasicProfile', app.appId, picked, name.trim()), t('library.profileCreated', { name: name.trim() }))
              if (r) onClose()
            }}
          >
            {picked === '' ? t('library.basic.pick') : t('library.basic.createFor', { exe: picked })}
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        <p>{t('library.basic.intro')}</p>
        <div className="field">
          <label className="label" htmlFor="basic-name">
            {t('library.profileName')}
          </label>
          <input id="basic-name" className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="field">
          <span className="label">{t('library.basic.programs')}</span>
          {error && <Notice tone="danger">{error}</Notice>}
          {!error && candidates === null && (
            <div className="row">
              <Spinner /> <span className="muted small">{t('library.readingFolder')}</span>
            </div>
          )}
          {candidates !== null && candidates.length === 0 && <p className="muted small">{t('library.basic.noPrograms')}</p>}
          {candidates !== null && candidates.length > 0 && (
            <div className="list lib-pick">
              {candidates.map((c) => (
                <button key={c.relPath} type="button" className="list-item" aria-selected={picked === c.name} onClick={() => setPicked(c.name)}>
                  <span className="grow">
                    <span className="mono small">{c.name}</span>
                    <span className="sub">
                      {c.relPath}
                      {weakReason(c.name, noIndex) ? ` ${t('library.basic.genericName')}` : ''}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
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
  const t = useT()
  const { snap, snapError, detection, detectError, scanning, scan } = useLibraryData()
  const [query, setQuery] = useState('')
  const [genres, setGenres] = useState<ReadonlySet<PresetGenre>>(new Set())
  const [openId, setOpenId] = useState<string | null>(focusGameId)
  const [basicFor, setBasicFor] = useState<UnmatchedSteamApp | null>(null)

  const confirmed = data.library.confirmedExes
  const installedIds = useMemo(() => new Set(detection?.games.map((g) => g.presetId) ?? []), [detection])
  const profileIds = useMemo(() => new Set(data.games.map((g) => g.presetId).filter((x): x is string => typeof x === 'string')), [data.games])
  const presets = useMemo(() => snap?.presets ?? [], [snap])
  const sections = useMemo(() => sectionPresets(presets, installedIds, { query, genres }, confirmed, t), [presets, installedIds, query, genres, confirmed, t])
  const shown = sections.installed.length + sections.others.length + sections.generic.length
  const weakNames = useMemo(() => buildWeakNameIndex(presets), [presets])
  // Installed Steam apps without a preset. They have no genre, so a genre filter hides them; the search matches name or app id.
  const unmatched = useMemo(() => {
    if (genres.size > 0) return []
    const tokens = query.toLowerCase().split(/\s+/).filter((w) => w !== '')
    return (detection?.unmatchedSteamApps ?? []).filter((a) => tokens.every((w) => a.name.toLowerCase().includes(w) || String(a.appId) === w))
  }, [detection, query, genres])
  const basicProfileNames = useMemo(() => new Set(data.games.filter((g) => g.presetId === 'generic-any-game').map((g) => g.name.toLowerCase())), [data.games])

  const open = presets.find((p) => p.id === openId) ?? null
  if (open) {
    return <LibraryDetail preset={open} detection={detection} weakNames={weakNames} onBack={() => setOpenId(null)} />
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
        title={t('library.title')}
        sub={t('library.sub')}
        actions={
          <AsyncButton icon={RefreshCw} onRun={scan}>
            {t('library.scanAgain')}
          </AsyncButton>
        }
      />
      <Notice tone="info" title={t('library.header')}>
        {t('library.intro')}
      </Notice>

      {snapError && (
        <Notice tone="danger" title={t('library.presetsLoadFailed')}>
          {snapError}
        </Notice>
      )}
      {snap && snap.skipped.length > 0 && (
        <Notice tone="warn" title={t('library.skippedTitle', { count: snap.skipped.length })}>
          <ul className="lib-problems">
            {snap.skipped.map((s) => (
              <li key={s.file}>
                <span className="mono">{s.file}</span>: {s.reason}
              </li>
            ))}
          </ul>
          {t('library.skippedFoot')}
        </Notice>
      )}
      {snap?.indexNote && (
        <Notice tone="warn" title={t('library.indexMismatch')}>
          {snap.indexNote}
        </Notice>
      )}
      {detectError && (
        <Notice tone="danger" title={t('library.detectFailed')}>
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
            aria-label={t('library.searchAria')}
            placeholder={t('library.searchPlaceholder')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="lib-chips" role="group" aria-label={t('library.genreFilterAria')}>
          <button type="button" className="chip-btn" aria-pressed={genres.size === 0} onClick={() => setGenres(new Set())}>
            {t('library.allGenres')}
          </button>
          {presentGenres(presets).map((g) => (
            <button key={g} type="button" className="chip-btn" aria-pressed={genres.has(g)} onClick={() => toggleGenre(g)}>
              {genreLabel(g, t)}
            </button>
          ))}
        </div>
      </div>

      {!snap && !snapError ? (
        <div className="row">
          <Spinner label={t('library.loadingPresets')} /> <span className="muted">{t('library.loadingPresetsText')}</span>
        </div>
      ) : (
        <>
          <div className="small muted" role="status">
            {scanning
              ? t('library.scanning')
              : `${unmatched.length > 0 ? t('library.shownPlus', { count: shown, unmatched: unmatched.length }) : t('library.shown', { count: shown })}${presets.some((p) => p.confidence === 'high') ? '' : ` ${t('library.noHigh')}`}`}
          </div>
          <Section title={t('library.section.installed')} count={sections.installed.length} note={t('library.section.installedNote')}>
            {sections.installed.map((p) => (
              <PresetCard key={p.id} p={p} installed hasProfile={profileIds.has(p.id)} confirmed={confirmed} onOpen={() => setOpenId(p.id)} />
            ))}
          </Section>
          <Section title={t('library.section.unmatched')} count={unmatched.length} note={t('library.section.unmatchedNote')}>
            {unmatched.map((a) => (
              <UnmatchedCard key={a.appId} app={a} hasProfile={basicProfileNames.has(a.name.toLowerCase())} onCreate={() => setBasicFor(a)} />
            ))}
          </Section>
          <Section title={t('library.section.others')} count={sections.others.length}>
            {sections.others.map((p) => (
              <PresetCard key={p.id} p={p} installed={false} hasProfile={profileIds.has(p.id)} confirmed={confirmed} onOpen={() => setOpenId(p.id)} />
            ))}
          </Section>
          <Section title={t('library.section.generic')} count={sections.generic.length} note={t('library.section.genericNote')}>
            {sections.generic.map((p) => (
              <PresetCard key={p.id} p={p} installed={false} hasProfile={profileIds.has(p.id)} confirmed={confirmed} onOpen={() => setOpenId(p.id)} />
            ))}
          </Section>
          {shown === 0 && unmatched.length === 0 && (
            <div className="empty">
              <Library size={22} aria-hidden="true" />
              <p>{genres.size > 0 ? t('library.emptyGenres', { query }) : t('library.empty', { query })}</p>
            </div>
          )}
        </>
      )}
      {basicFor && <BasicProfileModal app={basicFor} onClose={() => setBasicFor(null)} />}
    </div>
  )
}

/** Plain-words explanation when detection finds little or nothing. */
export function DetectionNotices({ detection }: { detection: DetectionResult }): ReactNode {
  const t = useT()
  const steam = detection.launchers.find((l) => l.launcher === 'steam')
  return (
    <>
      {detection.games.length === 0 && (
        <Notice tone="info" title={t('library.detection.noneTitle')}>
          {t('library.detection.noneBody')}
          {steam && !steam.found && ` ${t('library.detection.steam', { detail: steam.detail })}`}
        </Notice>
      )}
      {detection.games.length > 0 && steam && !steam.found && (
        <Notice tone="info" title={t('library.detection.steamMissingTitle')}>
          {t('library.detection.steamMissingBody', { detail: steam.detail })}
        </Notice>
      )}
      {detection.problems.length > 0 && (
        <Card title={t('library.detection.problemsTitle')} className="lib-problem-card">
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
