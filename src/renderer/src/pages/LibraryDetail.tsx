import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Activity, ArrowLeft, BookOpen, CircleAlert, Crosshair, ExternalLink, Gauge, Lightbulb, ListChecks, MonitorCog, Rocket, ShieldCheck, Sparkles, SunMedium, Undo2, Wand2 } from 'lucide-react'
import type { GamePreset } from '../../../shared/preset-schema'
import {
  antiCheatLabel,
  dataQualityLine,
  defaultSelection,
  evidenceQuality,
  exeStatus,
  genreLabel,
  hostTrustLabel,
  isGenericPreset,
  isLauncherPreset,
  MAX_PING_TARGETS,
  resolveGameExe,
  selectionFromProfile,
  sourceLabel,
  type PresetSelection
} from '../../../shared/library'
import { weakNameNote, weakReason, weakReasonDetail, type WeakNameIndex } from '../../../shared/weak-names'
import type { Translate } from '../../../shared/i18n'
import type { DetectionResult, ExeCandidate, PowerPlan, ProcessGroup } from '../../../shared/types'
import { errorMessage, invoke } from '../api'
import { useT } from '../i18n'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, CheckRow, Modal, Notice, PageHead, Segmented, Spinner } from '../components/ui'
import { CrosshairGameChoice, CrosshairNote } from '../components/CrosshairGame'
import { AntiCheatPanel } from '../components/AntiCheatPanel' // acgate
import { GameNativeHelper } from './crosshair/NativeHelpers'
import { DEFAULT_CROSSHAIR_SPEC, findCrosshair } from '../../../shared/crosshair-presets'

type Ticks = Omit<PresetSelection, 'presetId' | 'exe'>

function toTicks(sel: PresetSelection): Ticks {
  return {
    name: sel.name,
    bypassProfileId: sel.bypassProfileId,
    closeApps: sel.closeApps,
    suspendApps: sel.suspendApps,
    raisePriority: sel.raisePriority,
    powerPlan: sel.powerPlan,
    gammaPreset: sel.gammaPreset,
    overlay: sel.overlay
  }
}

const POWER_CHOICES: readonly Ticks['powerPlan'][] = ['none', 'high', 'ultimate']

/** Windows' own High and Ultimate performance plans. Plan names are translated by Windows, so these are recognised by GUID. */
const PERFORMANCE_PLAN_GUIDS: readonly string[] = ['8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c', 'e9a42b02-d5df-448d-aa00-03f14749eb61']

/** A sentence with one value set in monospace (a program name, a folder): the value is found in the translated text. */
function withMono(text: string, value: string): ReactNode {
  const at = value === '' ? -1 : text.indexOf(value)
  if (at < 0) return text
  return (
    <>
      {text.slice(0, at)}
      <span className="mono">{value}</span>
      {text.slice(at + value.length)}
    </>
  )
}

function impactTone(v: 'low' | 'medium' | 'high'): 'default' | 'accent' {
  return v === 'high' ? 'accent' : 'default'
}
function riskTone(v: 'none' | 'low' | 'medium'): 'ok' | 'warn' | 'danger' {
  return v === 'none' ? 'ok' : v === 'low' ? 'warn' : 'danger'
}

function Chips({ impact, risk }: { impact: 'low' | 'medium' | 'high'; risk: 'none' | 'low' | 'medium' }): ReactNode {
  const t = useT()
  return (
    <span className="lib-chips-inline">
      <Badge tone={impactTone(impact)}>{t('library.impact', { level: t(`library.level.${impact}`) })}</Badge>
      <Badge tone={riskTone(risk)}>{t('library.risk', { level: t(`library.level.${risk}`) })}</Badge>
    </span>
  )
}

function turkeyBadge(status: GamePreset['network']['turkey']['status'], t: Translate): ReactNode {
  switch (status) {
    case 'blocked':
      return <Badge tone="danger">{t('library.turkey.blocked')}</Badge>
    case 'throttled':
      return <Badge tone="warn">{t('library.turkey.throttled')}</Badge>
    case 'ok':
      return <Badge tone="ok">{t('library.turkey.ok')}</Badge>
    case 'unknown':
      return <Badge>{t('library.turkey.unknown')}</Badge>
  }
}

function toggle(list: readonly string[], item: string, on: boolean): string[] {
  const rest = list.filter((x) => x.toLowerCase() !== item.toLowerCase())
  return on ? [...rest, item] : rest
}

// ---- program name ---------------------------------------------------------------

function ProgramCard({
  preset,
  detection,
  weakNames,
  candidates,
  pickedExe,
  onPick
}: {
  preset: GamePreset
  detection: DetectionResult | null
  weakNames: WeakNameIndex
  candidates: ExeCandidate[] | null
  pickedExe: string
  onPick: (exe: string) => void
}): ReactNode {
  const { data, run } = useApp()
  const t = useT()
  const confirmed = data.library.confirmedExes
  const status = exeStatus(preset, confirmed)
  const detected = detection?.games.find((g) => g.presetId === preset.id)
  const watched = status.kind === 'verified' || status.kind === 'confirmed' ? status.exe : null
  const weak = watched !== null ? weakReason(watched, weakNames) : null
  const folderKnown = detected !== undefined || data.library.confirmedDirs?.[preset.id] !== undefined
  const generic = status.kind === 'generic'
  const [choosing, setChoosing] = useState(status.kind === 'unconfirmed' || generic)
  const [running, setRunning] = useState<ProcessGroup[] | null>(null)
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<string>('')

  useEffect(() => {
    if (!choosing) return
    let alive = true
    invoke('processes:list').then(
      (g) => alive && setRunning(g.filter((x) => x.name.toLowerCase().endsWith('.exe'))),
      () => alive && setRunning([])
    )
    return () => {
      alive = false
    }
  }, [choosing])

  const listedLower = new Set(preset.exes.map((e) => e.name.toLowerCase()))
  const weakListed = (name: string): boolean => weakReason(name, weakNames) !== null
  const runningShown = (running ?? []).filter((g) => filter === '' || g.name.toLowerCase().includes(filter.toLowerCase()))
  const current = generic ? pickedExe : selected

  let summary: ReactNode
  if (status.kind === 'verified') {
    summary = (
      <>
        <Badge tone="ok">{t('library.program.verifiedBadge')}</Badge> {withMono(t('library.program.verified', { exe: status.exe }), status.exe)}
      </>
    )
  } else if (status.kind === 'confirmed') {
    summary = (
      <>
        <Badge tone="ok">{t('library.program.confirmedBadge')}</Badge> {withMono(t('library.program.confirmed', { exe: status.exe }), status.exe)}
      </>
    )
  } else if (status.kind === 'unconfirmed') {
    const list = status.listed.join(', ')
    summary = (
      <>
        <Badge tone="warn">{t('library.unconfirmedExe')}</Badge>{' '}
        {status.listed.length > 0 ? withMono(t('library.program.unconfirmedListed', { list }), list) : t('library.program.unconfirmed')}
      </>
    )
  } else {
    summary = <>{t('library.program.generic')}</>
  }

  return (
    <Card title={t('library.program.title')} icon={ListChecks} className="span-all">
      <div className="stack">
        <p className="lib-p">{summary}</p>
        {weak && (
          <Notice tone="warn" title={weakNameNote(t)}>
            {weakReasonDetail(weak, t)} {t('library.program.weakNever')} {folderKnown ? t('library.program.folderKnown') : t('library.program.folderUnknown')}
          </Notice>
        )}
        {detected && (
          <p className="small muted">
            {withMono(
              t('library.program.foundIn', { dir: detected.installDir, launcher: detected.launcher, how: t(`library.matchedBy.${detected.matchedBy}`), foundAs: detected.foundAs }),
              detected.installDir
            )}
          </p>
        )}
        {!generic && !choosing && (
          <div className="btn-row">
            <Button size="small" onClick={() => setChoosing(true)}>
              {t('library.program.chooseOther')}
            </Button>
            {status.kind === 'confirmed' && (
              <AsyncButton size="small" variant="ghost" onRun={() => run(t('library.program.clearRun'), () => invoke('library:clearExe', preset.id), t('library.program.clearDone'))}>
                {t('library.program.clearMine')}
              </AsyncButton>
            )}
          </div>
        )}
        {choosing && (
          <div className="grid cols-2">
            {!generic && (
              <div className="field">
                <span className="label">{t('library.program.inFolder')}</span>
                {candidates === null ? (
                  <div className="row">
                    <Spinner /> <span className="muted small">{t('library.readingFolder')}</span>
                  </div>
                ) : candidates.length === 0 ? (
                  <p className="muted small">{detected ? t('library.program.noFilesDetected') : t('library.program.noFolder')}</p>
                ) : (
                  <div className="list lib-pick">
                    {candidates.map((c) => (
                      <button key={c.relPath} type="button" className="list-item" aria-selected={selected === c.name} onClick={() => setSelected(c.name)}>
                        <span className="grow">
                          <span className="mono small">{c.name}</span>
                          <span className="sub">
                            {c.relPath}
                            {c.listedByPreset ? ` ${t('library.program.listedUnverified')}` : ''}
                            {detected?.exeHint?.toLowerCase() === c.name.toLowerCase() ? ` ${t('library.program.namedByManifest')}` : ''}
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            <div className="field">
              <span className="label">{t('library.program.runningNow')}</span>
              <input className="input" aria-label={t('library.program.filterAria')} placeholder={t('library.program.filterPlaceholder')} value={filter} onChange={(e) => setFilter(e.target.value)} />
              {running === null ? (
                <div className="row">
                  <Spinner /> <span className="muted small">{t('library.program.readingProcesses')}</span>
                </div>
              ) : (
                <div className="list lib-pick">
                  {runningShown.length === 0 && <span className="muted small">{t('library.program.noRunningMatch')}</span>}
                  {runningShown.map((g) => {
                    const isCurrent = (generic ? pickedExe : selected).toLowerCase() === g.name.toLowerCase()
                    return (
                      <button key={g.name} type="button" className="list-item" aria-selected={isCurrent} onClick={() => (generic ? onPick(g.name) : setSelected(g.name))}>
                        <span className="grow mono small">
                          {g.name}
                                                      {listedLower.has(g.name.toLowerCase()) ? ` ${weakListed(g.name) ? t('library.program.listedWeak') : t('library.program.listed')}` : ''}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        )}
        {choosing && !generic && (
          <div className="btn-row">
            <AsyncButton
              variant="primary"
              disabled={current === ''}
              onRun={async () => {
                const r = await run(t('library.program.confirmRun'), () => invoke('library:confirmExe', preset.id, current), t('library.program.confirmDone', { exe: current, game: preset.name }))
                if (r) {
                  setChoosing(false)
                  setSelected('')
                }
              }}
            >
              {current === '' ? t('library.program.pickToConfirm') : t('library.program.confirm', { exe: current })}
            </AsyncButton>
            {status.kind !== 'unconfirmed' && (
              <Button variant="ghost" onClick={() => setChoosing(false)}>
                {t('library.cancel')}
              </Button>
            )}
          </div>
        )}
        {generic && pickedExe === '' && <p className="small muted">{t('library.program.nonePicked')}</p>}
      </div>
    </Card>
  )
}

// ---- the page --------------------------------------------------------------------

export function LibraryDetail({
  preset,
  detection,
  weakNames,
  onBack
}: {
  preset: GamePreset
  detection: DetectionResult | null
  weakNames: WeakNameIndex
  onBack: () => void
}): ReactNode {
  const { data, run, info, go } = useApp()
  const t = useT()
  const confirmed = data.library.confirmedExes
  const generic = isGenericPreset(preset)
  const builtInIds = useMemo(() => data.bypassProfiles.filter((b) => b.builtIn).map((b) => b.id), [data.bypassProfiles])
  const status = exeStatus(preset, confirmed)
  const [pickedExe, setPickedExe] = useState('')
  const profileExe = generic ? (pickedExe === '' ? null : pickedExe) : resolveGameExe(preset, confirmed)

  const existing = useMemo(() => {
    if (generic) return profileExe ? data.games.find((g) => g.exe.toLowerCase() === profileExe.toLowerCase()) : undefined
    return data.games.find((g) => g.presetId === preset.id) ?? (profileExe ? data.games.find((g) => g.exe.toLowerCase() === profileExe.toLowerCase()) : undefined)
  }, [data.games, generic, preset.id, profileExe])
  const madeHere = data.games.filter((g) => g.presetId === preset.id)

  const [ticks, setTicks] = useState<Ticks>(() => toTicks(existing ? selectionFromProfile(existing, preset) : defaultSelection(preset, '', builtInIds)))
  const [notice, setNotice] = useState<string | null>(null)
  const [name, setName] = useState(existing?.name ?? (generic ? '' : preset.name.slice(0, 60)))
  const [pingPick, setPingPick] = useState<string[]>([])
  const [candidates, setCandidates] = useState<ExeCandidate[] | null>(null)
  const [plans, setPlans] = useState<PowerPlan[] | null>(null)
  const [plansError, setPlansError] = useState<string | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)

  const installDir = detection?.games.find((g) => g.presetId === preset.id)?.installDir ?? null
  useEffect(() => {
    let alive = true
    if (generic) {
      setCandidates([])
      return
    }
    invoke('library:candidates', preset.id).then(
      (c) => alive && setCandidates(c),
      () => alive && setCandidates([])
    )
    return () => {
      alive = false
    }
  }, [preset.id, generic, installDir])

  useEffect(() => {
    let alive = true
    invoke('power:plans').then(
      (p) => alive && setPlans(p),
      (e: unknown) => alive && setPlansError(errorMessage(e))
    )
    return () => {
      alive = false
    }
  }, [])

  const activePlan = plans?.find((p) => p.active) ?? null
  // Windows' own plans by GUID (their names are in the Windows display language); other vendors' plans keep their English names.
  const looksLikePerformance = activePlan !== null && (PERFORMANCE_PLAN_GUIDS.includes(activePlan.guid.toLowerCase()) || /performance|ultimate|highest|bitsum|gaming/i.test(activePlan.name))

  const bypassOffered = preset.bypass.recommended && preset.bypass.profile !== null && builtInIds.includes(preset.bypass.profile)
  const concerns = new Set(preset.antiCheat?.gccConcerns ?? [])
  const closeNames = [...new Set([...preset.boost.closeSuggestions.map((s) => s.exe), ...ticks.closeApps])]
  const suspendNames = [...new Set([...preset.boost.suspendSuggestions.map((s) => s.exe), ...ticks.suspendApps])]
  const why = (list: { exe: string; why: string }[], exe: string): string | null => list.find((s) => s.exe.toLowerCase() === exe.toLowerCase())?.why ?? null

  const canCreate = profileExe !== null && (generic ? name.trim() !== '' : true)
  const full: PresetSelection | null = profileExe ? { ...ticks, presetId: preset.id, exe: profileExe, name: generic ? name.trim() : name.trim() || preset.name } : null

  const ticked = [
    ticks.bypassProfileId ? t('library.tick.bypass') : null,
    ticks.closeApps.length ? t('library.tick.close', { n: ticks.closeApps.length }) : null,
    ticks.suspendApps.length ? t('library.tick.suspend', { n: ticks.suspendApps.length }) : null,
    ticks.raisePriority ? t('library.tick.priority') : null,
    ticks.powerPlan !== 'none' ? t(`library.tick.power.${ticks.powerPlan}`) : null,
    ticks.gammaPreset !== 'off' ? t(`library.tick.gamma.${ticks.gammaPreset}`) : null,
    ticks.overlay ? t('library.tick.overlay') : null
  ].filter((x): x is string => x !== null)

  const slotsUsed = data.settings.pingTargets.length

  return (
    <div className="page">
      <PageHead
        title={preset.name}
        sub={
          <>
            {genreLabel(preset.genre, t)}
            {isLauncherPreset(preset) ? ` · ${t('library.launcher')}` : ''}
            {' · '}
            {antiCheatLabel(preset, t)}
          </>
        }
        actions={
          <Button icon={ArrowLeft} onClick={onBack}>
            {t('library.back')}
          </Button>
        }
      />

      <div className="lib-badges">
        <Badge>{t(`library.confidence.${preset.confidence}`)}</Badge>
        {status.kind === 'unconfirmed' && <Badge tone="warn">{t('library.unconfirmedExe')}</Badge>}
        {detection?.games.some((g) => g.presetId === preset.id) && <Badge tone="ok">{t('library.onThisPc')}</Badge>}
        {existing && <Badge tone="accent">{t('library.profileExists')}</Badge>}
        <span className="small muted">{t('library.researched', { date: preset.lastVerified })}</span>
      </div>
      <p className="small muted" data-testid="data-quality">
        {dataQualityLine(preset, t)}
      </p>

      <Notice tone="info" title={t('library.header')}>
        {t('library.detailIntro')}
      </Notice>

      {existing && (
        <Notice tone="info" title={t('library.existing.title', { name: existing.name })}>
          {existing.presetId === preset.id ? t('library.existing.fromPreset') : t('library.existing.byHand')}
          <div className="btn-row lib-inline-actions">
            <Button size="small" icon={Undo2} onClick={() => setConfirmReset(true)}>
              {t('library.resetToPreset')}
            </Button>
            <Button size="small" variant="ghost" onClick={() => go('games')}>
              {t('library.openGames')}
            </Button>
          </div>
        </Notice>
      )}
      {generic && madeHere.length > 0 && <p className="small muted">{t('library.attached', { list: madeHere.map((g) => `${g.name} (${g.exe})`).join(', ') })}</p>}

      <div className="grid cols-2">
        <ProgramCard preset={preset} detection={detection} weakNames={weakNames} candidates={candidates} pickedExe={pickedExe} onPick={(e) => {
          setPickedExe(e)
          if (name === '') setName(e.replace(/\.exe$/i, ''))
        }} />

        <Card title={t('library.card.antiCheat')} icon={ShieldCheck} className="span-all">
          {/* acgate: the panel replaces the older one-line concern notice; it reads the same research data plus the bundled table */}
          <AntiCheatPanel preset={preset} />
        </Card>

        <Card title={t('library.card.bypass')} icon={ShieldCheck}>
          <div className="stack">
            <div className="lib-turkey" data-testid="turkey-block">
              {turkeyBadge(preset.network.turkey.status, t)}
              <Badge>{t('library.evidence', { quality: evidenceQuality(preset.network.turkey.evidence) ?? t('library.evidenceNotStated') })}</Badge>
              <p className="lib-p">{preset.network.turkey.evidence ?? t('library.noTurkeyEvidence')}</p>
              {preset.network.turkey.bypassHint && <p className="lib-p muted">{preset.network.turkey.bypassHint}</p>}
            </div>
            {bypassOffered ? (
              <CheckRow
                label={t('library.bypass.start', { profile: preset.bypass.profile ?? '' })}
                desc={preset.bypass.reason ?? undefined}
                checked={ticks.bypassProfileId !== null}
                onChange={(v) => setTicks({ ...ticks, bypassProfileId: v ? preset.bypass.profile : null })}
              />
            ) : (
              <p className="small muted">
                {preset.bypass.recommended ? t('library.bypass.noBuiltIn', { profile: preset.bypass.profile ?? '' }) : (preset.bypass.reason ?? t('library.bypass.none'))}
              </p>
            )}
          </div>
        </Card>

        <Card title={t('library.card.boost')} icon={Rocket}>
          <div className="stack">
            <p className="small muted">{t('library.boost.note')}</p>
            <div className="btn-row">
              <Button
                size="small"
                icon={Wand2}
                onClick={() => setTicks({ ...ticks, closeApps: preset.boost.closeSuggestions.map((s) => s.exe), suspendApps: preset.boost.suspendSuggestions.map((s) => s.exe) })}
              >
                {t('library.boost.usual')}
              </Button>
              <Button size="small" variant="ghost" onClick={() => setTicks({ ...ticks, closeApps: [], suspendApps: [] })}>
                {t('library.boost.clear')}
              </Button>
            </div>
            <div className="field">
              <span className="label">{t('library.boost.close')}</span>
              {closeNames.length === 0 && <span className="muted small">{t('library.noSuggestion')}</span>}
              {closeNames.map((e) => (
                <CheckRow key={e} label={e} mono desc={why(preset.boost.closeSuggestions, e) ?? t('library.boost.fromProfile')} checked={ticks.closeApps.some((x) => x.toLowerCase() === e.toLowerCase())} onChange={(v) => setTicks({ ...ticks, closeApps: toggle(ticks.closeApps, e, v), suspendApps: v ? toggle(ticks.suspendApps, e, false) : ticks.suspendApps })} />
              ))}
            </div>
            <div className="field">
              <span className="label">{t('library.boost.suspend')}</span>
              {suspendNames.length === 0 && <span className="muted small">{t('library.noSuggestion')}</span>}
              {suspendNames.map((e) => (
                <CheckRow key={e} label={e} mono desc={why(preset.boost.suspendSuggestions, e) ?? t('library.boost.fromProfile')} checked={ticks.suspendApps.some((x) => x.toLowerCase() === e.toLowerCase())} onChange={(v) => setTicks({ ...ticks, suspendApps: toggle(ticks.suspendApps, e, v), closeApps: v ? toggle(ticks.closeApps, e, false) : ticks.closeApps })} />
              ))}
            </div>
            <CheckRow
              label={t('library.boost.priority')}
              desc={preset.boost.raisePriority ? t('library.boost.suggested') : t('library.boost.notSuggested')}
              checked={ticks.raisePriority}
              onChange={(v) => setTicks({ ...ticks, raisePriority: v })}
            />
            {concerns.has('priority') && <Notice tone="warn">{t('library.boost.priorityConcern')}</Notice>}
            {concerns.has('suspend') && <Notice tone="warn">{t('library.boost.suspendConcern')}</Notice>}
            <div className="field">
              <span className="label">{t('library.boost.powerPlan')}</span>
              <Segmented
                label={t('library.boost.powerPlan')}
                value={ticks.powerPlan}
                options={POWER_CHOICES.map((value) => ({ value, label: t(`library.power.${value}`) }))}
                onChange={(v) => setTicks({ ...ticks, powerPlan: v })}
              />
              <span className="hint">
                {preset.boost.powerPlan === 'keep' ? t('library.boost.powerKeep') : preset.boost.powerPlan === 'ultimate' ? t('library.boost.powerUltimate') : t('library.boost.powerHigh')}{' '}
                {t('library.boost.powerDefault')}
              </span>
              {plansError && <span className="hint">{t('library.boost.plansError', { error: plansError })}</span>}
              {activePlan && looksLikePerformance && (
                <Notice tone="warn" title={t('library.boost.perfTitle', { name: activePlan.name })}>
                  {t('library.boost.perfBody')}
                </Notice>
              )}
              {activePlan && !looksLikePerformance && <span className="hint">{t('library.boost.currentPlan', { name: activePlan.name })}</span>}
            </div>
            {preset.boost.notes && <p className="small muted">{preset.boost.notes}</p>}
          </div>
        </Card>

        <Card title={t('library.card.gamma')} icon={SunMedium}>
          <div className="stack">
            <Segmented
              label={t('library.gammaCard.label')}
              value={ticks.gammaPreset}
              options={(['off', 'light', 'strong'] as const).map((g) => ({ value: g, label: t(`library.gamma.${g}`) }))}
              onChange={(v) => setTicks({ ...ticks, gammaPreset: v })}
            />
            <p className="small muted">
              {t('library.gammaCard.suggests', { preset: t(`library.gamma.${preset.gamma.recommended}`) })} {preset.gamma.why ?? ''}
            </p>
            {preset.gamma.concern && <Notice tone="warn" title={t('library.gammaCard.concernTitle')}>{preset.gamma.concern}</Notice>}
            {concerns.has('gamma') && !preset.gamma.concern && <Notice tone="warn">{t('library.gammaCard.concern')}</Notice>}
          </div>
        </Card>

        <Card title={t('library.card.overlay')} icon={Gauge}>
          <div className="stack">
            <CheckRow
              label={t('library.overlay.show')}
              desc={preset.overlay.ok ? t('library.overlay.ok') : t('library.overlay.notOk')}
              checked={ticks.overlay}
              onChange={(v) => setTicks({ ...ticks, overlay: v })}
            />
            {preset.overlay.notes && <p className="small muted">{preset.overlay.notes}</p>}
            {(concerns.has('overlay') || !preset.overlay.ok) && <Notice tone="warn">{t('library.overlay.concern')}</Notice>}
          </div>
        </Card>

        <Card title={t('library.card.crosshair')} icon={Crosshair} className="span-all">
          <div className="stack">
            {existing ? (
              <CrosshairGameChoice game={existing} />
            ) : (
              <>
                <p className="small" style={{ margin: 0 }}>
                  {t('library.crosshair.createFirst', { game: preset.name })}
                </p>
                <CrosshairNote presetId={preset.id} gameName={preset.name} />
              </>
            )}
            <GameNativeHelper
              presetId={preset.id}
              spec={(existing?.crosshair ? findCrosshair(data.crosshairs, existing.crosshair.presetId)?.spec : undefined) ?? DEFAULT_CROSSHAIR_SPEC}
            />
          </div>
        </Card>

        <Card title={t('library.card.ping')} icon={Activity}>
          <div className="stack">
            {preset.network.pingTargets.length === 0 ? (
              <p className="small muted">{t('library.ping.none')}</p>
            ) : (
              <>
                {preset.network.pingTargets.map((target) => (
                  <CheckRow
                    key={target.host}
                    label={`${target.label}`}
                    desc={
                      <>
                        <span className="mono">{target.host}</span> {'·'} {hostTrustLabel(target.verified, t)}. {target.why}
                      </>
                    }
                    checked={pingPick.includes(target.host)}
                    onChange={(v) => setPingPick(v ? [...pingPick, target.host] : pingPick.filter((h) => h !== target.host))}
                  />
                ))}
                <div className="btn-row">
                  <AsyncButton
                    icon={Activity}
                    disabled={pingPick.length === 0}
                    onRun={async () => {
                      const r = await run(t('library.ping.addRun'), () => invoke('library:addPingTargets', preset.id, pingPick))
                      if (r) {
                        const skipped = r.result.skipped.map((s) => `${s.host} (${s.reason})`).join('; ')
                        setPingPick([])
                        setNotice(skipped ? t('library.ping.addedSkipped', { count: r.result.added.length, skipped }) : t('library.ping.added', { count: r.result.added.length }))
                      }
                    }}
                  >
                    {t('library.ping.add')}
                  </AsyncButton>
                  <span className="small muted">{t('library.ping.slots', { used: slotsUsed, max: MAX_PING_TARGETS })}</span>
                </div>
                {notice && <p className="small" role="status">{notice}</p>}
              </>
            )}
            {preset.network.ports && <p className="small muted">{t('library.ping.ports', { ports: preset.network.ports })}</p>}
            {preset.network.tips.map((tip, i) => (
              <p key={i} className="small muted">
                {tip}
              </p>
            ))}
          </div>
        </Card>

        <Card title={t('library.card.windows')} icon={MonitorCog} className="span-all">
          <div className="stack">
            <p className="small muted">{t('library.windows.note')}</p>
            {preset.windowsSettings.length === 0 && <p className="muted small">{t('library.noSuggestion')}</p>}
            {preset.windowsSettings.map((w, i) => (
              <div key={i} className="lib-item">
                <div className="grow">
                  <div className="lib-item-title">{w.title}</div>
                  <p className="lib-p muted">{w.advice}</p>
                  <Chips impact={w.impact} risk={w.risk} />
                </div>
                {w.settingsUri && (
                  <AsyncButton
                    size="small"
                    icon={ExternalLink}
                    onRun={() => run(t('library.windows.open'), () => invoke('library:openSettingsPage', w.settingsUri as string))}
                    aria-label={t('library.windows.openAria', { title: w.title })}
                  >
                    {t('library.windows.open')}
                  </AsyncButton>
                )}
              </div>
            ))}
          </div>
        </Card>

        <Card title={t('library.card.tips')} icon={Lightbulb} className="span-all">
          <div className="stack">
            {preset.inGameTips.length === 0 && <p className="muted small">{t('library.noSuggestion')}</p>}
            {preset.inGameTips.map((tip, i) => (
              <div key={i} className="lib-item">
                <div className="grow">
                  <div className="lib-item-title">{tip.title}</div>
                  <p className="lib-p muted">{tip.detail}</p>
                  <Chips impact={tip.impact} risk={tip.risk} />
                </div>
              </div>
            ))}
          </div>
        </Card>

        <Card title={t('library.card.issues')} icon={CircleAlert}>
          <div className="stack">
            {preset.knownIssues.length === 0 && <p className="muted small">{t('library.issues.none')}</p>}
            {preset.knownIssues.map((k, i) => (
              <div key={i}>
                <div className="lib-item-title">{k.issue}</div>
                {k.workaround && <p className="lib-p muted">{k.workaround}</p>}
              </div>
            ))}
          </div>
        </Card>

        <Card title={t('library.card.need')} icon={Sparkles}>
          <ul className="lib-list">
            {preset.whatPlayersNeed.length === 0 && <li className="muted">{t('library.need.none')}</li>}
            {preset.whatPlayersNeed.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </Card>

        <Card title={t('library.card.sources')} icon={BookOpen} className="span-all">
          <div className="stack">
            <p className="small muted">{t('library.sources.note', { date: preset.lastVerified })}</p>
            {preset.sources.length === 0 && <p className="muted small">{t('library.sources.none')}</p>}
            <ul className="lib-list">
              {preset.sources.map((s, i) => {
                const label = sourceLabel(s, t)
                return (
                  <li key={i}>
                    <button type="button" className="link-btn" onClick={() => void run(t('library.sources.openRun'), () => invoke('library:openSource', s.url))}>
                      {label.text}
                      <ExternalLink size={13} aria-hidden="true" />
                    </button>
                    <span className="faint small">
                      {' '}
                      {t('library.sources.retrieved', { host: new URL(s.url).hostname, date: s.retrieved })}
                      {label.detail ? ` · ${label.detail}` : ''}
                    </span>
                  </li>
                )
              })}
            </ul>
            {preset.notes && <p className="small muted">{t('library.researchNote', { note: preset.notes })}</p>}
          </div>
        </Card>
      </div>

      <div className="lib-actions" role="region" aria-label={t('library.create.aria')}>
        <div className="grow">
          {generic && (
            <div className="lib-name">
              <label htmlFor="lib-name" className="small muted">
                {t('library.profileName')}
              </label>
              <input id="lib-name" className="input" value={name} placeholder={t('library.create.namePlaceholder')} onChange={(e) => setName(e.target.value)} maxLength={60} />
            </div>
          )}
          <p className="small">
            {profileExe
              ? withMono(t('library.create.watches', { exe: profileExe, list: ticked.length > 0 ? ticked.join(', ') : t('library.create.nothing') }), profileExe)
              : t('library.create.noExe')}
          </p>
          <p className="small muted">{t('library.create.note')}</p>
        </div>
        <AsyncButton
          variant="primary"
          disabled={!canCreate}
          onRun={async () => {
            if (!full) return
            await run(t('library.create.run'), () => invoke('library:createProfile', full), existing ? t('library.create.updated', { name: full.name }) : t('library.profileCreated', { name: full.name }))
          }}
        >
          {existing ? t('library.create.update') : t('library.create.run')}
        </AsyncButton>
      </div>

      {confirmReset && (
        <Modal
          title={t('library.reset.title')}
          onClose={() => setConfirmReset(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirmReset(false)}>
                {t('library.cancel')}
              </Button>
              <AsyncButton
                variant="danger"
                onRun={async () => {
                  const exe = existing?.exe ?? profileExe
                  if (!exe) return
                  const start = defaultSelection(preset, exe, builtInIds)
                  const sel: PresetSelection = { ...start, name: existing?.name ?? start.name }
                  const r = await run(t('library.resetToPreset'), () => invoke('library:createProfile', sel), t('library.reset.done'))
                  if (r) {
                    setTicks(toTicks(sel))
                    setConfirmReset(false)
                  }
                }}
              >
                {t('library.reset.button')}
              </AsyncButton>
            </>
          }
        >
          <p>
            {preset.bypass.recommended && builtInIds.includes(preset.bypass.profile ?? '')
              ? t('library.reset.bodyBypass', { name: existing?.name ?? '', bypass: preset.bypass.profile ?? '' })
              : t('library.reset.body', { name: existing?.name ?? '' })}
          </p>
        </Modal>
      )}
      {info.safeMode && <p className="small faint">{t('library.safeMode')}</p>}
    </div>
  )
}
