import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ChevronRight, FolderOpen, HardDrive, ScanSearch, Trash2, ExternalLink } from 'lucide-react'
import { FILE_TYPE_IDS, FILE_TYPE_LABELS, type FileTypeId, type LargestFile, type SpaceDrive, type SpaceNode, type SpaceSummary, type SpaceView, type ToolsProgress } from '../../../shared/tools'
import { squarify } from '../../../shared/treemap'
import { errorMessage, invoke, on } from '../api'
import { useApp } from '../state'
import { AsyncButton, Button, Card, Modal, Notice, Spinner } from '../components/ui'
import { bytes, count, percent, plural } from './tools-format'
import { StorageChat } from './ToolsSpaceChat' // storagechat

type SortKey = 'name' | 'size' | 'percent' | 'files'

function typeClass(t: FileTypeId): string {
  return `ft-${t}`
}

function Legend({ typeBytes }: { typeBytes: Record<FileTypeId, number> }): ReactNode {
  const total = FILE_TYPE_IDS.reduce((s, t) => s + typeBytes[t], 0)
  return (
    <ul className="tools-legend" aria-label="File types">
      {FILE_TYPE_IDS.filter((t) => typeBytes[t] > 0).map((t) => (
        <li key={t}>
          <span className={`tools-swatch ${typeClass(t)}`} aria-hidden="true" />
          <span>{FILE_TYPE_LABELS[t]}</span>
          <span className="small muted">
            {bytes(typeBytes[t])} · {total > 0 ? percent((typeBytes[t] / total) * 100) : '0%'}
          </span>
        </li>
      ))}
    </ul>
  )
}

function Treemap({ nodes, selectedId, onPick, onOpen }: { nodes: SpaceNode[]; selectedId: number | null; onPick: (n: SpaceNode) => void; onOpen: (n: SpaceNode) => void }): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 340 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = (): void => setSize({ w: el.clientWidth, h: 340 })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const rects = useMemo(() => {
    if (size.w <= 0) return []
    return squarify(nodes.map((n) => ({ id: n.id, value: n.size })), size.w, size.h)
  }, [nodes, size])
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  return (
    <div className="tools-treemap" ref={ref} style={{ height: size.h }} role="group" aria-label="Treemap of the folder: bigger tiles use more space">
      {rects.map((r) => {
        const n = byId.get(r.id)
        if (!n) return null
        const showLabel = r.w > 70 && r.h > 34
        const cls = ['tools-tile', n.kind === 'small-files' ? 'ft-small' : typeClass(n.type), n.id === selectedId ? 'selected' : ''].join(' ')
        return (
          <button
            key={r.id}
            type="button"
            className={cls}
            style={{ left: r.x, top: r.y, width: Math.max(0, r.w - 1), height: Math.max(0, r.h - 1) }}
            title={`${n.name}\n${bytes(n.size)} · ${percent(n.percent)} of this folder`}
            aria-label={`${n.name}, ${bytes(n.size)}, ${percent(n.percent)} of this folder`}
            onClick={() => onPick(n)}
            onDoubleClick={() => onOpen(n)}
          >
            {showLabel && (
              <>
                <span className="tools-tile-name">{n.name}</span>
                <span className="tools-tile-size">{bytes(n.size)}</span>
              </>
            )}
          </button>
        )
      })}
    </div>
  )
}

export function SpaceTool({ onOpenCleaner }: { onOpenCleaner?: () => void }): ReactNode {
  const { run, info } = useApp()
  const [scanKey, setScanKey] = useState(0) // storagechat: bumped when a scan finishes or an item was moved, so the chat re-reads the facts
  const [drives, setDrives] = useState<SpaceDrive[]>([])
  const [target, setTarget] = useState<string>('')
  const [scanning, setScanning] = useState(false)
  const [progress, setProgress] = useState<ToolsProgress | null>(null)
  const [summary, setSummary] = useState<SpaceSummary | null>(null)
  const [view, setView] = useState<SpaceView | null>(null)
  const [largest, setLargest] = useState<LargestFile[]>([])
  const [selected, setSelected] = useState<SpaceNode | null>(null)
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'size', dir: -1 })
  const [confirm, setConfirm] = useState<{ path: string; id: number; name: string; size: number; files: number; isDir: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const history = useRef<number[]>([])

  useEffect(() => {
    invoke('tools:spaceDrives').then(
      (d) => {
        setDrives(d)
        setTarget((t) => (t === '' ? (d[0]?.path ?? '') : t))
      },
      (e: unknown) => setError(errorMessage(e))
    )
    return on('tools:progress', (p) => {
      if (p.job === 'space-scan') setProgress(p.label === '' ? null : p)
    })
  }, [])

  const open = useCallback(async (id: number, pushHistory = true) => {
    const v = await invoke('tools:spaceView', id)
    if (pushHistory && view) history.current.push(view.node.id)
    setView(v)
    setSelected(null)
  }, [view])

  const startScan = async (): Promise<void> => {
    setScanning(true)
    setError(null)
    setSummary(null)
    setView(null)
    setLargest([])
    setSelected(null)
    history.current = []
    try {
      const s = await invoke('tools:spaceScan', target)
      setSummary(s)
      setView(await invoke('tools:spaceView', s.rootId))
      setLargest(await invoke('tools:spaceLargest'))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setScanning(false)
      setScanKey((k) => k + 1) // storagechat
    }
  }

  const sorted = useMemo(() => {
    if (!view) return []
    const rows = [...view.children]
    rows.sort((a, b) => {
      const d = sort.key === 'name' ? a.name.localeCompare(b.name) : (a[sort.key] as number) - (b[sort.key] as number)
      return d * sort.dir
    })
    return rows
  }, [view, sort])

  const th = (key: SortKey, label: string, numeric = false): ReactNode => (
    <th className={numeric ? 'num' : undefined} aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className="link-btn tools-sort" onClick={() => setSort((s) => ({ key, dir: s.key === key ? (s.dir === 1 ? -1 : 1) : key === 'name' ? 1 : -1 }))}>
        {label}
        {sort.key === key ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}
      </button>
    </th>
  )

  const canAct = (n: SpaceNode | null): n is SpaceNode => n !== null && (n.kind === 'file' || n.kind === 'dir' || n.kind === 'unreadable') && n.id > 0
  const pickFolder = async (): Promise<void> => {
    const p = await run('Choose folder', () => invoke('tools:spacePick'))
    if (p) setTarget(p)
  }
  const driveInfo = drives.find((d) => d.path === target)

  return (
    <div className="stack">
      <Notice tone="info">
        This viewer reads folders the normal way, so it is slower than WizTree, which reads the NTFS master file table directly (that needs administrator rights, so it is not done here).
        Junctions and links are not followed. Nothing is deleted without a confirmation.
      </Notice>
      {error && <Notice tone="danger">{error}</Notice>}
      <Card title="Choose what to scan" icon={HardDrive}>
        <div className="stack">
          <div className="tools-drives" role="group" aria-label="Drives">
            {drives.map((d) => (
              <button key={d.path} type="button" className="tools-drive" aria-pressed={d.path === target} onClick={() => setTarget(d.path)}>
                <strong>{d.path}</strong>
                <span className="small muted">
                  {bytes(d.totalBytes - d.freeBytes)} used of {bytes(d.totalBytes)}
                </span>
                <span className="tools-drive-bar" aria-hidden="true">
                  <span style={{ width: `${d.totalBytes > 0 ? ((d.totalBytes - d.freeBytes) / d.totalBytes) * 100 : 0}%` }} />
                </span>
              </button>
            ))}
          </div>
          <div className="row">
            <input className="input mono" style={{ flex: 1 }} aria-label="Folder or drive to scan" value={target} onChange={(e) => setTarget(e.target.value)} placeholder="C:\" />
            {!info.safeMode && (
              <Button icon={FolderOpen} onClick={() => void pickFolder()}>
                Choose folder...
              </Button>
            )}
            <Button variant="primary" icon={ScanSearch} busy={scanning} disabled={target.trim() === ''} onClick={() => void startScan()}>
              Scan
            </Button>
            {scanning && <Button onClick={() => void invoke('tools:cleanCancel')}>Cancel</Button>}
          </div>
          {driveInfo && <div className="small muted">Free: {bytes(driveInfo.freeBytes)}</div>}
          {scanning && (
            <div className="row" role="status">
              <Spinner />
              <span className="muted">
                {progress ? `${count(progress.done)} files, ${bytes(progress.bytes)}` : 'Starting'}
              </span>
              {progress && <span className="small muted tools-path mono">{progress.label}</span>}
            </div>
          )}
        </div>
      </Card>

      {/* storagechat: begin */}
      <StorageChat
        scanKey={scanKey}
        scanning={scanning}
        onScan={() => void startScan()}
        onOpenFolder={(id) => void open(id).catch((e: unknown) => setError(errorMessage(e)))}
        onOpenCleaner={() => onOpenCleaner?.()}
      />
      {/* storagechat: end */}

      {summary && view && (
        <>
          <Card title="Folders">
            <div className="stack">
              <div className="small muted" role="status">
                {plural(summary.scannedFiles, 'file')} in {plural(summary.scannedDirs, 'folder')}, {bytes(summary.root.size)}, scanned in {(summary.elapsedMs / 1000).toFixed(1)} s{summary.method === 'disk-index' ? ', read from the disk index' : ''}.
                {summary.skippedLinks > 0 && ` ${plural(summary.skippedLinks, 'link')} not followed.`}
                {summary.diskIndexNote && ` The faster disk index was not used: ${summary.diskIndexNote}`}
                {summary.unreadableDirs > 0 && ` ${plural(summary.unreadableDirs, 'folder')} could not be read (access denied); their size is missing from the totals.`}
              </div>
              <nav className="tools-crumbs" aria-label="Folder path">
                <Button
                  size="small"
                  icon={ArrowLeft}
                  aria-label="Back"
                  disabled={history.current.length === 0}
                  onClick={() => {
                    const prev = history.current.pop()
                    if (prev !== undefined) void open(prev, false)
                  }}
                >
                  Back
                </Button>
                {view.trail.map((t, i) => (
                  <span key={t.id} className="tools-crumb">
                    {i > 0 && <ChevronRight size={14} aria-hidden="true" />}
                    <button type="button" className="link-btn" aria-current={i === view.trail.length - 1 ? 'location' : undefined} onClick={() => void open(t.id)}>
                      {t.name}
                    </button>
                  </span>
                ))}
              </nav>
              {view.children.length === 0 ? (
                <div className="empty">This folder has nothing in it.</div>
              ) : (
                <Treemap
                  nodes={view.children}
                  selectedId={selected?.id ?? null}
                  onPick={setSelected}
                  onOpen={(n) => {
                    if (n.kind === 'dir') void open(n.id)
                  }}
                />
              )}
              <Legend typeBytes={view.typeBytes} />
              {selected && (
                <div className="tools-selected" role="status">
                  <div>
                    <strong>{selected.name}</strong>
                    <div className="small muted mono tools-path">{selected.path}</div>
                    <div className="small">
                      {bytes(selected.size)} · {percent(selected.percent)} of this folder · {plural(selected.files, 'file')}
                    </div>
                  </div>
                  <div className="btn-row">
                    {selected.kind === 'dir' && (
                      <Button size="small" onClick={() => void open(selected.id)}>
                        Open folder
                      </Button>
                    )}
                    <Button size="small" icon={ExternalLink} disabled={!canAct(selected) || info.safeMode} onClick={() => void run('Open in Explorer', () => invoke('tools:spaceReveal', selected.id))}>
                      Open in Explorer
                    </Button>
                    <Button
                      size="small"
                      variant="danger"
                      icon={Trash2}
                      disabled={!canAct(selected)}
                      onClick={() => setConfirm({ path: selected.path, id: selected.id, name: selected.name, size: selected.size, files: selected.files, isDir: selected.kind !== 'file' })}
                    >
                      Move to Recycle Bin...
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </Card>

          <Card title="Contents of this folder">
            <table className="table tools-table">
              <thead>
                <tr>
                  {th('name', 'Name')}
                  {th('size', 'Size', true)}
                  {th('percent', '% of folder', true)}
                  {th('files', 'Files', true)}
                </tr>
              </thead>
              <tbody>
                {sorted.map((n) => (
                  <tr key={n.id} className={n.id === selected?.id ? 'tools-row-selected' : undefined}>
                    <td>
                      <span className="row">
                        <span className={`tools-swatch ${n.kind === 'small-files' ? 'ft-small' : typeClass(n.type)}`} aria-hidden="true" />
                        {n.kind === 'dir' ? (
                          <button type="button" className="link-btn" onClick={() => void open(n.id)}>
                            {n.name}
                          </button>
                        ) : (
                          <button type="button" className="link-btn plain" onClick={() => setSelected(n)}>
                            {n.name}
                          </button>
                        )}
                        {n.kind === 'unreadable' && <span className="small tools-problem">not readable</span>}
                      </span>
                    </td>
                    <td className="num">{bytes(n.size)}</td>
                    <td className="num">
                      <span className="tools-pct">
                        <span className="tools-pct-bar" aria-hidden="true">
                          <span style={{ width: `${Math.min(100, n.percent)}%` }} />
                        </span>
                        {percent(n.percent)}
                      </span>
                    </td>
                    <td className="num">{count(n.files)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          <Card title="Largest files in the scan">
            {largest.length === 0 ? (
              <div className="small muted">No file of 1 MB or more was found.</div>
            ) : (
              <table className="table tools-table">
                <thead>
                  <tr>
                    <th>File</th>
                    <th className="num">Size</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {largest.slice(0, 25).map((f) => (
                    <tr key={f.id}>
                      <td>
                        <span className="row">
                          <span className={`tools-swatch ${typeClass(f.type)}`} aria-hidden="true" />
                          <span>
                            <div>{f.name}</div>
                            <div className="small muted mono tools-path" title={f.path}>
                              {f.path}
                            </div>
                          </span>
                        </span>
                      </td>
                      <td className="num">{bytes(f.size)}</td>
                      <td className="num">
                        <Button size="small" variant="ghost" icon={ExternalLink} disabled={info.safeMode} aria-label={`Open ${f.name} in Explorer`} onClick={() => void run('Open in Explorer', () => invoke('tools:spaceReveal', f.id))}>
                          Explorer
                        </Button>
                        <Button
                          size="small"
                          variant="ghost"
                          icon={Trash2}
                          aria-label={`Move ${f.name} to the Recycle Bin`}
                          onClick={() => setConfirm({ path: f.path, id: f.id, name: f.name, size: f.size, files: 1, isDir: false })}
                        >
                          Recycle
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </>
      )}

      {confirm && (
        <Modal
          title="Move to the Recycle Bin?"
          onClose={() => setConfirm(null)}
          footer={
            <>
              <Button onClick={() => setConfirm(null)}>Cancel</Button>
              <AsyncButton
                variant="danger"
                onRun={async () => {
                  const c = confirm
                  setConfirm(null)
                  const v = await run('Move to Recycle Bin', () => invoke('tools:spaceTrash', c.id), `${c.name} moved to the Recycle Bin`)
                  if (v) {
                    // The scanned totals were corrected in the main process; show the parent folder again.
                    setView(v)
                    setSelected(null)
                    setLargest(await invoke('tools:spaceLargest'))
                    const top = await invoke('tools:spaceView', summary?.rootId ?? 0)
                    setSummary((s) => (s ? { ...s, root: top.node } : s))
                    setScanKey((k) => k + 1) // storagechat
                  }
                }}
              >
                Move to Recycle Bin
              </AsyncButton>
            </>
          }
        >
          <div className="stack">
            <p>
              <strong>{confirm.name}</strong> ({bytes(confirm.size)}
              {confirm.isDir ? `, ${plural(confirm.files, 'file')}` : ''}) will be moved to the Recycle Bin.
            </p>
            <p className="small mono tools-path">{confirm.path}</p>
            <p className="small muted">You can put it back from the Recycle Bin. Windows frees the space once the Recycle Bin is emptied.</p>
          </div>
        </Modal>
      )}
    </div>
  )
}
