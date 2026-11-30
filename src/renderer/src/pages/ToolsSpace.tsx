import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ChevronRight, FolderOpen, HardDrive, ScanSearch, Trash2, ExternalLink } from 'lucide-react'
import { FILE_TYPE_IDS, type FileTypeId, type LargestFile, type SpaceDrive, type SpaceNode, type SpaceSummary, type SpaceView, type ToolsProgress } from '../../../shared/tools'
import { squarify } from '../../../shared/treemap'
import { errorMessage, invoke, on } from '../api'
import { useApp } from '../state'
import { AsyncButton, Button, Card, Modal, Notice, Spinner } from '../components/ui'
import { useI18n } from '../i18n'
import { bytes, count, emphasize, percent } from './tools-format'
import { StorageChat } from './ToolsSpaceChat' // storagechat

type SortKey = 'name' | 'size' | 'percent' | 'files'

function typeClass(t: FileTypeId): string {
  return `ft-${t}`
}

function Legend({ typeBytes }: { typeBytes: Record<FileTypeId, number> }): ReactNode {
  const { t: tr, fmt } = useI18n()
  const total = FILE_TYPE_IDS.reduce((s, t) => s + typeBytes[t], 0)
  return (
    <ul className="tools-legend" aria-label={tr('space.legendAria')}>
      {FILE_TYPE_IDS.filter((t) => typeBytes[t] > 0).map((t) => (
        <li key={t}>
          <span className={`tools-swatch ${typeClass(t)}`} aria-hidden="true" />
          <span>{tr(`tools.fileType.${t}`)}</span>
          <span className="small muted">
            {bytes(fmt, typeBytes[t])} · {total > 0 ? percent(fmt, (typeBytes[t] / total) * 100) : fmt.percent(0)}
          </span>
        </li>
      ))}
    </ul>
  )
}

function Treemap({ nodes, selectedId, onPick, onOpen }: { nodes: SpaceNode[]; selectedId: number | null; onPick: (n: SpaceNode) => void; onOpen: (n: SpaceNode) => void }): ReactNode {
  const { t, fmt } = useI18n()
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
    <div className="tools-treemap" ref={ref} style={{ height: size.h }} role="group" aria-label={t('space.treemapAria')}>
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
            title={t('space.tileTitle', { name: n.name, size: bytes(fmt, n.size), pct: percent(fmt, n.percent) })}
            aria-label={t('space.tileAria', { name: n.name, size: bytes(fmt, n.size), pct: percent(fmt, n.percent) })}
            onClick={() => onPick(n)}
            onDoubleClick={() => onOpen(n)}
          >
            {showLabel && (
              <>
                <span className="tools-tile-name">{n.name}</span>
                <span className="tools-tile-size">{bytes(fmt, n.size)}</span>
              </>
            )}
          </button>
        )
      })}
    </div>
  )
}

export function SpaceTool({ onOpenCleaner }: { onOpenCleaner?: () => void }): ReactNode {
  const { t, fmt } = useI18n()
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
        setTarget((cur) => (cur === '' ? (d[0]?.path ?? '') : cur))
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
    const p = await run(t('space.chooseFolderRun'), () => invoke('tools:spacePick'))
    if (p) setTarget(p)
  }
  const driveInfo = drives.find((d) => d.path === target)
  const files = (n: number): string => t('tools.files', { count: n, n: count(fmt, n) })
  const folders = (n: number): string => t('tools.folders', { count: n, n: count(fmt, n) })

  return (
    <div className="stack">
      <Notice tone="info">
        {t('space.intro')}
      </Notice>
      {error && <Notice tone="danger">{error}</Notice>}
      <Card title={t('space.chooseTitle')} icon={HardDrive}>
        <div className="stack">
          <div className="tools-drives" role="group" aria-label={t('space.drivesAria')}>
            {drives.map((d) => (
              <button key={d.path} type="button" className="tools-drive" aria-pressed={d.path === target} onClick={() => setTarget(d.path)}>
                <strong>{d.path}</strong>
                <span className="small muted">
                  {t('space.driveUsed', { used: bytes(fmt, d.totalBytes - d.freeBytes), total: bytes(fmt, d.totalBytes) })}
                </span>
                <span className="tools-drive-bar" aria-hidden="true">
                  <span style={{ width: `${d.totalBytes > 0 ? ((d.totalBytes - d.freeBytes) / d.totalBytes) * 100 : 0}%` }} />
                </span>
              </button>
            ))}
          </div>
          <div className="row">
            <input className="input mono" style={{ flex: 1 }} aria-label={t('space.targetAria')} value={target} onChange={(e) => setTarget(e.target.value)} placeholder="C:\" />
            {!info.safeMode && (
              <Button icon={FolderOpen} onClick={() => void pickFolder()}>
                {t('space.chooseFolder')}
              </Button>
            )}
            <Button variant="primary" icon={ScanSearch} busy={scanning} disabled={target.trim() === ''} onClick={() => void startScan()}>
              {t('space.scan')}
            </Button>
            {scanning && <Button onClick={() => void invoke('tools:cleanCancel')}>{t('tools.cancel')}</Button>}
          </div>
          {driveInfo && <div className="small muted">{t('space.free', { size: bytes(fmt, driveInfo.freeBytes) })}</div>}
          {scanning && (
            <div className="row" role="status">
              <Spinner />
              <span className="muted">
                {progress ? t('space.progress', { files: count(fmt, progress.done), size: bytes(fmt, progress.bytes) }) : t('space.starting')}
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
          <Card title={t('space.foldersTitle')}>
            <div className="stack">
              <div className="small muted" role="status">
                {t(summary.method === 'disk-index' ? 'space.summaryIndex' : 'space.summary', {
                  files: files(summary.scannedFiles),
                  folders: folders(summary.scannedDirs),
                  size: bytes(fmt, summary.root.size),
                  secs: fmt.number(summary.elapsedMs / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false })
                })}
                {summary.skippedLinks > 0 && ` ${t('space.linksSkipped', { links: t('space.links', { count: summary.skippedLinks, n: count(fmt, summary.skippedLinks) }) })}`}
                {summary.diskIndexNote && ` ${t('space.diskIndexNote', { note: summary.diskIndexNote })}`}
                {summary.unreadableDirs > 0 && ` ${t('space.unreadableDirs', { folders: folders(summary.unreadableDirs) })}`}
              </div>
              <nav className="tools-crumbs" aria-label={t('space.crumbsAria')}>
                <Button
                  size="small"
                  icon={ArrowLeft}
                  aria-label={t('space.back')}
                  disabled={history.current.length === 0}
                  onClick={() => {
                    const prev = history.current.pop()
                    if (prev !== undefined) void open(prev, false)
                  }}
                >
                  {t('space.back')}
                </Button>
                {view.trail.map((c, i) => (
                  <span key={c.id} className="tools-crumb">
                    {i > 0 && <ChevronRight size={14} aria-hidden="true" />}
                    <button type="button" className="link-btn" aria-current={i === view.trail.length - 1 ? 'location' : undefined} onClick={() => void open(c.id)}>
                      {c.name}
                    </button>
                  </span>
                ))}
              </nav>
              {view.children.length === 0 ? (
                <div className="empty">{t('space.emptyFolder')}</div>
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
                      {t('space.selectedLine', { size: bytes(fmt, selected.size), pct: percent(fmt, selected.percent), files: files(selected.files) })}
                    </div>
                  </div>
                  <div className="btn-row">
                    {selected.kind === 'dir' && (
                      <Button size="small" onClick={() => void open(selected.id)}>
                        {t('space.openFolder')}
                      </Button>
                    )}
                    <Button size="small" icon={ExternalLink} disabled={!canAct(selected) || info.safeMode} onClick={() => void run(t('space.openExplorer'), () => invoke('tools:spaceReveal', selected.id))}>
                      {t('space.openExplorer')}
                    </Button>
                    <Button
                      size="small"
                      variant="danger"
                      icon={Trash2}
                      disabled={!canAct(selected)}
                      onClick={() => setConfirm({ path: selected.path, id: selected.id, name: selected.name, size: selected.size, files: selected.files, isDir: selected.kind !== 'file' })}
                    >
                      {t('space.moveToBin')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </Card>

          <Card title={t('space.contentsTitle')}>
            <table className="table tools-table">
              <thead>
                <tr>
                  {th('name', t('space.colName'))}
                  {th('size', t('tools.clean.colSize'), true)}
                  {th('percent', t('space.colPct'), true)}
                  {th('files', t('space.colFiles'), true)}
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
                        {n.kind === 'unreadable' && <span className="small tools-problem">{t('space.notReadable')}</span>}
                      </span>
                    </td>
                    <td className="num">{bytes(fmt, n.size)}</td>
                    <td className="num">
                      <span className="tools-pct">
                        <span className="tools-pct-bar" aria-hidden="true">
                          <span style={{ width: `${Math.min(100, n.percent)}%` }} />
                        </span>
                        {percent(fmt, n.percent)}
                      </span>
                    </td>
                    <td className="num">{count(fmt, n.files)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          <Card title={t('space.largestTitle')}>
            {largest.length === 0 ? (
              <div className="small muted">{t('space.noLarge')}</div>
            ) : (
              <table className="table tools-table">
                <thead>
                  <tr>
                    <th>{t('tools.clean.colFile')}</th>
                    <th className="num">{t('tools.clean.colSize')}</th>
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
                      <td className="num">{bytes(fmt, f.size)}</td>
                      <td className="num">
                        <Button size="small" variant="ghost" icon={ExternalLink} disabled={info.safeMode} aria-label={t('space.openNameExplorer', { name: f.name })} onClick={() => void run(t('space.openExplorer'), () => invoke('tools:spaceReveal', f.id))}>
                          {t('space.explorer')}
                        </Button>
                        <Button
                          size="small"
                          variant="ghost"
                          icon={Trash2}
                          aria-label={t('space.moveNameAria', { name: f.name })}
                          onClick={() => setConfirm({ path: f.path, id: f.id, name: f.name, size: f.size, files: 1, isDir: false })}
                        >
                          {t('space.recycle')}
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
          title={t('space.confirmTitle')}
          onClose={() => setConfirm(null)}
          footer={
            <>
              <Button onClick={() => setConfirm(null)}>{t('tools.cancel')}</Button>
              <AsyncButton
                variant="danger"
                onRun={async () => {
                  const c = confirm
                  setConfirm(null)
                  const v = await run(t('space.moveRun'), () => invoke('tools:spaceTrash', c.id), t('space.movedDone', { name: c.name }))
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
                {t('space.moveButton')}
              </AsyncButton>
            </>
          }
        >
          <div className="stack">
            <p>
              {emphasize(
                confirm.isDir
                  ? t('space.confirmDir', { name: confirm.name, size: bytes(fmt, confirm.size), files: files(confirm.files) })
                  : t('space.confirmFile', { name: confirm.name, size: bytes(fmt, confirm.size) }),
                confirm.name
              )}
            </p>
            <p className="small mono tools-path">{confirm.path}</p>
            <p className="small muted">{t('space.confirmNote')}</p>
          </div>
        </Modal>
      )}
    </div>
  )
}
