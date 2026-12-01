/**
 * The two cards at the top of the Dashboard:
 *  - the Ready check: Ready / Almost ready / Needs attention, built from signals the app already has,
 *    with one button for the most useful next step;
 *  - the Set up card: three first-run steps (admin helper, first game, overlay), each skippable,
 *    gone when they are done or closed.
 * The rules are in src/shared/friendly.ts and are unit tested.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { CircleAlert, CircleCheck, TriangleAlert } from 'lucide-react'
import { deriveReadyCheck, deriveSetupSteps, setupCardVisible, type ReadyInput } from '../../../shared/friendly'
import type { DoctorReport } from '../../../shared/doctor'
import { invoke } from '../api'
import { useGuide } from '../hooks'
import { useApp } from '../state'
import { useT } from '../i18n'
import { AsyncButton, Badge, Button, Card } from './ui'
import { ForecastSummary, useForecast } from './ForecastPanel' // forecast
import './friendly.css'

let doctorCache: { at: number; report: DoctorReport } | null = null
const DOCTOR_TTL_MS = 60_000

/** The Doctor's counts, read once a minute at most. `null` while unread or when the read failed. */
function useDoctorCounts(): ReadyInput['doctor'] {
  const [report, setReport] = useState<DoctorReport | null>(doctorCache?.report ?? null)
  useEffect(() => {
    if (doctorCache && Date.now() - doctorCache.at < DOCTOR_TTL_MS) return
    let alive = true
    invoke('doctor:run').then(
      (r) => {
        doctorCache = { at: Date.now(), report: r }
        if (alive) setReport(r)
      },
      () => undefined // the Doctor page shows why a check could not run; the Ready check just leaves it out
    )
    return () => {
      alive = false
    }
  }, [])
  if (!report) return null
  const audio = report.checks.filter((c) => c.group === 'audio')
  return {
    fail: report.counts.fail,
    warn: report.counts.warn,
    audioFail: audio.filter((c) => c.status === 'fail').length,
    audioWarn: audio.filter((c) => c.status === 'warn').length
  }
}

// forecast: begin (one line per game under the Ready check; the details are on the game's card)
function ForecastLine({ gameId, name }: { gameId: string; name: string }): ReactNode {
  const { go } = useApp()
  const t = useT()
  const state = useForecast(gameId)
  return (
    <li className="ready-forecast" data-testid={`ready-forecast-${gameId}`}>
      <span>{t('dashboard.readyCard.forecastGame', { name })}</span>
      <ForecastSummary state={state} />
      <Button size="small" variant="ghost" onClick={() => go('games')}>
        {t('common.details')}
      </Button>
    </li>
  )
}
// forecast: end

export function ReadyCard(): ReactNode {
  const { data, status, go, info } = useApp()
  const t = useT()
  const doctor = useDoctorCounts()
  const hotkeyProblem = status.hotkeys.overlay ?? status.hotkeys.gamma ?? status.hotkeys.crosshair
  // Safe mode reports the helper as "safe-mode" and every hotkey as off: nothing there needs fixing.
  const r = deriveReadyCheck({
    helper: status.helper.state,
    gameCount: data.games.length,
    overlayFps: status.overlay.fps,
    hotkeyProblem,
    doctor,
    lastError: status.lastError,
    safeMode: info.safeMode
  }, t)
  const Icon = r.state === 'ready' ? CircleCheck : r.state === 'almost' ? TriangleAlert : CircleAlert
  return (
    <section className="ready-card" data-state={r.state} aria-label={t('dashboard.readyCard.aria')}>
      <Icon className="ready-icon" data-state={r.state} size={30} aria-hidden="true" />
      <div>
        <h2>
          {r.headline}
        </h2>
        {r.state === 'ready' ? (
          <p className="ready-sub">{t('dashboard.readyCard.allGood')}</p>
        ) : (
          <ul>
            {r.reasons.slice(0, 3).map((x) => (
              <li key={x.id}>{x.text}</li>
            ))}
          </ul>
        )}
        {/* forecast: begin */}
        {data.games.length > 0 && (
          <ul className="ready-forecasts" aria-label={t('dashboard.readyCard.beforePlay')}>
            {data.games.slice(0, 3).map((g) => (
              <ForecastLine key={g.id} gameId={g.id} name={g.name} />
            ))}
          </ul>
        )}
        {/* forecast: end */}
      </div>
      {r.next && r.next.target.kind === 'page' && (
        <Button variant="primary" onClick={() => r.next && r.next.target.kind === 'page' && go(r.next.target.page)}>
          {r.next.label}
        </Button>
      )}
    </section>
  )
}

export function SetupCard(): ReactNode {
  const { data, status, go } = useApp()
  const t = useT()
  const guide = useGuide()
  const file = guide.state?.file
  const overlayOn = status.overlay.visible
  // Remember that the overlay was on once, so turning it off again does not reopen the step.
  useEffect(() => {
    if (overlayOn && file && !file.overlayEverOn && !guide.state?.loadError) void guide.update({ overlayEverOn: true }).catch(() => undefined)
    // guide.update is stable; the file object changes on every update
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overlayOn, file?.overlayEverOn])

  // Only for people who chose or were given a mode (new installs): the owner's existing install is left alone.
  if (data.settings.uiMode === undefined) return null
  if (!file || guide.state?.loadError) return null
  // After the tour: while it is still on offer the Dashboard stays quiet.
  if (guide.state?.offerTour) return null
  const steps = deriveSetupSteps({
    helper: status.helper.state,
    games: data.games,
    overlayVisibleNow: overlayOn,
    overlayEverOn: file.overlayEverOn === true,
    skipped: file.setupSkipped ?? []
  }, t)
  if (!setupCardVisible(steps, file.setupClosed === true)) return null
  const doneCount = steps.filter((s) => s.state === 'done').length
  const open = (id: string): void => {
    go(id === 'helper' ? 'settings' : id === 'game' ? 'library' : 'overlay')
  }
  return (
    <div className="setup-card">
      <Card title={t('dashboard.setupCard.title')} actions={<Badge>{t('dashboard.setupCard.progress', { done: doneCount, total: steps.length })}</Badge>}>
        <ol className="setup-steps">
          {steps.map((s, i) => (
            <li key={s.id} className="setup-step" data-state={s.state}>
              <span aria-hidden="true">{s.state === 'done' ? <CircleCheck size={20} /> : <span className="faint">{i + 1}</span>}</span>
              <div>
                <div className="step-title">
                  {s.title}
                  {s.state === 'done' && <span className="sr-only"> {t('dashboard.setupCard.done')}</span>}
                  {s.state === 'skipped' && <span className="faint small"> {t('dashboard.setupCard.skipped')}</span>}
                </div>
                <div className="step-text">{s.text}</div>
              </div>
              {s.state !== 'done' && (
                <div className="btn-row">
                  {s.state === 'open' && (
                    <>
                      <Button size="small" variant="primary" onClick={() => open(s.id)}>
                        {s.button}
                      </Button>
                      <AsyncButton size="small" variant="ghost" onRun={() => guide.update({ setupSkipped: [...(file.setupSkipped ?? []), s.id] })}>
                        {t('dashboard.setupCard.skip')}
                      </AsyncButton>
                    </>
                  )}
                </div>
              )}
            </li>
          ))}
        </ol>
        <div className="btn-row" style={{ marginTop: 12 }}>
          <AsyncButton size="small" variant="ghost" onRun={() => guide.update({ setupClosed: true })}>
            {t('dashboard.setupCard.hide')}
          </AsyncButton>
        </div>
      </Card>
    </div>
  )
}
