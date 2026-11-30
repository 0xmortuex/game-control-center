import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, RefreshCw, Trash2 } from 'lucide-react'
import type { CleanCategory, CleanCategoryId, CleanFileRow, CleanLogEntry, CleanMode, CleanResult, CleanScanResult, CleanState, ToolsProgress } from '../../../shared/tools'
import { errorMessage, invoke, on } from '../api'
import { useApp } from '../state'
import { useI18n } from '../i18n'
import { AsyncButton, Badge, Button, Card, Modal, Notice, Spinner } from '../components/ui'
import { bytes, count, duration, emphasize, estimateRemaining } from './tools-format'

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

function liveFromState(st: CleanState): LiveRun {
  return { startedAt: st.startedAt, done: st.done, bytes: st.bytes, total: st.total, totalBytes: st.totalBytes, label: st.label, mode: st.mode ?? 'delete', cancelling: st.cancelling }
}

function RunProgress({ live, now, onCancel }: { live: LiveRun; now: number; onCancel: () => void }): ReactNode {
  const { t, fmt } = useI18n()
  const pct = live.total > 0 ? Math.min(100, Math.floor((live.done / live.total) * 100)) : 0
  const elapsed = Math.max(0, now - live.startedAt)
  const left = estimateRemaining(live.done, live.total, elapsed)
  return (
    <Card
      title={live.cancelling ? t('tools.clean.stoppingTitle') : t('tools.clean.runningTitle')}
      actions={
        <Button size="small" disabled={live.cancelling} onClick={onCancel}>
          {live.cancelling ? t('tools.clean.stopping') : t('tools.cancel')}
        </Button>
      }
    >
      <div className="stack tight" data-testid="clean-progress">
        <div className="row between">
          <strong>{t('tools.clean.progressCount', { count: live.total, n: count(fmt, live.total), done: count(fmt, live.done) })}</strong>
          <span>{t('tools.clean.freed', { freed: bytes(fmt, live.bytes), total: bytes(fmt, live.totalBytes), pct: fmt.percent(pct) })}</span>
        </div>
        <div className="tools-meter-bar tools-run-bar" role="progressbar" aria-label={t('tools.clean.progressAria')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <span style={{ width: `${pct}%` }} />
        </div>
        <div className="small muted tools-path mono" title={live.label}>
          {live.label === '' ? t('tools.clean.starting') : t('tools.clean.workingIn', { folder: live.label })}
        </div>
        <div className="small muted">
          {live.mode === 'delete' ? t('tools.clean.deleting') : t('tools.clean.moving')}{' '}
          {left !== null ? t('tools.clean.elapsedLeft', { elapsed: duration(t, elapsed), left: duration(t, left) }) : t('tools.clean.elapsed', { elapsed: duration(t, elapsed) })}{' '}
          {live.cancelling ? t('tools.clean.finishing') : t('tools.clean.cancelHint')}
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
  const { t, fmt } = useI18n()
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
          {cat.notListed > 0 && <span className="small tools-problem">{t('tools.clean.notListed', { n: count(fmt, cat.notListed) })}</span>}
        </label>
        <div className="tools-cat-size">
          <strong>{bytes(fmt, cat.bytes)}</strong>
          <span className="small muted">{t('tools.files', { count: cat.fileCount, n: count(fmt, cat.fileCount) })}</span>
          {cat.access === 'needs-admin' && <Badge tone="warn">{t('tools.clean.needsAdmin')}</Badge>}
          {cat.unreadable > 0 && <span className="small muted">{t('tools.clean.unreadable', { count: cat.unreadable, n: count(fmt, cat.unreadable) })}</span>}
        </div>
        <Button
          size="small"
          variant="ghost"
          iconOnly
          aria-label={open ? t('tools.clean.hideFiles', { label: cat.label }) : t('tools.clean.showFiles', { label: cat.label })}
          aria-expanded={open}
          disabled={cat.fileCount === 0}
          onClick={() => setOpen(!open)}
        >
          {open ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
        </Button>
      </div>
      {open && (
        <div className="tools-files">
          {err && <Notice tone="danger">{err}</Notice>}
          {!err && files === null && (
            <div className="row">
              <Spinner /> <span className="muted">{t('tools.clean.readingList')}</span>
            </div>
          )}
          {files && (
            <>
              <div className="small muted">
                {files.rows.length < files.total
                  ? t('tools.clean.largestOf', { shown: count(fmt, files.rows.length), total: count(fmt, files.total) })
                  : t('tools.clean.allFiles', { count: files.total, n: count(fmt, files.total) })}
              </div>
              <table className="table tools-table">
                <thead>
                  <tr>
                    <th>{t('tools.clean.colFile')}</th>
                    <th className="num">{t('tools.clean.colSize')}</th>
                    <th>{t('tools.clean.colChanged')}</th>
                  </tr>
                </thead>
                <tbody>
                  {files.rows.map((f) => (
                    <tr key={f.path}>
                      <td className="mono tools-path" title={f.path}>
                        {f.path}
                      </td>
                      <td className="num">{bytes(fmt, f.size)}</td>
                      <td>{fmt.date(f.mtimeMs)}</td>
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
  const { t, fmt } = useI18n()
  const files = (n: number): string => t('tools.files', { count: n, n: count(fmt, n) })
  const removed = files(result.removedCount)
  const big = result.permanentCount - result.fallbackCount
  const trashed = { trashed: files(result.trashedCount), big: files(big), fallback: files(result.fallbackCount) }
  const recycleLine =
    big > 0 && result.fallbackCount > 0
      ? t('tools.result.trashedBigFallback', trashed)
      : big > 0
        ? t('tools.result.trashedBig', { trashed: trashed.trashed, big: trashed.big })
        : result.fallbackCount > 0
          ? t('tools.result.trashedFallback', { trashed: trashed.trashed, fallback: trashed.fallback })
          : t('tools.result.trashed', { trashed: trashed.trashed })
  return (
    <Modal
      title={result.cancelled ? t('tools.result.stopped') : t('tools.result.finished')}
      onClose={onClose}
      footer={
        <Button variant="primary" onClick={onClose}>
          {t('tools.close')}
        </Button>
      }
    >
      <div className="stack">
        <p>
          {emphasize(t('tools.result.removed', { files: removed, size: bytes(fmt, result.removedBytes) }), removed)}
          {result.cancelled ? ` ${t('tools.result.stoppedLeft', { files: files(result.leftCount) })}` : ''}
        </p>
        {result.directInSafeMode ? (
          <Notice tone="info">{t('tools.result.safeModeDirect')}</Notice>
        ) : result.mode === 'delete' ? (
          <p className="small muted">{t('tools.result.deletedForGood')}</p>
        ) : (
          <p className="small muted">
            {recycleLine} {t('tools.result.spaceAfterEmpty')}
          </p>
        )}
        {result.skippedCount > 0 && (
          <div className="stack tight">
            <Notice tone="warn" title={t('tools.result.skippedTitle', { count: result.skippedCount, n: count(fmt, result.skippedCount) })}>
              {t('tools.result.skippedBody')}
            </Notice>
            <ul className="tools-skipped">
              {result.skipped.map((s) => (
                <li key={s.path}>
                  <span className="mono">{s.path}</span>
                  <span className="small muted">{s.reason}</span>
                </li>
              ))}
            </ul>
            {result.skipped.length < result.skippedCount && <div className="small muted">{t('tools.result.showingFirst', { n: count(fmt, result.skipped.length) })}</div>}
          </div>
        )}
      </div>
    </Modal>
  )
}

export function CleanerTool(): ReactNode {
  const { t, fmt, locale } = useI18n()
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
      // The service's own state says so; the error text is not matched (it is translated).
      if (!(await attach())) setError(errorMessage(e))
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
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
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
    const r = await run(t('tools.clean.run'), async () => {
      try {
        return await invoke('tools:cleanRun', scan.scanId, chosen.map((c) => c.id), totals.count, totals.bytes, mode)
      } catch (e) {
        // A run is already going (the service's state says so): that is not a failure of this click; show it running instead.
        attached = await attach()
        if (!attached) throw e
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
    await run(t('tools.cancel'), () => invoke('tools:cleanCancel'))
  }
  const busyReason = live ? t('tools.clean.busy') : null
  const needsBin = chosen.filter((c) => c.recommendedMode === 'recycle')

  const adminTotal = scan ? scan.categories.filter((c) => c.access === 'needs-admin').reduce((s, c) => s + c.bytes, 0) : 0
  const files = (n: number): string => t('tools.files', { count: n, n: count(fmt, n) })
  const items = (n: number): string => t('tools.items', { count: n, n: count(fmt, n) })
  const tickedPart = `${files(totals.count)}, ${bytes(fmt, totals.bytes)}`
  const chosenFiles = files(totals.count)
  const places = chosen.map((c) => c.label).join(', ')

  return (
    <div className="stack">
      <Notice tone="info">
        {t('tools.clean.intro')}
        {info.safeMode && ` ${t('tools.clean.introSafe')}`}
      </Notice>
      {error && <Notice tone="danger">{error}</Notice>}
      {live && <RunProgress live={live} now={now} onCancel={() => void cancelRun()} />}
      <Card
        title={t('tools.clean.junkTitle')}
        actions={
          <>
            {scanning && (
              <Button size="small" onClick={() => void invoke('tools:cleanCancel')}>
                {t('tools.cancel')}
              </Button>
            )}
            <AsyncButton size="small" variant="ghost" icon={RefreshCw} onRun={load} disabled={scanning || live !== null} title={busyReason ?? undefined}>
              {t('tools.clean.scanAgain')}
            </AsyncButton>
          </>
        }
      >
        {scanning && (
          <div className="row" role="status">
            <Spinner />
            <span className="muted">{progress ? t('tools.clean.scanningProgress', { files: count(fmt, progress.done), size: bytes(fmt, progress.bytes) }) : t('tools.clean.scanning')}</span>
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
                {emphasize(t('tools.clean.ticked', { files: files(totals.count), size: bytes(fmt, totals.bytes) }), tickedPart)}
                {adminTotal > 0 && <span className="small muted"> · {t('tools.clean.adminMore', { size: bytes(fmt, adminTotal) })}</span>}
              </div>
              <div className="tools-actionbar-buttons">
                {busyReason && (
                  <span className="small muted" id="clean-busy-reason">
                    {busyReason}
                  </span>
                )}
                <Button variant="danger" icon={Trash2} disabled={totals.count === 0 || live !== null} aria-describedby={busyReason ? 'clean-busy-reason' : undefined} onClick={openConfirm}>
                  {t('tools.clean.cleanTicked')}
                </Button>
              </div>
            </div>
          </>
        )}
      </Card>

      {scan && (
        <Card title={t('tools.bin.title')}>
          {scan.recycleBin.ok ? (
            <div className="row between">
              <div>
                {emphasize(t('tools.bin.summary', { size: bytes(fmt, scan.recycleBin.bytes), items: items(scan.recycleBin.items) }), bytes(fmt, scan.recycleBin.bytes))}
                <div className="small muted">{t('tools.bin.warn')}</div>
              </div>
              <Button icon={Trash2} disabled={scan.recycleBin.items === 0} onClick={() => setBinConfirm(true)}>
                {t('tools.bin.empty')}
              </Button>
            </div>
          ) : (
            <div className="small muted">{t('tools.bin.unavailable', { error: scan.recycleBin.error })}</div>
          )}
        </Card>
      )}

      <Card title={t('tools.log.title')}>
        {log.length === 0 ? (
          <div className="small muted">{t('tools.log.empty')}</div>
        ) : (
          <table className="table tools-table">
            <thead>
              <tr>
                <th>{t('tools.log.colWhen')}</th>
                <th>{t('tools.log.colRemoved')}</th>
                <th className="num">{t('tools.clean.colSize')}</th>
                <th>{t('tools.log.colPlaces')}</th>
                <th className="num">{t('tools.log.colSkipped')}</th>
              </tr>
            </thead>
            <tbody>
              {[...log].reverse().slice(0, 15).map((l) => (
                <tr key={l.at}>
                  <td>{new Date(l.at).toLocaleString(locale)}</td>
                  <td>{l.permanentCount > 0 ? t('tools.log.forGood', { files: files(l.removedCount), n: count(fmt, l.permanentCount) }) : files(l.removedCount)}</td>
                  <td className="num">{bytes(fmt, l.removedBytes)}</td>
                  <td className="small">{l.categories.map((id) => t(`tools.cat.${id}.label`)).join(', ')}</td>
                  <td className="num">{count(fmt, l.skippedCount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {confirm && scan && (
        <Modal
          title={t('tools.confirm.title')}
          onClose={() => setConfirm(false)}
          footer={
            <>
              <Button onClick={() => setConfirm(false)}>{t('tools.cancel')}</Button>
              <Button variant="danger" onClick={() => void doClean()}>
                {mode === 'delete' ? t('tools.confirm.delete', { files: chosenFiles }) : t('tools.confirm.move', { files: chosenFiles })}
              </Button>
            </>
          }
        >
          <div className="stack">
            <p>{emphasize(t('tools.confirm.what', { files: chosenFiles, size: bytes(fmt, totals.bytes), places }), chosenFiles)}</p>
            <fieldset className="tools-mode">
              <legend className="small muted">{t('tools.confirm.how')}</legend>
              <label className="tools-mode-opt">
                <input type="radio" name="clean-mode" checked={mode === 'delete'} onChange={() => setMode('delete')} />
                <span>
                  <strong>{t('tools.confirm.deleteOpt')}</strong> {t('tools.confirm.deleteOptHint')}
                  <span className="small muted tools-mode-why">{t('tools.confirm.deleteWhy')}</span>
                </span>
              </label>
              <label className="tools-mode-opt">
                <input type="radio" name="clean-mode" checked={mode === 'recycle'} onChange={() => setMode('recycle')} />
                <span>
                  <strong>{t('tools.confirm.moveOpt')}</strong> {t('tools.confirm.moveOptHint')}
                  <span className="small muted tools-mode-why">{t('tools.confirm.moveWhy')}</span>
                </span>
              </label>
            </fieldset>
            {needsBin.length > 0 && <p className="small muted">{t('tools.confirm.needsBin', { places: needsBin.map((c) => c.label).join(', ') })}</p>}
            <p className="small muted" data-testid="clean-mode-effect">
              {mode === 'delete'
                ? t('tools.confirm.effectDelete', { files: chosenFiles, size: bytes(fmt, totals.bytes) })
                : totals.permCount === 0
                  ? t('tools.confirm.effectMove', { files: chosenFiles, size: bytes(fmt, totals.bytes) })
                  : t('tools.confirm.effectMixed', { moved: files(totals.count - totals.permCount), big: files(totals.permCount), bigSize: bytes(fmt, totals.permBytes) })}
              {mode === 'recycle' && ` ${t('tools.confirm.effectFallback')}`} {t('tools.confirm.effectInUse')} {t('tools.confirm.effectCancel')}
            </p>
            {chosen.some((c) => c.id.startsWith('shader-')) && <p className="small muted">{t('tools.confirm.shader')}</p>}
          </div>
        </Modal>
      )}
      {binConfirm && scan?.recycleBin.ok && (
        <Modal
          title={t('tools.bin.confirmTitle')}
          onClose={() => setBinConfirm(false)}
          footer={
            <>
              <Button onClick={() => setBinConfirm(false)}>{t('tools.cancel')}</Button>
              <AsyncButton
                variant="danger"
                onRun={async () => {
                  setBinConfirm(false)
                  const r = await run(t('tools.bin.run'), () => invoke('tools:recycleEmpty'), t('tools.bin.done'))
                  if (r) await load()
                }}
              >
                {t('tools.bin.confirmButton')}
              </AsyncButton>
            </>
          }
        >
          <p>{emphasize(t('tools.bin.confirmBody', { items: items(scan.recycleBin.items), size: bytes(fmt, scan.recycleBin.bytes) }), items(scan.recycleBin.items))}</p>
        </Modal>
      )}
      {result && <ResultDialog result={result} onClose={() => setResult(null)} />}
    </div>
  )
}
