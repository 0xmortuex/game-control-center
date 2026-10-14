// isp: begin
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { FileText, Route, ShieldCheck, Trash } from 'lucide-react'
import type { IspReportFormat, IspReportResult, IspSnapshot, RouteHop, RouteResult } from '../../../../shared/isp'
import { explainRouteFailure, ispSummaryText, routeTone, routeZoneText } from '../../../../shared/friendly'
import { errorMessage, invoke } from '../../api'
import { AsyncButton, Button, Card, CheckRow, Field, Modal, Notice, Segmented } from '../../components/ui'
import { useApp } from '../../state'
import './netq.css'

const POLL_MS = 15_000

function hopLoss(h: RouteHop): string {
  return h.lossPercent === null ? 'n/a' : `${h.lossPercent.toFixed(0)}% of ${h.probes ?? '?'}`
}

/** One bar per UTC day: how many measured minutes showed a problem. */
function EvidenceChart({ snap }: { snap: IspSnapshot }): ReactNode {
  if (snap.days.length === 0) return null
  const worst = Math.max(...snap.days.map((d) => (d.windows === 0 ? 0 : d.problems / d.windows)), 0.01)
  return (
    <div className="isp-chart" role="img" aria-label={`Problem minutes per day: ${snap.days.map((d) => `${d.day} ${d.problems} of ${d.windows}`).join('; ')}`}>
      {snap.days.map((d) => {
        const share = d.windows === 0 ? 0 : d.problems / d.windows
        return (
          <div key={d.day} className="isp-bar-col" title={`${d.day}: ${d.problems} of ${d.windows} measured minutes had a problem`}>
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
  return (
    <Card title={r.tool === 'tracert' ? 'Quick route check' : 'Long route test'} icon={Route} actions={<span className="faint small">{new Date(r.at).toLocaleTimeString()} · {r.seconds} s</span>}>
      <div className="stack">
        <Notice tone={routeTone(r.verdict.kind)} title={r.verdict.headline}>
          {r.verdict.detail.map((d) => (
            <span key={d} style={{ display: 'block' }}>
              {d}
            </span>
          ))}
        </Notice>
        <table className="table" aria-label={`${r.tool} hops`}>
          <thead>
            <tr>
              <th>Hop</th>
              <th>Address</th>
              <th>Where (a guess)</th>
              <th>Typical delay</th>
              <th>Probes lost</th>
            </tr>
          </thead>
          <tbody>
            {r.hops.map((h) => (
              <tr key={h.hop} className={h.hop === r.verdict.startHop ? 'isp-start-hop' : undefined}>
                <td>{h.hop}</td>
                <td className="mono">{h.address ?? 'no answer'}</td>
                <td className="small">{routeZoneText(h.zone)}</td>
                <td>{h.medianMs === null ? 'n/a' : `${Math.round(h.medianMs)} ms`}</td>
                <td>{hopLoss(h)}</td>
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

const FORMAT_LABEL: Record<IspReportFormat, string> = { markdown: 'Markdown (.md)', text: 'Plain text (.txt)', html: 'Web page (.html)' }

export function IspReportTab({ onOpenQuality }: { onOpenQuality: () => void }): ReactNode {
  const { run } = useApp()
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
    const t = setInterval(() => void refresh(), POLL_MS)
    return () => {
      alive.current = false
      clearInterval(t)
    }
  }, [refresh])

  if (loadError) return <Notice tone="danger" title="The evidence log could not be read">{loadError}</Notice>
  if (!snap) return <div className="empty">Reading the evidence log</div>

  const summary = ispSummaryText({ measuredWindows: snap.measuredWindows, problemWindows: snap.problemWindows, days: snap.days.length })
  const chosen = snap.targets.find((t) => t.id === targetId) ?? snap.targets[0] ?? null

  const route = async (mode: 'quick' | 'long'): Promise<void> => {
    if (!chosen) return
    setRouteError(null)
    setRouteBusy(mode)
    try {
      await invoke('isp:route', { targetId: chosen.id, mode })
    } catch (err) {
      if (alive.current) setRouteError(explainRouteFailure(errorMessage(err)))
    } finally {
      if (alive.current) setRouteBusy(null)
      await refresh()
    }
  }

  const makeReport = async (): Promise<void> => {
    const r = await run('Make a report', () => invoke('isp:report', { format, name, accountNumber: account, notes, includeGames }))
    if (r) setSaved(r)
  }

  return (
    <div className="stack">
      <Notice tone={summary.tone} title={summary.title}>
        {summary.text}
      </Notice>

      <div className="grid cols-2">
        <Card title="Evidence so far" icon={ShieldCheck} actions={<span className="faint small">kept for {snap.retentionDays} days</span>}>
          <div className="stack">
            <EvidenceChart snap={snap} />
            {snap.days.length === 0 && (
              <div className="btn-row">
                <Button size="small" onClick={onOpenQuality}>
                  Open the Quality monitor
                </Button>
              </div>
            )}
            {snap.recent.length > 0 && (
              <table className="table" aria-label="Latest problem minutes">
                <thead>
                  <tr>
                    <th>When (UTC)</th>
                    <th>Target</th>
                    <th>Lost</th>
                    <th>95th pct</th>
                    <th>Jitter</th>
                  </tr>
                </thead>
                <tbody>
                  {snap.recent.slice(0, 8).map((w) => (
                    <tr key={`${w.at}-${w.host}-${w.port ?? 'p'}`}>
                      <td>{new Date(w.at).toISOString().slice(5, 16).replace('T', ' ')}</td>
                      <td>{w.target}</td>
                      <td>{w.lossPercent.toFixed(1)}%</td>
                      <td>{w.p95 === null ? 'n/a' : `${Math.round(w.p95)} ms`}</td>
                      <td>{w.jitter === null ? 'n/a' : `${w.jitter.toFixed(1)} ms`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="isp-retention">
              <span className="label" id="isp-keep-label">
                Keep the evidence for
              </span>
              <Segmented
                label="Keep the evidence for"
                value={String(snap.retentionDays)}
                options={snap.retentionOptions.map((d) => ({ value: String(d), label: `${d} days` }))}
                onChange={(v) => void run('Retention', () => invoke('isp:setRetention', Number(v))).then((s) => s && setSnap(s))}
              />
              <Button variant="danger" size="small" icon={Trash} disabled={snap.problemWindows === 0 && snap.days.length === 0} onClick={() => setConfirmClear(true)}>
                Clear
              </Button>
            </div>
          </div>
        </Card>

        <Card title="Route check" icon={Route}>
          <div className="stack">
            <p className="muted small" style={{ margin: 0 }}>
              Shows the devices between this PC and a target and where delay or loss starts. It only reads; it sends a few test probes along the route. Loss or delay on a middle device is often just that router limiting these probes, so only what continues to the destination counts.
            </p>
            {snap.targets.length === 0 ? (
              <Notice>Open the Quality monitor once so the list of targets is loaded.</Notice>
            ) : (
              <Field label="Trace the route to" htmlFor="isp-target">
                <select id="isp-target" className="input" value={chosen?.id ?? ''} onChange={(e) => setTargetId(e.target.value)} disabled={routeBusy !== null}>
                  {snap.targets.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label} ({t.host})
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <div className="btn-row">
              <Button variant="primary" icon={Route} disabled={chosen === null || routeBusy !== null} busy={routeBusy === 'quick'} onClick={() => void route('quick')}>
                Run a quick route check
              </Button>
              <Button disabled={chosen === null || routeBusy !== null} busy={routeBusy === 'long'} onClick={() => void route('long')}>
                Run the longer test
              </Button>
              {routeBusy !== null && (
                <Button variant="danger" onClick={() => void invoke('isp:routeCancel')}>
                  Cancel
                </Button>
              )}
            </div>
            <span className="faint small">The quick check takes under a minute. The longer test sends 25 probes to every hop and takes about 5 to 6 minutes; you can cancel it.</span>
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

      <Card title="Make a report for my ISP" icon={FileText}>
        <div className="stack">
          <p className="muted small" style={{ margin: 0 }}>
            Writes one document with when the problems were seen, the numbers per target, the route checks above and a check of your own network, plus a plain explanation of how it was measured. It lists no programs, file paths or computer name, and it is saved only where you choose. Nothing is sent anywhere.
          </p>
          <div className="row">
            <Field label="Your name (optional)" htmlFor="isp-name">
              <input id="isp-name" className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Account or customer number (optional)" htmlFor="isp-account">
              <input id="isp-account" className="input" value={account} maxLength={40} onChange={(e) => setAccount(e.target.value)} />
            </Field>
          </div>
          <Field label="Notes for the provider (optional)" htmlFor="isp-notes" hint="For example: when you notice it, and what you already tried.">
            <textarea id="isp-notes" className="input" rows={3} maxLength={600} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
          <CheckRow label="Include which games were running" desc="Off by default: the report then shows game servers by address only." checked={includeGames} onChange={setIncludeGames} />
          <div>
            <span className="label">File type</span>
            <Segmented<IspReportFormat>
              label="Report file type"
              value={format}
              options={(Object.keys(FORMAT_LABEL) as IspReportFormat[]).map((f) => ({ value: f, label: FORMAT_LABEL[f] }))}
              onChange={setFormat}
            />
          </div>
          <div className="btn-row">
            <AsyncButton variant="primary" icon={FileText} onRun={makeReport}>
              Make a report for my ISP
            </AsyncButton>
            <span className="faint small">It runs a quick check of your router, DNS and connection first (about 10 seconds).</span>
          </div>
          {saved && (
            <Notice tone="ok" title="Report saved">
              <span className="mono small" style={{ wordBreak: 'break-all' }}>
                {saved.path}
              </span>
              <span style={{ display: 'block' }}>
                {saved.lines} lines.{saved.masked.length > 0 ? ` Hidden before saving: ${saved.masked.join(', ')}.` : ''} Read it before you send it.
              </span>
            </Notice>
          )}
        </div>
      </Card>

      {confirmClear && (
        <Modal
          title="Clear the evidence?"
          onClose={() => setConfirmClear(false)}
          footer={
            <>
              <Button onClick={() => setConfirmClear(false)}>Keep it</Button>
              <AsyncButton
                variant="danger"
                onRun={() =>
                  run('Clear evidence', async () => {
                    setSnap(await invoke('isp:clear'))
                    setConfirmClear(false)
                  })
                }
              >
                Delete {snap.problemWindows} problem {snap.problemWindows === 1 ? 'minute' : 'minutes'}
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>This removes the stored problem minutes and the per-day counts. The Quality monitor and your targets are not touched.</p>
        </Modal>
      )}
    </div>
  )
}
// isp: end
