import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, RefreshCw, Trash2 } from 'lucide-react'
import type { CleanCategory, CleanCategoryId, CleanFileRow, CleanLogEntry, CleanResult, CleanScanResult, ToolsProgress } from '../../../shared/tools'
import { errorMessage, invoke, on } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, Modal, Notice, Spinner } from '../components/ui'
import { bytes, count, plural } from './tools-format'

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
    <Modal title="Clean-up finished" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Close</Button>}>
      <div className="stack">
        <p>
          Removed <strong>{plural(result.removedCount, 'file')}</strong> ({bytes(result.removedBytes)}).
        </p>
        {result.directInSafeMode ? (
          <Notice tone="info">Safe mode test folder: files were deleted directly; nothing went to the Recycle Bin.</Notice>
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
      if (mine === seq.current) setError(errorMessage(e))
    } finally {
      if (mine === seq.current) setScanning(false)
    }
  }, [])

  useEffect(() => {
    void load()
    invoke('tools:cleanLog').then(setLog, (e: unknown) => setError(errorMessage(e)))
    return on('tools:progress', (p) => {
      if (p.job === 'clean-scan' || p.job === 'clean-run') setProgress(p.label === '' ? null : p)
    })
  }, [load])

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

  const doClean = async (): Promise<void> => {
    if (!scan) return
    setConfirm(false)
    const r = await run('Clean up', () => invoke('tools:cleanRun', scan.scanId, chosen.map((c) => c.id), totals.count, totals.bytes))
    if (r) {
      setResult(r)
      setLog(await invoke('tools:cleanLog'))
    }
    await load()
  }

  const adminTotal = scan ? scan.categories.filter((c) => c.access === 'needs-admin').reduce((s, c) => s + c.bytes, 0) : 0

  return (
    <div className="stack">
      <Notice tone="info">
        Only a fixed list of junk folders is looked at: your Temp folder, Windows caches, crash dumps, shader caches and the cache folders of Chrome, Edge and Firefox. Nothing in your documents, downloads, desktop or
        browser logins is ever read. Nothing is deleted until you tick it, click Clean and confirm the exact count.
        {info.safeMode && ' Safe mode: cleaning does not run on this PC.'}
      </Notice>
      {error && <Notice tone="danger">{error}</Notice>}
      <Card
        title="Junk locations"
        actions={
          <>
            {scanning && (
              <Button size="small" onClick={() => void invoke('tools:cleanCancel')}>
                Cancel
              </Button>
            )}
            <AsyncButton size="small" variant="ghost" icon={RefreshCw} onRun={load} disabled={scanning}>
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
              <Button variant="danger" icon={Trash2} disabled={totals.count === 0} onClick={() => setConfirm(true)}>
                Clean ticked...
              </Button>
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
                Clean {plural(totals.count, 'file')}
              </Button>
            </>
          }
        >
          <div className="stack">
            <p>
              <strong>{plural(totals.count, 'file')}</strong> ({bytes(totals.bytes)}) from {chosen.map((c) => c.label).join(', ')}.
            </p>
            <p className="small muted">
              {totals.permCount === 0
                ? 'They are moved to the Recycle Bin, so you can still put them back.'
                : `${plural(totals.count - totals.permCount, 'file')} are moved to the Recycle Bin. ${plural(totals.permCount, 'file')} of 2 GB or more (${bytes(totals.permBytes)}) are too big for it and are deleted for good.`}{' '}
              If Windows will not move a smaller file to the Recycle Bin, that file is deleted for good instead.{' '}
              Files that are in use are skipped and listed afterwards.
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

