import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { FlaskConical, ShieldAlert, Trash2 } from 'lucide-react'
import { DEFAULT_LIMIT_SEC, LIMIT_CHOICES_SEC, QUIET_NOTE, type PickedFile, type RunRecord, type SafeRunSnapshot, type StartOptions } from '../../../shared/saferun'
import type { RunReportView, Verdict, VerdictLevel } from '../../../shared/saferun-report'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, CheckRow, Modal, Notice, Segmented, Spinner } from '../components/ui'
import './saferun.css'

// saferun: begin

const STATE_LABEL: Record<RunRecord['state'], string> = {
  running: 'Running',
  finished: 'Finished',
  'time-limit-closed': 'Closed at the time limit',
  'closed-early': 'Closed early',
  cancelled: 'Stopped by you',
  failed: 'Did not start',
  interrupted: 'Interrupted'
}

const LEVEL_TONE: Record<VerdictLevel, 'default' | 'warn' | 'accent'> = { none: 'default', seen: 'accent', notable: 'warn' }
const LEVEL_LABEL: Record<VerdictLevel, string> = { none: 'Nothing seen', seen: 'Seen', notable: 'Worth a closer look' }

function when(iso: string): string {
  return new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

function sizeText(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function signatureText(sig: PickedFile['signature']): string {
  if (sig === null) return 'not checked'
  if ('error' in sig) return `could not be checked (${sig.error})`
  if (sig.status === 'Valid') return `signed${sig.subject ? ` by ${sig.subject}` : ''}`
  if (sig.status === 'NotSigned') return 'not signed'
  return `Windows says "${sig.status}"`
}

export function SafeRunTool({ active }: { active: boolean }): ReactNode {
  const { run } = useApp()
  const [snap, setSnap] = useState<SafeRunSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<PickedFile | null>(null)
  const [allowInternet, setAllowInternet] = useState(false)
  const [limitSec, setLimitSec] = useState<StartOptions['limitSec']>(DEFAULT_LIMIT_SEC as StartOptions['limitSec'])
  const [view, setView] = useState<RunReportView | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<RunRecord | null>(null)

  const load = useCallback(async () => {
    try {
      setSnap(await invoke('saferun:get'))
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [])

  useEffect(() => {
    if (active && snap === null && error === null) void load()
  }, [active, snap, error, load])

  // While a run is going, ask again every two seconds.
  const going = snap?.active != null
  useEffect(() => {
    if (!active || !going) return
    const timer = window.setInterval(() => void load(), 2000)
    return () => window.clearInterval(timer)
  }, [active, going, load])

  if (error) {
    return (
      <Notice tone="danger" title="Safe Run could not be read">
        {error}
        <div className="btn-row" style={{ marginTop: 10 }}>
          <Button onClick={() => void load()}>Try again</Button>
        </div>
      </Notice>
    )
  }
  if (!snap) return <Spinner label="Looking for Windows Sandbox" />

  const ready = snap.feature.state === 'ready'

  const pick = async (): Promise<void> => {
    const p = await run('Choose a file', () => invoke('saferun:pick'))
    if (p) setPicked(p)
  }
  const start = async (): Promise<void> => {
    const next = await run('Start Windows Sandbox', () => invoke('saferun:start', { allowInternet, limitSec }), 'Started: the sandbox takes about half a minute to open.')
    if (next) setSnap(next)
  }
  const open = async (r: RunRecord): Promise<void> => {
    const v = await run('Read the report', () => invoke('saferun:report', r.id))
    if (v) setView(v)
  }

  return (
    <div className="stack">
      <Notice tone="info" title="What this does">
        Windows Sandbox is a throwaway copy of Windows that Microsoft builds in. Safe Run copies the file you choose into a folder that the sandbox can only read, starts it there, and writes down what it does: the programs it starts, the files it writes, what it adds to start with Windows, and who it tries to contact. Then the sandbox is thrown away. The file is never started on this PC.
      </Notice>
      <Notice tone="warn" title="Read this first">
        {QUIET_NOTE} It is also not for games: {`Windows Sandbox cannot run real games or anti-cheat (they need the graphics card and refuse to start in a virtual machine). Use Safe Run for the add-on, mod loader or tool, not for the game.`}
      </Notice>
      {snap.safeMode && <Notice tone="warn">Safe mode: the sandbox is not started for real here; a stand-in may supply made-up results.</Notice>}
      {snap.loadError && (
        <Notice tone="danger" title="saferun.json could not be used">
          {snap.loadError}
          <div className="btn-row" style={{ marginTop: 10 }}>
            <AsyncButton onRun={async () => setSnap(await invoke('saferun:resetBroken'))}>Keep a copy and start fresh</AsyncButton>
          </div>
        </Notice>
      )}

      <Card
        title="Windows Sandbox on this PC"
        icon={ShieldAlert}
        actions={
          <AsyncButton size="small" onRun={async () => setSnap(await invoke('saferun:recheck'))}>
            Check again
          </AsyncButton>
        }
      >
        <p style={{ margin: 0 }}>
          <Badge tone={ready ? 'ok' : 'warn'}>{ready ? 'Ready' : 'Not available'}</Badge> {snap.feature.message}
        </p>
        {snap.feature.steps.length > 0 && (
          <ol className="saferun-steps">
            {snap.feature.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        )}
        {snap.feature.problems.map((p) => (
          <p key={p} className="small faint" style={{ margin: '6px 0 0' }}>
            {p}
          </p>
        ))}
      </Card>

      {snap.active ? (
        <Card title={`Running: ${snap.active.fileName}`} icon={FlaskConical}>
          <p style={{ margin: 0 }}>{snap.active.note}</p>
          <p className="muted small" style={{ margin: '6px 0 0' }}>
            Started {when(snap.active.startedAt)}. Time limit {snap.active.limitSec} seconds. Internet {snap.active.allowInternet ? 'allowed' : 'off'}. Closing the sandbox window yourself also ends the run.
          </p>
          <div className="btn-row" style={{ marginTop: 10 }}>
            <AsyncButton onRun={async () => setSnap(await invoke('saferun:cancel'))}>Stop and keep what was recorded</AsyncButton>
          </div>
        </Card>
      ) : (
        <Card title="Try a file" icon={FlaskConical}>
          <div className="btn-row">
            <Button onClick={() => void pick()}>{picked ? 'Choose another file' : 'Choose a file'}</Button>
            <span className="muted small">Programs and scripts: exe, msi, bat, cmd, ps1, vbs, js, jar, scr.</span>
          </div>
          {picked && (
            <div className="saferun-picked">
              <div className="mono">{picked.name}</div>
              <div className="small muted">
                {sizeText(picked.sizeBytes)} · Windows says it is {signatureText(picked.signature)}
              </div>
              <div className="small faint mono" title="SHA-256: look this up on a malware-scanning site yourself if you want a second opinion">
                SHA-256 {picked.sha256}
              </div>
              {picked.warnings.map((w) => (
                <Notice key={w} tone="warn">
                  {w}
                </Notice>
              ))}
              <CheckRow
                label="Allow internet inside the sandbox"
                desc="Off is safer. When on, the file can download things and reach other devices on your home network. Leave it off unless the file cannot show anything useful without it."
                checked={allowInternet}
                onChange={setAllowInternet}
              />
              <div className="saferun-limit">
                <Segmented
                  label="Time limit"
                  value={String(limitSec)}
                  options={LIMIT_CHOICES_SEC.map((s) => ({ value: String(s), label: s < 120 ? `${s} seconds` : `${s / 60} minutes` }))}
                  onChange={(v) => setLimitSec(Number(v) as StartOptions['limitSec'])}
                />
                <span className="small muted">It stops earlier when the file has finished and gone quiet.</span>
              </div>
              <div className="btn-row">
                <AsyncButton variant="primary" disabled={!ready || snap.loadError !== null} onRun={start}>
                  Run it in Windows Sandbox
                </AsyncButton>
                {!ready && <span className="small muted">Turn Windows Sandbox on first (see above).</span>}
              </div>
            </div>
          )}
        </Card>
      )}

      <Card title={`Kept runs (${snap.runs.length} of 20)`} icon={FlaskConical}>
        {snap.runs.length === 0 ? (
          <p className="muted small" style={{ margin: 0 }}>
            No run yet. The newest 20 are kept; each has a Delete button.
          </p>
        ) : (
          <ul className="saferun-runs">
            {snap.runs.map((r) => (
              <li key={r.id}>
                <div className="saferun-run-main">
                  <div>
                    <span className="mono">{r.fileName}</span> <Badge tone={r.notableCount ? 'warn' : 'default'}>{STATE_LABEL[r.state]}</Badge>
                  </div>
                  <div className="small muted">
                    {when(r.startedAt)} · internet {r.allowInternet ? 'allowed' : 'off'}
                  </div>
                  <div className="small">{r.error ?? r.headline ?? (r.state === 'running' ? 'Running now.' : '')}</div>
                </div>
                <div className="btn-row">
                  <Button size="small" disabled={r.state === 'running' || r.state === 'failed'} onClick={() => void open(r)}>
                    View report
                  </Button>
                  <Button size="small" icon={Trash2} disabled={r.state === 'running'} onClick={() => setConfirmDelete(r)}>
                    Delete
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {view && <ReportModal view={view} onClose={() => setView(null)} />}
      {confirmDelete && (
        <Modal
          title="Delete this run?"
          onClose={() => setConfirmDelete(null)}
          footer={
            <>
              <Button onClick={() => setConfirmDelete(null)}>Keep it</Button>
              <AsyncButton
                variant="danger"
                onRun={async () => {
                  const r = confirmDelete
                  setConfirmDelete(null)
                  const next = await run('Delete the run', () => invoke('saferun:remove', r.id))
                  if (next) setSnap(next)
                }}
              >
                Delete
              </AsyncButton>
            </>
          }
        >
          The report and the recorded results of {confirmDelete.fileName} are deleted from this PC. The file you chose is not touched.
        </Modal>
      )}
    </div>
  )
}

function VerdictRow({ v }: { v: Verdict }): ReactNode {
  return (
    <li className="saferun-verdict">
      <div>
        <strong>{v.title}</strong> <Badge tone={LEVEL_TONE[v.level]}>{LEVEL_LABEL[v.level]}</Badge>
      </div>
      <div>{v.summary}</div>
      {v.items.length > 0 && (
        <ul className="saferun-items small mono">
          {v.items.map((i) => (
            <li key={i}>{i}</li>
          ))}
          {v.more > 0 && <li>... and {v.more} more</li>}
        </ul>
      )}
    </li>
  )
}

function ReportModal({ view, onClose }: { view: RunReportView; onClose: () => void }): ReactNode {
  const { run } = useApp()
  const r = view.report
  return (
    <Modal
      title={`Report: ${view.run.fileName}`}
      onClose={onClose}
      footer={
        <>
          <AsyncButton
            onRun={async () => {
              await run('Save the report', () => invoke('saferun:export', view.run.id), 'Report saved (names and paths from this PC are masked).')
            }}
          >
            Save masked report
          </AsyncButton>
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      <div className="saferun-report">
        <p style={{ margin: 0 }}>
          <strong>{r.headline}</strong>
        </p>
        <Notice tone="warn">{r.disclaimer}</Notice>
        <ul className="saferun-verdicts">
          {r.verdicts.map((v) => (
            <VerdictRow key={v.id} v={v} />
          ))}
        </ul>
        {view.screenshots.length > 0 && (
          <div className="saferun-shots">
            {view.screenshots.map((s) => (
              <figure key={s.name}>
                <img src={s.dataUrl} alt={`What the sandbox screen showed (${s.name})`} />
                <figcaption className="small muted">{s.name.replace(/^shot-/, 'After ').replace(/s\.png$/, ' seconds')}</figcaption>
              </figure>
            ))}
          </div>
        )}
        {r.notes.length > 0 && (
          <details>
            <summary className="small">About this recording ({r.notes.length})</summary>
            <ul className="small muted">
              {r.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          </details>
        )}
        <p className="small faint mono" style={{ margin: 0 }}>
          SHA-256 {view.run.sha256}
        </p>
      </div>
    </Modal>
  )
}

// saferun: end
