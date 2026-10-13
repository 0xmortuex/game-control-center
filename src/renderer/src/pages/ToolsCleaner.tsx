import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, RefreshCw, Trash2 } from 'lucide-react'
import {
  CLEAN_ALREADY_RUNNING,
  type CleanCategory,
  type CleanCategoryId,
  type CleanFileRow,
  type CleanLogEntry,
  type CleanMode,
  type CleanResult,
  type CleanScanResult,
  type CleanState,
  type ToolsProgress
} from '../../../shared/tools'
import { errorMessage, invoke, on } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, Modal, Notice, Spinner } from '../components/ui'
import { bytes, count, duration, estimateRemaining, plural } from './tools-format'

/** What the progress card shows; built from the clean-run events and from the service's own state. */
interface LiveRun {
  startedAt: number
  done: number
  bytes: number
  total: number
  totalBytes: number
  label: string
  mode: CleanMode
  cancelling: boolean
}

const isAlreadyRunning = (e: unknown): boolean => errorMessage(e).includes(CLEAN_ALREADY_RUNNING)

function liveFromState(st: CleanState): LiveRun {
  return { startedAt: st.startedAt, done: st.done, bytes: st.bytes, total: st.total, totalBytes: st.totalBytes, label: st.label, mode: st.mode ?? 'delete', cancelling: st.cancelling }
}

function RunProgress({ live, now, onCancel }: { live: LiveRun; now: number; onCancel: () => void }): ReactNode {
  const pct = live.total > 0 ? Math.min(100, Math.floor((live.done / live.total) * 100)) : 0
  const elapsed = Math.max(0, now - live.startedAt)
  const left = estimateRemaining(live.done, live.total, elapsed)
  return (
    <Card
      title={live.cancelling ? 'Stopping the clean-up' : 'Cleaning up'}
      actions={
        <Button size="small" disabled={live.cancelling} onClick={onCancel}>
          {live.cancelling ? 'Stopping...' : 'Cancel'}
        </Button>
      }
    >
      <div className="stack tight" data-testid="clean-progress">
        <div className="row between">
          <strong>
            {count(live.done)} of {plural(live.total, 'file')}
          </strong>
          <span>
            {bytes(live.bytes)} freed of {bytes(live.totalBytes)} · {pct}%
          </span>
        </div>
        <div className="tools-meter-bar tools-run-bar" role="progressbar" aria-label="Clean-up progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <span style={{ width: `${pct}%` }} />
        </div>
        <div className="small muted tools-path mono" title={live.label}>
          {live.label === '' ? 'Starting...' : `Working in ${live.label}`}
        </div>
        <div className="small muted">
          {live.mode === 'delete' ? 'Deleting for good.' : 'Moving to the Recycle Bin.'} Elapsed {duration(elapsed)}
          {left !== null ? `, about ${duration(left)} left` : ''}.
          {live.cancelling ? ' Finishing the files already started, then stopping.' : ' Cancel stops between files; nothing is left half-deleted.'}
        </div>
      </div>
    </Card>
  )
}

function CategoryRow({
  cat,
  checked,
  onToggle,
  scanId
}: {
  cat: CleanCategory
  checked: boolean
  onToggle: (v: boolean) => void
  scanId: string
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [files, setFiles] = useState<{ total: number; rows: CleanFileRow[] } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const disabled = cat.access !== 'user' || cat.fileCount === 0
  useEffect(() => {
    if (!open) return
    let live = true
    setFiles(null)
    setErr(null)
    invoke('tools:cleanFiles', scanId, cat.id).then(
      (r) => live && setFiles({ total: r.total, rows: r.files }),
      (e: unknown) => live && setErr(errorMessage(e))
    )
    return () => {
      live = false
    }
  }, [open, scanId, cat.id])
  const inputId = `clean-${cat.id}`
  return (
    <li className="tools-cat">
      <div className="tools-cat-head">
        <input id={inputId} type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onToggle(e.target.checked)} />
        <label htmlFor={inputId} className="tools-cat-label">
          <span className="tools-cat-title">{cat.label}</span>
          <span className="small muted">{cat.description}</span>
          {cat.note && <span className="small tools-note">{cat.note}</span>}
          {cat.problem && <span className="small tools-problem">{cat.problem}</span>}
          {cat.notListed > 0 && <span className="small tools-problem">{count(cat.notListed)} more files are not listed and will not be touched; clean this and scan again.</span>}
        </label>
        <div className="tools-cat-size">
          <strong>{bytes(cat.bytes)}</strong>
          <span className="small muted">{plural(cat.fileCount, 'file')}</span>
          {cat.access === 'needs-admin' && <Badge tone="warn">Needs admin</Badge>}
          {cat.unreadable > 0 && <span className="small muted">{plural(cat.unreadable, 'folder')} not readable</span>}
        </div>
        <Button size="small" variant="ghost" iconOnly aria-label={`${open ? 'Hide' : 'Show'} the files in ${cat.label}`} aria-expanded={open} disabled={cat.fileCount === 0} onClick={() => setOpen(!open)}>
          {open ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
        </Button>
      </div>
      {open && (
        <div className="tools-files">
          {err && <Notice tone="danger">{err}</Notice>}
          {!err && files === null && (
            <div className="row">
              <Spinner /> <span className="muted">Reading the list</span>
            </div>
          )}
          {files && (
            <>
              <div className="small muted">
                {files.rows.length < files.total ? `The ${count(files.rows.length)} largest of ${count(files.total)} files, biggest first.` : `${plural(files.total, 'file')}, biggest first.`}
              </div>
              <table className="table tools-table">
                <thead>
                  <tr>
                    <th>File</th>
                    <th className="num">Size</th>
                    <th>Changed</th>
                  </tr>
                </thead>
                <tbody>
                  {files.rows.map((f) => (
                    <tr key={f.path}>
                      <td className="mono tools-path" title={f.path}>
                        {f.path}
                      </td>
                      <td className="num">{bytes(f.size)}</td>
                      <td>{new Date(f.mtimeMs).toLocaleDateString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      )}
    </li>
  )
}

function ResultDialog({ result, onClose }: { result: CleanResult; onClose: () => void }): ReactNode {
  return (
    <Modal title={result.cancelled ? 'Clean-up stopped' : 'Clean-up finished'} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Close</Button>}>
      <div className="stack">
        <p>
          Removed <strong>{plural(result.removedCount, 'file')}</strong> ({bytes(result.removedBytes)}).
          {result.cancelled ? ` Stopped early; ${plural(result.leftCount, 'file')} left.` : ''}
        </p>
        {result.directInSafeMode ? (
          <Notice tone="info">Safe mode test folder: files were deleted directly; nothing went to the Recycle Bin.</Notice>
        ) : result.mode === 'delete' ? (
          <p className="small muted">Deleted for good: nothing went to the Recycle Bin, so the space is free now.</p>
        ) : (
          <p className="small muted">
            {plural(result.trashedCount, 'file')} moved to the Recycle Bin
            {result.permanentCount - result.fallbackCount > 0 ? `, ${plural(result.permanentCount - result.fallbackCount, 'file')} of 2 GB or more deleted for good` : ''}
            {result.fallbackCount > 0 ? `, ${plural(result.fallbackCount, 'file')} that Windows would not move to the Recycle Bin deleted for good instead` : ''}. Space is freed in the drive only after the Recycle Bin is emptied.
          </p>
        )}
        {result.skippedCount > 0 && (
          <div className="stack tight">
            <Notice tone="warn" title={`${plural(result.skippedCount, 'file')} skipped`}>
              Files that are in use, or that Windows would not let us remove, were left alone.
            </Notice>
            <ul className="tools-skipped">
              {result.skipped.map((s) => (
                <li key={s.path}>
                  <span className="mono">{s.path}</span>
                  <span className="small muted">{s.reason}</span>
                </li>
              ))}
            </ul>
            {result.skipped.length < result.skippedCount && <div className="small muted">Showing the first {count(result.skipped.length)}.</div>}
          </div>
        )}
      </div>
    </Modal>
  )
}

export function CleanerTool(): ReactNode {
  const { run, info } = useApp()
  const [scan, setScan] = useState<CleanScanResult | null>(null)
  const [scanning, setScanning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<CleanCategoryId>>(new Set())
  const [confirm, setConfirm] = useState(false)
  const [result, setResult] = useState<CleanResult | null>(null)
  const [binConfirm, setBinConfirm] = useState(false)
  const [log, setLog] = useState<CleanLogEntry[]>([])
  const [progress, setProgress] = useState<ToolsProgress | null>(null)
  const [mode, setMode] = useState<CleanMode>('delete')
  const [live, setLive] = useState<LiveRun | null>(null)
  const [now, setNow] = useState(() => Date.now())
  // 'me': this page started the run and its own call reports the end. 'attached': a run that was already
  // going when the page opened (or that a second click ran into); the finish event reports its end.
  const owner = useRef<'me' | 'attached' | null>(null)
  // Events of a run that started before this are stale (see the progress listener).
  const minStart = useRef(0)

  const attach = useCallback(async (): Promise<boolean> => {
    const st = await invoke('tools:cleanState')
    if (!st.running) return false
    owner.current = 'attached'
    minStart.current = st.startedAt
    setLive(liveFromState(st))
    return true
  }, [])

  // A newer scan replaces an older one (the main process cancels the older); only the newest may report.
  const seq = useRef(0)
  const load = useCallback(async () => {
    const mine = ++seq.current
    setScanning(true)
    setError(null)
    try {
      const r = await invoke('tools:cleanScan')
      if (mine !== seq.current) return
      setScan(r)
      setSelected(new Set(r.categories.filter((c) => c.selectedByDefault && c.fileCount > 0).map((c) => c.id)))
    } catch (e) {
      if (mine !== seq.current) return
      // A run is going (this page was reopened, or a second click got here): show it, never an error.
      if (isAlreadyRunning(e)) await attach()
      else setError(errorMessage(e))
    } finally {
      if (mine === seq.current) setScanning(false)
    }
  }, [attach])

  const finishAttached = useCallback(async (): Promise<void> => {
    const st = await invoke('tools:cleanState')
    if (st.running) return
    owner.current = null
    setLive(null)
    if (st.result) setResult(st.result)
    setLog(await invoke('tools:cleanLog'))
    await load()
  }, [load])

  useEffect(() => {
    let alive = true
    const off = on('tools:progress', (p) => {
      if (p.job === 'clean-scan') setProgress(p.label === '' ? null : p)
      if (p.job !== 'clean-run') return
      // Events can arrive after the call that ended the run has answered: with nobody owning a run, or
      // from a run older than the one this page is showing, they are stale and must not bring the card back.
      if (owner.current === null) return
      if (p.startedAt !== undefined && p.startedAt < minStart.current) return
      if (p.total !== undefined) {
        // a run is going: keep the card current (the service puts the total on every event of a run)
        setLive((l) => ({
          startedAt: p.startedAt ?? l?.startedAt ?? Date.now(),
          done: p.done,
          bytes: p.bytes,
          total: p.total ?? 0,
          totalBytes: p.totalBytes ?? 0,
          label: p.label,
          mode: l?.mode ?? 'delete',
          cancelling: l?.cancelling ?? false
        }))
      } else if (owner.current === 'attached') {
        // the end of a run this page did not start: read how it ended
        void finishAttached().catch((e: unknown) => alive && setError(errorMessage(e)))
      }
    })
    invoke('tools:cleanLog').then(setLog, (e: unknown) => setError(errorMessage(e)))
    // Re-opening the page mid-run must show the running state, not "ready": ask before scanning.
    invoke('tools:cleanState').then(
      (st) => {
        if (!alive) return
        if (st.running) {
          owner.current = 'attached'
          minStart.current = st.startedAt
          setLive(liveFromState(st))
        } else void load()
      },
      (e: unknown) => alive && setError(errorMessage(e))
    )
    return () => {
      alive = false
      off()
    }
  }, [load, finishAttached])

  const running = live !== null
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [running])

  const chosen = useMemo(() => (scan ? scan.categories.filter((c) => selected.has(c.id)) : []), [scan, selected])
  const totals = useMemo(
    () => ({
      count: chosen.reduce((s, c) => s + c.fileCount, 0),
      bytes: chosen.reduce((s, c) => s + c.bytes, 0),
      permCount: chosen.reduce((s, c) => s + c.permanentCount, 0),
      permBytes: chosen.reduce((s, c) => s + c.permanentBytes, 0)
    }),
    [chosen]
  )

  const openConfirm = (): void => {
    // Regenerable junk (temp, caches, dumps, shaders) is deleted for good by default; anything else keeps the Recycle Bin.
    setMode(chosen.every((c) => c.recommendedMode === 'delete') ? 'delete' : 'recycle')
    setConfirm(true)
  }

  const doClean = async (): Promise<void> => {
    if (!scan || live) return
    setConfirm(false)
    owner.current = 'me'
    minStart.current = Date.now()
    setNow(Date.now())
    setLive({ startedAt: Date.now(), done: 0, bytes: 0, total: totals.count, totalBytes: totals.bytes, label: '', mode, cancelling: false })
    let attached = false
    const r = await run('Clean up', async () => {
      try {
        return await invoke('tools:cleanRun', scan.scanId, chosen.map((c) => c.id), totals.count, totals.bytes, mode)
      } catch (e) {
        // A run is already going: that is not a failure of this click; show it running instead.
        if (!isAlreadyRunning(e)) throw e
        attached = await attach()
        return undefined
      }
    })
    if (attached) return // the finish event ends it
    owner.current = null
    setLive(null)
    if (r) {
      setResult(r)
      setLog(await invoke('tools:cleanLog'))
    }
    await load()
  }

  const cancelRun = async (): Promise<void> => {
    setLive((l) => (l ? { ...l, cancelling: true } : l))
    await run('Cancel', () => invoke('tools:cleanCancel'))
  }
  const busyReason = live ? 'A clean-up is running. Cancel it or wait for it to finish.' : null
  const needsBin = chosen.filter((c) => c.recommendedMode === 'recycle')

  const adminTotal = scan ? scan.categories.filter((c) => c.access === 'needs-admin').reduce((s, c) => s + c.bytes, 0) : 0

  return (
    <div className="stack">
      <Notice tone="info">
        Only a fixed list of junk folders is looked at: your Temp folder, Windows caches, crash dumps, shader caches and the cache folders of Chrome, Edge and Firefox. Nothing in your documents, downloads, desktop or
        browser logins is ever read. Nothing is deleted until you tick it, click Clean and confirm the exact count.
        {info.safeMode && ' Safe mode: cleaning does not run on this PC.'}
      </Notice>
      {error && <Notice tone="danger">{error}</Notice>}
      {live && <RunProgress live={live} now={now} onCancel={() => void cancelRun()} />}
      <Card
        title="Junk locations"
        actions={
          <>
            {scanning && (
              <Button size="small" onClick={() => void invoke('tools:cleanCancel')}>
                Cancel
              </Button>
            )}
            <AsyncButton size="small" variant="ghost" icon={RefreshCw} onRun={load} disabled={scanning || live !== null} title={busyReason ?? undefined}>
              Scan again
            </AsyncButton>
          </>
        }
      >
        {scanning && (
          <div className="row" role="status">
            <Spinner />
            <span className="muted">
              Scanning{progress ? `: ${count(progress.done)} files, ${bytes(progress.bytes)}` : ''}
            </span>
          </div>
        )}
        {scan && !scanning && (
          <>
            <ul className="tools-cats">
              {scan.categories.map((c) => (
                <CategoryRow
                  key={c.id}
                  cat={c}
                  scanId={scan.scanId}
                  checked={selected.has(c.id)}
                  onToggle={(v) =>
                    setSelected((s) => {
                      const n = new Set(s)
                      if (v) n.add(c.id)
                      else n.delete(c.id)
                      return n
                    })
                  }
                />
              ))}
            </ul>
            <div className="tools-actionbar">
              <div>
                <strong>
                  {plural(totals.count, 'file')}, {bytes(totals.bytes)}
                </strong>{' '}
                ticked
                {adminTotal > 0 && <span className="small muted"> · {bytes(adminTotal)} more in places that need administrator rights</span>}
              </div>
              <div className="tools-actionbar-buttons">
                {busyReason && (
                  <span className="small muted" id="clean-busy-reason">
                    {busyReason}
                  </span>
                )}
                <Button variant="danger" icon={Trash2} disabled={totals.count === 0 || live !== null} aria-describedby={busyReason ? 'clean-busy-reason' : undefined} onClick={openConfirm}>
                  Clean ticked...
                </Button>
              </div>
            </div>
          </>
        )}
      </Card>

      {scan && (
        <Card title="Recycle Bin">
          {scan.recycleBin.ok ? (
            <div className="row between">
              <div>
                <strong>{bytes(scan.recycleBin.bytes)}</strong> in {plural(scan.recycleBin.items, 'item')}.
                <div className="small muted">Emptying it deletes everything in it for good, including files other apps put there.</div>
              </div>
              <Button icon={Trash2} disabled={scan.recycleBin.items === 0} onClick={() => setBinConfirm(true)}>
                Empty Recycle Bin...
              </Button>
            </div>
          ) : (
            <div className="small muted">The Recycle Bin size is not available: {scan.recycleBin.error}</div>
          )}
        </Card>
      )}

      <Card title="What was removed">
        {log.length === 0 ? (
          <div className="small muted">Nothing has been cleaned from here yet.</div>
        ) : (
          <table className="table tools-table">
            <thead>
              <tr>
                <th>When</th>
                <th>Removed</th>
                <th className="num">Size</th>
                <th>Places</th>
                <th className="num">Skipped</th>
              </tr>
            </thead>
            <tbody>
              {[...log].reverse().slice(0, 15).map((l) => (
                <tr key={l.at}>
                  <td>{new Date(l.at).toLocaleString()}</td>
                  <td>
                    {plural(l.removedCount, 'file')}
                    {l.permanentCount > 0 ? ` (${count(l.permanentCount)} for good)` : ''}
                  </td>
                  <td className="num">{bytes(l.removedBytes)}</td>
                  <td className="small">{l.categories.join(', ')}</td>
                  <td className="num">{count(l.skippedCount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {confirm && scan && (
        <Modal
          title="Clean these files?"
          onClose={() => setConfirm(false)}
          footer={
            <>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button variant="danger" onClick={() => void doClean()}>
                {mode === 'delete' ? `Delete ${plural(totals.count, 'file')} for good` : `Move ${plural(totals.count, 'file')} to the Recycle Bin`}
              </Button>
            </>
          }
        >
          <div className="stack">
            <p>
              <strong>{plural(totals.count, 'file')}</strong> ({bytes(totals.bytes)}) from {chosen.map((c) => c.label).join(', ')}.
            </p>
            <fieldset className="tools-mode">
              <legend className="small muted">How should they be removed?</legend>
              <label className="tools-mode-opt">
                <input type="radio" name="clean-mode" checked={mode === 'delete'} onChange={() => setMode('delete')} />
                <span>
                  <strong>Delete for good</strong> (fast, recommended for temp files and caches)
                  <span className="small muted tools-mode-why">Temp files and caches are rebuilt by the apps that use them, so they are not worth keeping in the Recycle Bin. This cannot be undone.</span>
                </span>
              </label>
              <label className="tools-mode-opt">
                <input type="radio" name="clean-mode" checked={mode === 'recycle'} onChange={() => setMode('recycle')} />
                <span>
                  <strong>Move to the Recycle Bin</strong> (slower, can be undone)
                  <span className="small muted tools-mode-why">Each file is sent to the Recycle Bin one by one, which takes a long time for thousands of files and fills the Recycle Bin.</span>
                </span>
              </label>
            </fieldset>
            {needsBin.length > 0 && <p className="small muted">{needsBin.map((c) => c.label).join(', ')} is not simply rebuilt by an app, so the Recycle Bin is preselected.</p>}
            <p className="small muted" data-testid="clean-mode-effect">
              {mode === 'delete'
                ? `${plural(totals.count, 'file')} (${bytes(totals.bytes)}) will be deleted for good. They will not go to the Recycle Bin and cannot be put back.`
                : totals.permCount === 0
                  ? `${plural(totals.count, 'file')} (${bytes(totals.bytes)}) will be moved to the Recycle Bin, so you can still put them back.`
                  : `${plural(totals.count - totals.permCount, 'file')} will be moved to the Recycle Bin. ${plural(totals.permCount, 'file')} of 2 GB or more (${bytes(totals.permBytes)}) are too big for it and are deleted for good.`}
              {mode === 'recycle' && ' If Windows will not move a smaller file to the Recycle Bin, that file is deleted for good instead.'} Files that are in use are skipped and listed afterwards.
              {' '}You can cancel while it runs; files already removed stay removed.
            </p>
            {chosen.some((c) => c.id.startsWith('shader-')) && <p className="small muted">Shader caches are rebuilt when games start; the first launch of a game can stutter more.</p>}
          </div>
        </Modal>
      )}
      {binConfirm && scan?.recycleBin.ok && (
        <Modal
          title="Empty the Recycle Bin?"
          onClose={() => setBinConfirm(false)}
          footer={
            <>
              <Button onClick={() => setBinConfirm(false)}>Cancel</Button>
              <AsyncButton
                variant="danger"
                onRun={async () => {
                  setBinConfirm(false)
                  const r = await run('Empty Recycle Bin', () => invoke('tools:recycleEmpty'), 'Recycle Bin emptied')
                  if (r) await load()
                }}
              >
                Empty it for good
              </AsyncButton>
            </>
          }
        >
          <p>
            This deletes <strong>{plural(scan.recycleBin.items, 'item')}</strong> ({bytes(scan.recycleBin.bytes)}) for good. It cannot be undone.
          </p>
        </Modal>
      )}
      {result && <ResultDialog result={result} onClose={() => setResult(null)} />}
    </div>
  )
}

