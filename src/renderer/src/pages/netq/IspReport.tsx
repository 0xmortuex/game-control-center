// isp: begin
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { FileText, Route, ShieldCheck, Trash } from 'lucide-react'
import type { IspReportFormat, IspReportResult, IspSnapshot, RouteHop, RouteResult } from '../../../../shared/isp'
import { explainRouteFailure, ispSummaryText, routeTone, routeZoneText } from '../../../../shared/friendly'
import { errorMessage, invoke } from '../../api'
import { AsyncButton, Button, Card, CheckRow, Field, Modal, Notice, Segmented } from '../../components/ui'
import { useApp } from '../../state'
import { useI18n } from '../../i18n'
import type { I18n } from '../../../../shared/i18n'
import { msText } from '../network-logic'
import './netq.css'

const POLL_MS = 15_000

function hopLoss(h: RouteHop, i: Pick<I18n, 't' | 'fmt'>): string {
  return h.lossPercent === null ? i.t('network.ispr.na') : i.t('network.ispr.hopLoss', { loss: i.fmt.percent(h.lossPercent), probes: h.probes ?? '?' })
}

/** One bar per UTC day: how many measured minutes showed a problem. */
function EvidenceChart({ snap }: { snap: IspSnapshot }): ReactNode {
  const { t } = useI18n()
  if (snap.days.length === 0) return null
  const worst = Math.max(...snap.days.map((d) => (d.windows === 0 ? 0 : d.problems / d.windows)), 0.01)
  return (
    <div
      className="isp-chart"
      role="img"
      aria-label={t('network.ispr.chartAria', { days: snap.days.map((d) => t('network.ispr.chartDay', { day: d.day, problems: d.problems, windows: d.windows })).join('; ') })}
    >
      {snap.days.map((d) => {
        const share = d.windows === 0 ? 0 : d.problems / d.windows
        return (
          <div key={d.day} className="isp-bar-col" title={t('network.ispr.barTitle', { day: d.day, problems: d.problems, windows: d.windows })}>
            <div className="isp-bar-track">
              <div className={share === 0 ? 'isp-bar ok' : 'isp-bar bad'} style={{ height: `${Math.max(share === 0 ? 4 : 8, (share / worst) * 100)}%` }} />
            </div>
            <span className="isp-bar-label">{d.day.slice(5)}</span>
          </div>
        )
      })}
    </div>
  )
}

function RouteCard({ r }: { r: RouteResult }): ReactNode {
  const i18n = useI18n()
  const { t, fmt } = i18n
  return (
    <Card
      title={r.tool === 'tracert' ? t('network.ispr.quick') : t('network.ispr.long')}
      icon={Route}
      actions={
        <span className="faint small">
          {fmt.time(r.at, { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · {t('network.ispr.seconds', { seconds: r.seconds })}
        </span>
      }
    >
      <div className="stack">
        <Notice tone={routeTone(r.verdict.kind)} title={r.verdict.headline}>
          {r.verdict.detail.map((d) => (
            <span key={d} style={{ display: 'block' }}>
              {d}
            </span>
          ))}
        </Notice>
        <table className="table" aria-label={t('network.ispr.hopsAria', { tool: r.tool })}>
          <thead>
            <tr>
              <th>{t('network.ispr.colHop')}</th>
              <th>{t('network.ispr.colAddress')}</th>
              <th>{t('network.ispr.colWhere')}</th>
              <th>{t('network.ispr.colDelay')}</th>
              <th>{t('network.ispr.colLost')}</th>
            </tr>
          </thead>
          <tbody>
            {r.hops.map((h) => (
              <tr key={h.hop} className={h.hop === r.verdict.startHop ? 'isp-start-hop' : undefined}>
                <td>{h.hop}</td>
                <td className="mono">{h.address ?? t('network.ispr.noAnswer')}</td>
                <td className="small">{routeZoneText(h.zone, t)}</td>
                <td>{h.medianMs === null ? t('network.ispr.na') : msText(Math.round(h.medianMs), i18n)}</td>
                <td>{hopLoss(h, i18n)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="faint small" style={{ margin: 0 }}>
          {r.caveat}
        </p>
      </div>
    </Card>
  )
}

const FORMATS: readonly IspReportFormat[] = ['markdown', 'text', 'html']
const FORMAT_KEY = { markdown: 'network.ispr.fmtMd', text: 'network.ispr.fmtTxt', html: 'network.ispr.fmtHtml' } as const satisfies Record<IspReportFormat, string>

export function IspReportTab({ onOpenQuality }: { onOpenQuality: () => void }): ReactNode {
  const { run } = useApp()
  const i18n = useI18n()
  const { t, fmt } = i18n
  const [snap, setSnap] = useState<IspSnapshot | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [targetId, setTargetId] = useState('')
  const [routeBusy, setRouteBusy] = useState<'quick' | 'long' | null>(null)
  const [routeError, setRouteError] = useState<ReturnType<typeof explainRouteFailure> | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [name, setName] = useState('')
  const [account, setAccount] = useState('')
  const [notes, setNotes] = useState('')
  const [includeGames, setIncludeGames] = useState(false)
  const [format, setFormat] = useState<IspReportFormat>('markdown')
  const [saved, setSaved] = useState<IspReportResult | null>(null)
  const alive = useRef(true)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const s = await invoke('isp:get')
      if (alive.current) {
        setSnap(s)
        setLoadError(null)
      }
    } catch (err) {
      if (alive.current) setLoadError(errorMessage(err))
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void refresh()
    const timer = setInterval(() => void refresh(), POLL_MS)
    return () => {
      alive.current = false
      clearInterval(timer)
    }
  }, [refresh])

  if (loadError)
    return (
      <Notice tone="danger" title={t('network.ispr.loadFailed')}>
        {loadError}
      </Notice>
    )
  if (!snap) return <div className="empty">{t('network.ispr.reading')}</div>

  const summary = ispSummaryText({ measuredWindows: snap.measuredWindows, problemWindows: snap.problemWindows, days: snap.days.length }, i18n)
  const chosen = snap.targets.find((x) => x.id === targetId) ?? snap.targets[0] ?? null

  const route = async (mode: 'quick' | 'long'): Promise<void> => {
    if (!chosen) return
    setRouteError(null)
    setRouteBusy(mode)
    try {
      await invoke('isp:route', { targetId: chosen.id, mode })
    } catch (err) {
      if (alive.current) setRouteError(explainRouteFailure(errorMessage(err), t))
    } finally {
      if (alive.current) setRouteBusy(null)
      await refresh()
    }
  }

  const makeReport = async (): Promise<void> => {
    const r = await run(t('network.ispr.makeRun'), () => invoke('isp:report', { format, name, accountNumber: account, notes, includeGames }))
    if (r) setSaved(r)
  }

  return (
    <div className="stack">
      <Notice tone={summary.tone} title={summary.title}>
        {summary.text}
      </Notice>

      <div className="grid cols-2">
        <Card title={t('network.ispr.evidence')} icon={ShieldCheck} actions={<span className="faint small">{t('network.ispr.keptFor', { days: snap.retentionDays })}</span>}>
          <div className="stack">
            <EvidenceChart snap={snap} />
            {snap.days.length === 0 && (
              <div className="btn-row">
                <Button size="small" onClick={onOpenQuality}>
                  {t('network.wifi.openQuality')}
                </Button>
              </div>
            )}
            {snap.recent.length > 0 && (
              <table className="table" aria-label={t('network.ispr.latestAria')}>
                <thead>
                  <tr>
                    <th>{t('network.ispr.colWhen')}</th>
                    <th>{t('network.ispr.colTarget')}</th>
                    <th>{t('network.ispr.colLostShort')}</th>
                    <th>{t('network.ispr.colP95')}</th>
                    <th>{t('network.ping.jitter')}</th>
                  </tr>
                </thead>
                <tbody>
                  {snap.recent.slice(0, 8).map((w) => (
                    <tr key={`${w.at}-${w.host}-${w.port ?? 'p'}`}>
                      <td>{new Date(w.at).toISOString().slice(5, 16).replace('T', ' ')}</td>
                      <td>{w.target}</td>
                      <td>{fmt.percent(w.lossPercent, 1)}</td>
                      <td>{w.p95 === null ? t('network.ispr.na') : msText(Math.round(w.p95), i18n)}</td>
                      <td>{w.jitter === null ? t('network.ispr.na') : msText(w.jitter, i18n, 1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="isp-retention">
              <span className="label" id="isp-keep-label">
                {t('network.ispr.keepFor')}
              </span>
              <Segmented
                label={t('network.ispr.keepFor')}
                value={String(snap.retentionDays)}
                options={snap.retentionOptions.map((d) => ({ value: String(d), label: t('network.ispr.daysOption', { days: d }) }))}
                onChange={(v) => void run(t('network.ispr.retentionRun'), () => invoke('isp:setRetention', Number(v))).then((s) => s && setSnap(s))}
              />
              <Button variant="danger" size="small" icon={Trash} disabled={snap.problemWindows === 0 && snap.days.length === 0} onClick={() => setConfirmClear(true)}>
                {t('network.ispr.clear')}
              </Button>
            </div>
          </div>
        </Card>

        <Card title={t('network.ispr.routeTitle')} icon={Route}>
          <div className="stack">
            <p className="muted small" style={{ margin: 0 }}>
              {t('network.ispr.routeIntro')}
            </p>
            {snap.targets.length === 0 ? (
              <Notice>{t('network.ispr.openQualityOnce')}</Notice>
            ) : (
              <Field label={t('network.ispr.traceTo')} htmlFor="isp-target">
                <select id="isp-target" className="input" value={chosen?.id ?? ''} onChange={(e) => setTargetId(e.target.value)} disabled={routeBusy !== null}>
                  {snap.targets.map((x) => (
                    <option key={x.id} value={x.id}>
                      {t('network.ispr.targetOption', { label: x.label, host: x.host })}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <div className="btn-row">
              <Button variant="primary" icon={Route} disabled={chosen === null || routeBusy !== null} busy={routeBusy === 'quick'} onClick={() => void route('quick')}>
                {t('network.ispr.runQuick')}
              </Button>
              <Button disabled={chosen === null || routeBusy !== null} busy={routeBusy === 'long'} onClick={() => void route('long')}>
                {t('network.ispr.runLong')}
              </Button>
              {routeBusy !== null && (
                <Button variant="danger" onClick={() => void invoke('isp:routeCancel')}>
                  {t('network.ispr.cancel')}
                </Button>
              )}
            </div>
            <span className="faint small">{t('network.ispr.durations')}</span>
            {routeError && (
              <Notice tone="warn" title={routeError.what}>
                {routeError.todo}
              </Notice>
            )}
          </div>
        </Card>
      </div>

      {snap.routes.tracert && <RouteCard r={snap.routes.tracert} />}
      {snap.routes.pathping && <RouteCard r={snap.routes.pathping} />}

      <Card title={t('network.ispr.reportTitle')} icon={FileText}>
        <div className="stack">
          <p className="muted small" style={{ margin: 0 }}>
            {t('network.ispr.reportIntro')}
          </p>
          <div className="row">
            <Field label={t('network.ispr.name')} htmlFor="isp-name">
              <input id="isp-name" className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label={t('network.ispr.account')} htmlFor="isp-account">
              <input id="isp-account" className="input" value={account} maxLength={40} onChange={(e) => setAccount(e.target.value)} />
            </Field>
          </div>
          <Field label={t('network.ispr.notes')} htmlFor="isp-notes" hint={t('network.ispr.notesHint')}>
            <textarea id="isp-notes" className="input" rows={3} maxLength={600} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
          <CheckRow label={t('network.ispr.includeGames')} desc={t('network.ispr.includeGamesDesc')} checked={includeGames} onChange={setIncludeGames} />
          <div>
            <span className="label">{t('network.ispr.fileType')}</span>
            <Segmented<IspReportFormat>
              label={t('network.ispr.fileTypeAria')}
              value={format}
              options={FORMATS.map((f) => ({ value: f, label: t(FORMAT_KEY[f]) }))}
              onChange={setFormat}
            />
          </div>
          <div className="btn-row">
            <AsyncButton variant="primary" icon={FileText} onRun={makeReport}>
              {t('network.ispr.reportTitle')}
            </AsyncButton>
            <span className="faint small">{t('network.ispr.firstCheck')}</span>
          </div>
          {saved && (
            <Notice tone="ok" title={t('network.ispr.saved')}>
              <span className="mono small" style={{ wordBreak: 'break-all' }}>
                {saved.path}
              </span>
              <span style={{ display: 'block' }}>
                {t('network.ispr.lines', { count: saved.lines })}
                {saved.masked.length > 0 ? ` ${t('network.ispr.hidden', { items: saved.masked.join(', ') })}` : ''} {t('network.ispr.readFirst')}
              </span>
            </Notice>
          )}
        </div>
      </Card>

      {confirmClear && (
        <Modal
          title={t('network.ispr.clearTitle')}
          onClose={() => setConfirmClear(false)}
          footer={
            <>
              <Button onClick={() => setConfirmClear(false)}>{t('network.ispr.keep')}</Button>
              <AsyncButton
                variant="danger"
                onRun={() =>
                  run(t('network.ispr.clearRun'), async () => {
                    setSnap(await invoke('isp:clear'))
                    setConfirmClear(false)
                  })
                }
              >
                {t('network.ispr.deleteMinutes', { count: snap.problemWindows })}
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>{t('network.ispr.clearBody')}</p>
        </Modal>
      )}
    </div>
  )
}
// isp: end
