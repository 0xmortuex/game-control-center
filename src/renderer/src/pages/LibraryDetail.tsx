import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Activity, ArrowLeft, BookOpen, CircleAlert, Crosshair, ExternalLink, Gauge, Lightbulb, ListChecks, MonitorCog, Rocket, ShieldCheck, Sparkles, SunMedium, Undo2, Wand2 } from 'lucide-react'
import type { GamePreset } from '../../../shared/preset-schema'
import {
  antiCheatLabel,
  CONFIDENCE_LABELS,
  dataQualityLine,
  defaultSelection,
  evidenceQuality,
  exeStatus,
  GENRE_LABELS,
  hostTrustLabel,
  isGenericPreset,
  isLauncherPreset,
  MAX_PING_TARGETS,
  resolveGameExe,
  selectionFromProfile,
  sourceLabel,
  type PresetSelection
} from '../../../shared/library'
import { weakReason, weakReasonDetail, WEAK_NAME_NOTE, type WeakNameIndex } from '../../../shared/weak-names'
import type { DetectionResult, ExeCandidate, PowerPlan, ProcessGroup } from '../../../shared/types'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, CheckRow, Modal, Notice, PageHead, Segmented, Spinner } from '../components/ui'
import { LIBRARY_HEADER } from './Library'
import { CrosshairGameChoice, CrosshairNote } from '../components/CrosshairGame'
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

const POWER_OPTIONS: { value: Ticks['powerPlan']; label: string }[] = [
  { value: 'none', label: 'Keep current plan' },
  { value: 'high', label: 'High performance' },
  { value: 'ultimate', label: 'Ultimate performance' }
]

const GAMMA_LABEL: Record<Ticks['gammaPreset'], string> = { off: 'Off', light: 'Light', strong: 'Strong' }

function impactTone(v: 'low' | 'medium' | 'high'): 'default' | 'accent' {
  return v === 'high' ? 'accent' : 'default'
}
function riskTone(v: 'none' | 'low' | 'medium'): 'ok' | 'warn' | 'danger' {
  return v === 'none' ? 'ok' : v === 'low' ? 'warn' : 'danger'
}

function Chips({ impact, risk }: { impact: 'low' | 'medium' | 'high'; risk: 'none' | 'low' | 'medium' }): ReactNode {
  return (
    <span className="lib-chips-inline">
      <Badge tone={impactTone(impact)}>Impact: {impact}</Badge>
      <Badge tone={riskTone(risk)}>Risk: {risk}</Badge>
    </span>
  )
}

function turkeyBadge(status: GamePreset['network']['turkey']['status']): ReactNode {
  switch (status) {
    case 'blocked':
      return <Badge tone="danger">Reported blocked in Turkey</Badge>
    case 'throttled':
      return <Badge tone="warn">Reported throttled in Turkey</Badge>
    case 'ok':
      return <Badge tone="ok">Reported working in Turkey</Badge>
    case 'unknown':
      return <Badge>Turkey: no evidence found</Badge>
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
        <Badge tone="ok">Program name from a source</Badge> <span className="mono">{status.exe}</span> is listed as the game's program by a source. Profiles for this game watch for it.
      </>
    )
  } else if (status.kind === 'confirmed') {
    summary = (
      <>
        <Badge tone="ok">Confirmed by you</Badge> <span className="mono">{status.exe}</span> was confirmed on this PC. Profiles for this game watch for it.
      </>
    )
  } else if (status.kind === 'unconfirmed') {
    summary = (
      <>
        <Badge tone="warn">Unconfirmed program name</Badge> No source verifies this game's program name
        {status.listed.length > 0 ? (
          <>
            ; the research lists <span className="mono">{status.listed.join(', ')}</span> without verifying it
          </>
        ) : null}
        . The app will not guess: pick the program below (from the install folder or from what is running) and confirm it, or create the profile after you have.
      </>
    )
  } else {
    summary = <>This is a general preset. Start the game, then pick its program from the running programs below; the profile will watch for exactly that program.</>
  }

  return (
    <Card title="Program name" icon={ListChecks} className="span-all">
      <div className="stack">
        <p className="lib-p">{summary}</p>
        {weak && (
          <Notice tone="warn" title={WEAK_NAME_NOTE}>
            {weakReasonDetail(weak)} It never starts a bypass, boost, gamma change or overlay by itself.{' '}
            {folderKnown
              ? "The game's folder is known, so it is matched there."
              : "The game's folder is not known yet, so this profile will not react to it: find the game on this PC (Scan this PC again) or confirm the program below while the game runs."}
          </Notice>
        )}
        {detected && (
          <p className="small muted">
            Found on this PC in <span className="mono">{detected.installDir}</span> ({detected.launcher}, matched by {detected.matchedBy.replace(/-/g, ' ')} as "{detected.foundAs}").
          </p>
        )}
        {!generic && !choosing && (
          <div className="btn-row">
            <Button size="small" onClick={() => setChoosing(true)}>
              Choose a different program
            </Button>
            {status.kind === 'confirmed' && (
              <AsyncButton size="small" variant="ghost" onRun={() => run('Clear confirmation', () => invoke('library:clearExe', preset.id), 'Confirmation cleared')}>
                Clear my confirmation
              </AsyncButton>
            )}
          </div>
        )}
        {choosing && (
          <div className="grid cols-2">
            {!generic && (
              <div className="field">
                <span className="label">In the install folder</span>
                {candidates === null ? (
                  <div className="row">
                    <Spinner /> <span className="muted small">Reading the folder</span>
                  </div>
                ) : candidates.length === 0 ? (
                  <p className="muted small">
                    {detected ? 'No program files in the top levels of the install folder. Many games keep the real one deeper: start the game and pick it from the running programs instead.' : 'The game was not found on this PC, so there is no folder to look in. Start it and pick it from the running programs.'}
                  </p>
                ) : (
                  <div className="list lib-pick">
                    {candidates.map((c) => (
                      <button key={c.relPath} type="button" className="list-item" aria-selected={selected === c.name} onClick={() => setSelected(c.name)}>
                        <span className="grow">
                          <span className="mono small">{c.name}</span>
                          <span className="sub">
                            {c.relPath}
                            {c.listedByPreset ? ' (listed by the research, unverified)' : ''}
                            {detected?.exeHint?.toLowerCase() === c.name.toLowerCase() ? ' (named by the launcher manifest)' : ''}
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            <div className="field">
              <span className="label">Running now</span>
              <input className="input" aria-label="Filter running programs" placeholder="Filter by name" value={filter} onChange={(e) => setFilter(e.target.value)} />
              {running === null ? (
                <div className="row">
                  <Spinner /> <span className="muted small">Reading the process list</span>
                </div>
              ) : (
                <div className="list lib-pick">
                  {runningShown.length === 0 && <span className="muted small">No running program matches.</span>}
                  {runningShown.map((g) => {
                    const isCurrent = (generic ? pickedExe : selected).toLowerCase() === g.name.toLowerCase()
                    return (
                      <button key={g.name} type="button" className="list-item" aria-selected={isCurrent} onClick={() => (generic ? onPick(g.name) : setSelected(g.name))}>
                        <span className="grow mono small">
                          {g.name}
                                                      {listedLower.has(g.name.toLowerCase()) ? (weakListed(g.name) ? ' (listed by the research; shared or generic name)' : ' (listed by the research)') : ''}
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
                const r = await run('Confirm program', () => invoke('library:confirmExe', preset.id, current), `${current} confirmed for ${preset.name}`)
                if (r) {
                  setChoosing(false)
                  setSelected('')
                }
              }}
            >
              {current === '' ? 'Pick a program to confirm' : `Confirm ${current}`}
            </AsyncButton>
            {status.kind !== 'unconfirmed' && (
              <Button variant="ghost" onClick={() => setChoosing(false)}>
                Cancel
              </Button>
            )}
          </div>
        )}
        {generic && pickedExe === '' && <p className="small muted">No program picked yet.</p>}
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
  const looksLikePerformance = activePlan !== null && /performance|ultimate|highest|bitsum|gaming/i.test(activePlan.name)

  const bypassOffered = preset.bypass.recommended && preset.bypass.profile !== null && builtInIds.includes(preset.bypass.profile)
  const ac = preset.antiCheat
  const concerns = new Set(ac?.gccConcerns ?? [])
  const closeNames = [...new Set([...preset.boost.closeSuggestions.map((s) => s.exe), ...ticks.closeApps])]
  const suspendNames = [...new Set([...preset.boost.suspendSuggestions.map((s) => s.exe), ...ticks.suspendApps])]
  const why = (list: { exe: string; why: string }[], exe: string): string | null => list.find((s) => s.exe.toLowerCase() === exe.toLowerCase())?.why ?? null

  const canCreate = profileExe !== null && (generic ? name.trim() !== '' : true)
  const full: PresetSelection | null = profileExe ? { ...ticks, presetId: preset.id, exe: profileExe, name: generic ? name.trim() : name.trim() || preset.name } : null

  const ticked = [
    ticks.bypassProfileId ? 'bypass profile' : null,
    ticks.closeApps.length ? `close ${ticks.closeApps.length}` : null,
    ticks.suspendApps.length ? `suspend ${ticks.suspendApps.length}` : null,
    ticks.raisePriority ? 'high priority' : null,
    ticks.powerPlan !== 'none' ? `${ticks.powerPlan} power plan` : null,
    ticks.gammaPreset !== 'off' ? `gamma ${ticks.gammaPreset}` : null,
    ticks.overlay ? 'overlay' : null
  ].filter((x): x is string => x !== null)

  const slotsUsed = data.settings.pingTargets.length

  return (
    <div className="page">
      <PageHead
        title={preset.name}
        sub={
          <>
            {GENRE_LABELS[preset.genre]}
            {isLauncherPreset(preset) ? ' · launcher' : ''}
            {' · '}
            {antiCheatLabel(preset)}
          </>
        }
        actions={
          <Button icon={ArrowLeft} onClick={onBack}>
            Back to the library
          </Button>
        }
      />

      <div className="lib-badges">
        <Badge>{CONFIDENCE_LABELS[preset.confidence]}</Badge>
        {status.kind === 'unconfirmed' && <Badge tone="warn">Unconfirmed program name</Badge>}
        {detection?.games.some((g) => g.presetId === preset.id) && <Badge tone="ok">On this PC</Badge>}
        {existing && <Badge tone="accent">Profile exists</Badge>}
        <span className="small muted">Researched {preset.lastVerified}</span>
      </div>
      <p className="small muted" data-testid="data-quality">
        {dataQualityLine(preset)}
      </p>

      <Notice tone="info" title={LIBRARY_HEADER}>
        This page only shows suggestions. Ticking a box changes nothing on your PC; "Create profile" at the bottom saves an ordinary game profile, and the usual preview before a boost stays.
      </Notice>

      {existing && (
        <Notice tone="info" title={`A profile for this game already exists: ${existing.name}`}>
          {existing.presetId === preset.id ? 'It was made from this preset. ' : 'You made it by hand. '}The boxes below start from what it has now, so saving keeps your choices. "Reset to preset" puts back the preset's own starting choices.
          <div className="btn-row lib-inline-actions">
            <Button size="small" icon={Undo2} onClick={() => setConfirmReset(true)}>
              Reset to preset
            </Button>
            <Button size="small" variant="ghost" onClick={() => go('games')}>
              Open Games
            </Button>
          </div>
        </Notice>
      )}
      {generic && madeHere.length > 0 && (
        <p className="small muted">Already attached from this preset: {madeHere.map((g) => `${g.name} (${g.exe})`).join(', ')}.</p>
      )}

      <div className="grid cols-2">
        <ProgramCard preset={preset} detection={detection} weakNames={weakNames} candidates={candidates} pickedExe={pickedExe} onPick={(e) => {
          setPickedExe(e)
          if (name === '') setName(e.replace(/\.exe$/i, ''))
        }} />

        <Card title="Anti-cheat" icon={ShieldCheck} className="span-all">
          <div className="stack">
            <p className="lib-p">{antiCheatLabel(preset)}.</p>
            {ac?.notes && <p className="lib-p muted">{ac.notes}</p>}
            {concerns.size > 0 ? (
              <Notice tone="warn" title={`Worth being careful with: ${[...concerns].join(', ')}`}>
                The sources flag these Control Center features for this game. Compatibility is "not documented", which is not the same as safe. Leave them unticked unless you accept the risk of a ban or a refused change.
              </Notice>
            ) : (
              <p className="small muted">No known issue with the Control Center's features is documented for this game. That is not a promise that there is none.</p>
            )}
          </div>
        </Card>

        <Card title="Bypass" icon={ShieldCheck}>
          <div className="stack">
            <div className="lib-turkey" data-testid="turkey-block">
              {turkeyBadge(preset.network.turkey.status)}
              <Badge>Evidence quality: {evidenceQuality(preset.network.turkey.evidence) ?? 'not stated'}</Badge>
              <p className="lib-p">{preset.network.turkey.evidence ?? 'No evidence for or against a block in Turkey was found.'}</p>
              {preset.network.turkey.bypassHint && <p className="lib-p muted">{preset.network.turkey.bypassHint}</p>}
            </div>
            {bypassOffered ? (
              <CheckRow
                label={`Start the "${preset.bypass.profile ?? ''}" bypass profile when this game starts`}
                desc={preset.bypass.reason ?? undefined}
                checked={ticks.bypassProfileId !== null}
                onChange={(v) => setTicks({ ...ticks, bypassProfileId: v ? preset.bypass.profile : null })}
              />
            ) : (
              <p className="small muted">
                {preset.bypass.recommended ? `The data recommends the "${preset.bypass.profile ?? ''}" profile, but no built-in profile with that name exists here.` : (preset.bypass.reason ?? 'No bypass is recommended for this game.')}
              </p>
            )}
          </div>
        </Card>

        <Card title="Game boost" icon={Rocket}>
          <div className="stack">
            <p className="small muted">Suggestions only. Boost is always previewed first and everything is put back when the game exits.</p>
            <div className="btn-row">
              <Button
                size="small"
                icon={Wand2}
                onClick={() => setTicks({ ...ticks, closeApps: preset.boost.closeSuggestions.map((s) => s.exe), suspendApps: preset.boost.suspendSuggestions.map((s) => s.exe) })}
              >
                Select the usual suspects
              </Button>
              <Button size="small" variant="ghost" onClick={() => setTicks({ ...ticks, closeApps: [], suspendApps: [] })}>
                Clear
              </Button>
            </div>
            <div className="field">
              <span className="label">Close while playing (asked politely first)</span>
              {closeNames.length === 0 && <span className="muted small">No suggestion.</span>}
              {closeNames.map((e) => (
                <CheckRow key={e} label={e} mono desc={why(preset.boost.closeSuggestions, e) ?? 'From your current profile.'} checked={ticks.closeApps.some((x) => x.toLowerCase() === e.toLowerCase())} onChange={(v) => setTicks({ ...ticks, closeApps: toggle(ticks.closeApps, e, v), suspendApps: v ? toggle(ticks.suspendApps, e, false) : ticks.suspendApps })} />
              ))}
            </div>
            <div className="field">
              <span className="label">Suspend while playing (frozen, not closed)</span>
              {suspendNames.length === 0 && <span className="muted small">No suggestion.</span>}
              {suspendNames.map((e) => (
                <CheckRow key={e} label={e} mono desc={why(preset.boost.suspendSuggestions, e) ?? 'From your current profile.'} checked={ticks.suspendApps.some((x) => x.toLowerCase() === e.toLowerCase())} onChange={(v) => setTicks({ ...ticks, suspendApps: toggle(ticks.suspendApps, e, v), closeApps: v ? toggle(ticks.closeApps, e, false) : ticks.closeApps })} />
              ))}
            </div>
            <CheckRow
              label="Raise the game's priority to High"
              desc={preset.boost.raisePriority ? 'The data suggests this.' : 'The data does not suggest this.'}
              checked={ticks.raisePriority}
              onChange={(v) => setTicks({ ...ticks, raisePriority: v })}
            />
            {concerns.has('priority') && <Notice tone="warn">The sources flag priority changes as a concern for this game's anti-cheat. Windows or the anti-cheat may refuse it; the app reports that and does not retry.</Notice>}
            {concerns.has('suspend') && <Notice tone="warn">The sources flag suspending other programs as a concern for this game's anti-cheat.</Notice>}
            <div className="field">
              <span className="label">Power plan</span>
              <Segmented label="Power plan" value={ticks.powerPlan} options={POWER_OPTIONS} onChange={(v) => setTicks({ ...ticks, powerPlan: v })} />
              <span className="hint">
                {preset.boost.powerPlan === 'keep' ? 'The data suggests keeping your current plan.' : `The data suggests ${preset.boost.powerPlan === 'ultimate' ? 'Ultimate' : 'High'} performance.`} "Keep current plan" is the default and changes nothing.
              </span>
              {plansError && <span className="hint">Could not read the power plans: {plansError}</span>}
              {activePlan && looksLikePerformance && (
                <Notice tone="warn" title={`Your current plan "${activePlan.name}" already looks like a performance plan`}>
                  Switching to another plan may not help and can make things worse. Keep it unless you know why.
                </Notice>
              )}
              {activePlan && !looksLikePerformance && <span className="hint">Current plan: {activePlan.name}</span>}
            </div>
            {preset.boost.notes && <p className="small muted">{preset.boost.notes}</p>}
          </div>
        </Card>

        <Card title="Gamma light" icon={SunMedium}>
          <div className="stack">
            <Segmented
              label="Gamma while playing"
              value={ticks.gammaPreset}
              options={(['off', 'light', 'strong'] as const).map((g) => ({ value: g, label: GAMMA_LABEL[g] }))}
              onChange={(v) => setTicks({ ...ticks, gammaPreset: v })}
            />
            <p className="small muted">
              The data suggests: <strong>{GAMMA_LABEL[preset.gamma.recommended]}</strong>. {preset.gamma.why ?? ''}
            </p>
            {preset.gamma.concern && <Notice tone="warn" title="Anti-cheat concern">{preset.gamma.concern}</Notice>}
            {concerns.has('gamma') && !preset.gamma.concern && (
              <Notice tone="warn">The sources flag screen gamma changes as a concern for this game's anti-cheat.</Notice>
            )}
          </div>
        </Card>

        <Card title="Overlay" icon={Gauge}>
          <div className="stack">
            <CheckRow
              label="Show the overlay while playing"
              desc={preset.overlay.ok ? 'A separate click-through window; nothing is injected into the game.' : 'The data says the overlay is not a good idea for this game.'}
              checked={ticks.overlay}
              onChange={(v) => setTicks({ ...ticks, overlay: v })}
            />
            {preset.overlay.notes && <p className="small muted">{preset.overlay.notes}</p>}
            {(concerns.has('overlay') || !preset.overlay.ok) && <Notice tone="warn">The sources flag overlay windows as a concern for this game.</Notice>}
          </div>
        </Card>

        <Card title="Crosshair" icon={Crosshair} className="span-all">
          <div className="stack">
            {existing ? (
              <CrosshairGameChoice game={existing} />
            ) : (
              <>
                <p className="small" style={{ margin: 0 }}>
                  Create the profile first (the button at the bottom of this page). Then you can choose a crosshair for {preset.name} here. It is never switched on by itself.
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

        <Card title="Ping targets" icon={Activity}>
          <div className="stack">
            {preset.network.pingTargets.length === 0 ? (
              <p className="small muted">No host is listed for this game. Add your own in the Network page.</p>
            ) : (
              <>
                {preset.network.pingTargets.map((t) => (
                  <CheckRow
                    key={t.host}
                    label={`${t.label}`}
                    desc={
                      <>
                        <span className="mono">{t.host}</span> {'·'} {hostTrustLabel(t.verified)}. {t.why}
                      </>
                    }
                    checked={pingPick.includes(t.host)}
                    onChange={(v) => setPingPick(v ? [...pingPick, t.host] : pingPick.filter((h) => h !== t.host))}
                  />
                ))}
                <div className="btn-row">
                  <AsyncButton
                    icon={Activity}
                    disabled={pingPick.length === 0}
                    onRun={async () => {
                      const r = await run('Add ping targets', () => invoke('library:addPingTargets', preset.id, pingPick))
                      if (r) {
                        const skipped = r.result.skipped.map((s) => `${s.host} (${s.reason})`).join('; ')
                        setPingPick([])
                        setNotice(`${r.result.added.length} added to the Network panel${skipped ? `. Not added: ${skipped}` : ''}.`)
                      }
                    }}
                  >
                    Add selected to the Network panel
                  </AsyncButton>
                  <span className="small muted">
                    {slotsUsed} of {MAX_PING_TARGETS} Network targets used
                  </span>
                </div>
                {notice && <p className="small" role="status">{notice}</p>}
              </>
            )}
            {preset.network.ports && <p className="small muted">Ports: {preset.network.ports}</p>}
            {preset.network.tips.map((t, i) => (
              <p key={i} className="small muted">
                {t}
              </p>
            ))}
          </div>
        </Card>

        <Card title="Windows settings" icon={MonitorCog} className="span-all">
          <div className="stack">
            <p className="small muted">The app does not change these. The button opens the matching Windows Settings page so you can look and decide.</p>
            {preset.windowsSettings.length === 0 && <p className="muted small">No suggestion.</p>}
            {preset.windowsSettings.map((w, i) => (
              <div key={i} className="lib-item">
                <div className="grow">
                  <div className="lib-item-title">{w.title}</div>
                  <p className="lib-p muted">{w.advice}</p>
                  <Chips impact={w.impact} risk={w.risk} />
                </div>
                {w.settingsUri && (
                  <AsyncButton size="small" icon={ExternalLink} onRun={() => run('Open Windows Settings', () => invoke('library:openSettingsPage', w.settingsUri as string))} aria-label={`Open Windows Settings for ${w.title}`}>
                    Open Windows Settings
                  </AsyncButton>
                )}
              </div>
            ))}
          </div>
        </Card>

        <Card title="In-game tips" icon={Lightbulb} className="span-all">
          <div className="stack">
            {preset.inGameTips.length === 0 && <p className="muted small">No suggestion.</p>}
            {preset.inGameTips.map((t, i) => (
              <div key={i} className="lib-item">
                <div className="grow">
                  <div className="lib-item-title">{t.title}</div>
                  <p className="lib-p muted">{t.detail}</p>
                  <Chips impact={t.impact} risk={t.risk} />
                </div>
              </div>
            ))}
          </div>
        </Card>

        <Card title="Known issues" icon={CircleAlert}>
          <div className="stack">
            {preset.knownIssues.length === 0 && <p className="muted small">None listed.</p>}
            {preset.knownIssues.map((k, i) => (
              <div key={i}>
                <div className="lib-item-title">{k.issue}</div>
                {k.workaround && <p className="lib-p muted">{k.workaround}</p>}
              </div>
            ))}
          </div>
        </Card>

        <Card title="What players of this game usually need" icon={Sparkles}>
          <ul className="lib-list">
            {preset.whatPlayersNeed.length === 0 && <li className="muted">Nothing listed.</li>}
            {preset.whatPlayersNeed.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </Card>

        <Card title="Sources" icon={BookOpen} className="span-all">
          <div className="stack">
            <p className="small muted">
              Links open in your default browser. Retrieved dates are when the research read the page (researched {preset.lastVerified}). Where the sources disagree or say nothing, the entry says so.
            </p>
            {preset.sources.length === 0 && <p className="muted small">No sources are listed.</p>}
            <ul className="lib-list">
              {preset.sources.map((s, i) => {
                const label = sourceLabel(s)
                return (
                  <li key={i}>
                    <button type="button" className="link-btn" onClick={() => void run('Open source', () => invoke('library:openSource', s.url))}>
                      {label.text}
                      <ExternalLink size={13} aria-hidden="true" />
                    </button>
                    <span className="faint small">
                      {' '}
                      {new URL(s.url).hostname} {'·'} retrieved {s.retrieved}
                      {label.detail ? ` · ${label.detail}` : ''}
                    </span>
                  </li>
                )
              })}
            </ul>
            {preset.notes && <p className="small muted">Research note: {preset.notes}</p>}
          </div>
        </Card>
      </div>

      <div className="lib-actions" role="region" aria-label="Create a profile from the ticked choices">
        <div className="grow">
          {generic && (
            <div className="lib-name">
              <label htmlFor="lib-name" className="small muted">
                Profile name
              </label>
              <input id="lib-name" className="input" value={name} placeholder="The game's name" onChange={(e) => setName(e.target.value)} maxLength={60} />
            </div>
          )}
          <p className="small">
            {profileExe ? (
              <>
                Profile watches <span className="mono">{profileExe}</span>. Ticked: {ticked.length > 0 ? ticked.join(', ') : 'nothing (a profile with every feature off)'}.
              </>
            ) : (
              <>No program name is verified or confirmed yet, so a profile cannot be created. Confirm one above first.</>
            )}
          </p>
          <p className="small muted">Creating a profile changes nothing on your PC. Boost still shows a preview and waits for your click when the game starts.</p>
        </div>
        <AsyncButton
          variant="primary"
          disabled={!canCreate}
          onRun={async () => {
            if (!full) return
            await run('Create profile', () => invoke('library:createProfile', full), existing ? `Profile "${full.name}" updated` : `Profile "${full.name}" created`)
          }}
        >
          {existing ? 'Update profile' : 'Create profile'}
        </AsyncButton>
      </div>

      {confirmReset && (
        <Modal
          title="Reset to preset?"
          onClose={() => setConfirmReset(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirmReset(false)}>
                Cancel
              </Button>
              <AsyncButton
                variant="danger"
                onRun={async () => {
                  const exe = existing?.exe ?? profileExe
                  if (!exe) return
                  const start = defaultSelection(preset, exe, builtInIds)
                  const sel: PresetSelection = { ...start, name: existing?.name ?? start.name }
                  const r = await run('Reset to preset', () => invoke('library:createProfile', sel), 'Profile reset to the preset')
                  if (r) {
                    setTicks(toTicks(sel))
                    setConfirmReset(false)
                  }
                }}
              >
                Reset
              </AsyncButton>
            </>
          }
        >
          <p>
            The profile "{existing?.name}" gets the preset's starting choices: {preset.bypass.recommended && builtInIds.includes(preset.bypass.profile ?? '') ? `the ${preset.bypass.profile} bypass profile, ` : ''}no apps closed or suspended, no priority change, your current power plan, gamma off and no overlay. Auto-apply is not changed. You can tick things again afterwards.
          </p>
        </Modal>
      )}
      {info.safeMode && <p className="small faint">Safe mode: opening Windows Settings pages and links is switched off.</p>}
    </div>
  )
}
