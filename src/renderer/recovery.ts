import { api, type FoundFile, type PartitionInfo, type ResultFilter, type ScanDone, type ScanProgress, type SourceInfo, type WinDisk, type WinPartition } from './api'
import { el, errorText, formatBytes, formatDate, toast } from './util'

const ROW_H = 30
const PAGE = 200
const CATEGORIES: [string, string][] = [
  ['image', 'Photos'],
  ['video', 'Videos'],
  ['audio', 'Audio'],
  ['document', 'Documents'],
  ['archive', 'Archives'],
  ['email', 'Email'],
  ['database', 'Databases'],
  ['executable', 'Programs'],
  ['other', 'Other']
]
const STATUSES: [string, string][] = [
  ['deleted', 'Deleted'],
  ['carved', 'Found by content'],
  ['existing', 'Existing']
]
const FS_NAME: Record<string, string> = { ntfs: 'NTFS', fat12: 'FAT12', fat16: 'FAT16', fat32: 'FAT32', exfat: 'exFAT', hfsplus: 'HFS+' }
// What the partition type says should be there, for when no file system is found. Types whose file
// system DriveKit can detect are shown as damaged; for the rest it can't tell.
const DAMAGED_TYPE: Record<string, string> = {
  '01': 'FAT12',
  '04': 'FAT16',
  '06': 'FAT16',
  '0e': 'FAT16',
  '0b': 'FAT32',
  '0c': 'FAT32',
  '07': 'NTFS/exFAT',
  af: 'HFS+',
  '48465300-0000-11AA-AA11-00306543ECAC': 'HFS+',
  ef: 'EFI system',
  'EBD0A0A2-B9E5-4433-87C0-68B6B72699C7': 'Windows data',
  'C12A7328-F81F-11D2-BA4B-00A0C93EC93B': 'EFI system',
  'DE94BBA4-06D1-4D40-A16A-BFD50179D6AC': 'Windows recovery'
}
const OTHER_TYPE: Record<string, string> = {
  '82': 'Linux swap',
  '83': 'Linux',
  '0FC63DAF-8483-4772-8E79-3D69D8477DE4': 'Linux',
  'E3C9E316-0B5C-4DB8-817D-F92DF00215AE': 'Microsoft reserved'
}

function partFs(p: PartitionInfo): string {
  if (p.fs) return FS_NAME[p.fs]!
  const expected = DAMAGED_TYPE[p.type]
  return expected ? `${expected} (damaged)` : (OTHER_TYPE[p.type] ?? 'Unknown')
}
const QUALITY: Record<string, [string, string]> = {
  good: ['good', 'Good: the data area has not been reused'],
  overwritten: ['warn', 'Partly overwritten: other files now use some of this space'],
  partial: ['bad', 'Incomplete: part of the data is missing'],
  unknown: ['muted', 'Found by content: original name and folder are unknown']
}
const IMAGE_MIME: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', avif: 'image/avif' }
const VIDEO_MIME: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/mp4', ogv: 'video/ogg' }
const AUDIO_MIME: Record<string, string> = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac' }
const TEXT_EXT = new Set(['txt', 'csv', 'json', 'xml', 'md', 'html', 'htm', 'log', 'ini', 'rtf'])

interface Target {
  source: SourceInfo
  offset: number
  size: number
  label: string
}

export class RecoveryView {
  readonly root = el('section', { class: 'recovery' })
  private opts = { quick: true, deep: true, includeExisting: false }
  private diskSources = new Map<number, SourceInfo>()
  private imageSource: SourceInfo | null = null
  private scanId: number | null = null
  private filter: ResultFilter = { statuses: [], categories: [], sort: { key: 'name', dir: 'asc' } }
  private selected = new Set<number>()
  private total = 0
  private refreshTimer: number | undefined
  private pollTimer: number | undefined
  private blobUrl: string | null = null
  private running = false
  private ui: Record<string, HTMLElement> = {}

  constructor() {
    api.on<ScanProgress>('scan-progress', (p) => p.scanId === this.scanId && this.onProgress(p))
    api.on<ScanDone>('scan-done', (d) => d.scanId === this.scanId && this.onDone(d))
    api.on<{ done: number; total: number; bytes: number }>('recover-progress', (p) => {
      if (this.ui.status) this.ui.status.textContent = `Saving ${p.done} of ${p.total} files (${formatBytes(p.bytes)})…`
    })
    void this.showPicker()
  }

  // ------------------------------------------------------------------ source picker

  private async showPicker(): Promise<void> {
    window.clearInterval(this.pollTimer)
    this.scanId = null
    const option = (key: 'quick' | 'deep' | 'includeExisting', title: string, hint: string) => {
      const box = el('input', { type: 'checkbox', checked: this.opts[key] })
      box.addEventListener('change', () => (this.opts[key] = box.checked))
      return el('label', { class: 'option' }, box, el('span', {}, el('strong', { text: title }), el('small', { text: hint })))
    }
    const drives = el('div', { class: 'drives' }, el('div', { class: 'loading', text: 'Looking for drives…' }))
    const imageArea = el('div', { class: 'drives' })
    const openImage = el('button', { class: 'btn', text: 'Open disk image…' })
    openImage.addEventListener('click', async () => {
      try {
        const src = await api.openImage()
        if (!src) return
        this.imageSource = src
        imageArea.replaceChildren(this.imageCard(src))
      } catch (e) {
        toast(errorText(e), 'error')
      }
    })
    this.root.replaceChildren(
      el('header', { class: 'page-head' }, el('h1', { text: 'Data Recovery' }), el('p', { class: 'lead', text: 'Pick a drive or a disk image to scan. DriveKit only reads it, so nothing on that drive changes.' })),
      el(
        'div',
        { class: 'options' },
        option('quick', 'Quick Scan', 'Deleted files with their names and folders (FAT, exFAT, Mac HFS+)'),
        option('deep', 'Deep Scan', 'Searches every sector for photos, videos, documents and more'),
        option('includeExisting', 'Show existing files', 'Also list files that are not deleted')
      ),
      el('h2', { text: 'Drives' }),
      el('p', { class: 'hint', text: 'Reading a physical drive needs administrator permission. Windows asks once per session.' }),
      drives,
      el('h2', { text: 'Disk image' }),
      el('div', { class: 'row' }, openImage, el('span', { class: 'hint', text: 'A .img or .dd copy of a drive. Scanning an image needs no administrator permission.' })),
      imageArea
    )
    if (this.imageSource) imageArea.replaceChildren(this.imageCard(this.imageSource))
    try {
      const disks = await api.disks()
      drives.replaceChildren(...(disks.length ? disks.map((d) => this.diskCard(d)) : [el('div', { class: 'loading', text: 'No drives found.' })]))
    } catch (e) {
      drives.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
    }
  }

  private partRow(name: string, detail: string, size: number, onScan: () => void): HTMLElement {
    const btn = el('button', { class: 'btn small', text: 'Scan' })
    btn.addEventListener('click', onScan)
    return el('div', { class: 'part' }, el('span', { class: 'part-name', text: name }), el('span', { class: 'part-fs', text: detail }), el('span', { class: 'part-size', text: formatBytes(size) }), btn)
  }

  private diskCard(d: WinDisk): HTMLElement {
    const whole = el('button', { class: 'btn ghost small', text: 'Scan whole disk' })
    whole.addEventListener('click', () => void this.scanDisk(d, 0, d.size, `Disk ${d.number}`))
    const parts = d.partitions.map((p: WinPartition) =>
      this.partRow(
        p.letter ? `${p.letter}:  ${p.label ?? ''}` : `Partition ${p.number}${p.label ? ` ${p.label}` : ''}`,
        p.fileSystem ?? p.type ?? '',
        p.size,
        () => void this.scanDisk(d, p.offset, p.size, p.letter ? `${p.letter}: ${p.label ?? ''}`.trim() : `Disk ${d.number}, partition ${p.number}`)
      )
    )
    return el(
      'div',
      { class: 'disk' },
      el(
        'div',
        { class: 'disk-head' },
        el('div', {}, el('div', { class: 'disk-name', text: d.name }), el('div', { class: 'disk-meta', text: `Disk ${d.number} · ${d.busType} · ${formatBytes(d.size)} · ${d.partitionStyle}` })),
        d.isSystem || d.isBoot ? el('span', { class: 'badge', text: 'Windows drive' }) : null,
        whole
      ),
      ...parts
    )
  }

  private imageCard(src: SourceInfo): HTMLElement {
    const whole = el('button', { class: 'btn ghost small', text: 'Scan whole image' })
    whole.addEventListener('click', () => void this.start({ source: src, offset: 0, size: src.size, label: src.label }))
    return el(
      'div',
      { class: 'disk' },
      el('div', { class: 'disk-head' }, el('div', {}, el('div', { class: 'disk-name', text: src.label }), el('div', { class: 'disk-meta', text: `Image · ${formatBytes(src.size)} · ${src.layout.scheme.toUpperCase()}` })), whole),
      ...src.layout.partitions.map((p) =>
        this.partRow(p.name ?? `Partition ${p.index}`, partFs(p), p.size, () =>
          void this.start({ source: src, offset: p.offset, size: p.size, label: `${src.label}, partition ${p.index}` })
        )
      )
    )
  }

  private async scanDisk(d: WinDisk, offset: number, size: number, label: string): Promise<void> {
    let src = this.diskSources.get(d.number)
    if (!src) {
      toast('Waiting for administrator permission…')
      try {
        src = await api.openDisk(d.number)
      } catch (e) {
        toast(errorText(e), 'error')
        return
      }
      this.diskSources.set(d.number, src)
    }
    // Prefer DriveKit's own reading of the partition table for the exact range.
    const own = src.layout.partitions.find((p) => p.offset === offset)
    await this.start({ source: src, offset, size: own && offset !== 0 ? own.size : Math.min(size, src.size - offset), label })
  }

  private async start(t: Target): Promise<void> {
    if (!this.opts.quick && !this.opts.deep) {
      toast('Choose Quick Scan, Deep Scan or both.', 'error')
      return
    }
    try {
      this.scanId = await api.startScan({ sourceId: t.source.id, offset: t.offset, size: t.size, ...this.opts })
    } catch (e) {
      toast(errorText(e), 'error')
      return
    }
    this.selected.clear()
    this.filter = { statuses: [], categories: [], sort: { key: 'name', dir: 'asc' } }
    this.running = true
    this.showResults(t)
    this.pollTimer = window.setInterval(() => this.refresh(), 800)
  }

  // ------------------------------------------------------------------ results

  private showResults(t: Target): void {
    const back = el('button', { class: 'btn ghost small', text: '← New scan' })
    back.addEventListener('click', async () => {
      if (this.running && this.scanId !== null) await api.cancelScan(this.scanId)
      void this.showPicker()
    })
    const cancel = el('button', { class: 'btn ghost small', text: 'Stop scan' })
    cancel.addEventListener('click', () => this.scanId !== null && void api.cancelScan(this.scanId).catch((e) => toast(errorText(e), 'error')))
    const search = el('input', { class: 'search', type: 'search', placeholder: 'Search names and folders' })
    search.addEventListener('input', () => {
      this.filter.text = search.value || undefined
      this.scheduleRefresh(true)
    })
    const size = el('select', {}, ...[['0', 'Any size'], ['102400', 'Over 100 KB'], ['1048576', 'Over 1 MB'], ['10485760', 'Over 10 MB']].map(([v, l]) => el('option', { value: v!, text: l! })))
    size.addEventListener('change', () => {
      this.filter.minSize = Number(size.value) || undefined
      this.scheduleRefresh(true)
    })
    const sort = el('select', {}, ...[['name', 'Sort by name'], ['size', 'Sort by size'], ['mtime', 'Sort by date'], ['dir', 'Sort by folder'], ['ext', 'Sort by type']].map(([v, l]) => el('option', { value: v!, text: l! })))
    sort.addEventListener('change', () => {
      const key = sort.value as NonNullable<ResultFilter['sort']>['key']
      this.filter.sort = { key, dir: key === 'size' || key === 'mtime' ? 'desc' : 'asc' }
      this.scheduleRefresh(true)
    })
    const list = el('div', { class: 'vlist' })
    const spacer = el('div', { class: 'vspacer' })
    const rows = el('div', { class: 'vrows' })
    list.append(spacer, rows)
    list.addEventListener('scroll', () => this.scheduleRefresh(false))
    const recSel = el('button', { class: 'btn', text: 'Recover selected', disabled: true })
    recSel.addEventListener('click', () => void this.recover({ ids: [...this.selected] }))
    const recAll = el('button', { class: 'btn primary', text: 'Recover all shown' })
    recAll.addEventListener('click', () => void this.recover({ filter: this.filterForServer() }))
    this.ui = {
      list,
      spacer,
      rows,
      recSel,
      recAll,
      cancel,
      stage: el('div', { class: 'stage', text: 'Starting…' }),
      bar: el('div', { class: 'bar-fill' }),
      found: el('div', { class: 'found', text: '0 files found' }),
      facets: el('aside', { class: 'facets' }),
      preview: el('aside', { class: 'preview' }, el('div', { class: 'preview-empty', text: 'Select a file to preview it.' })),
      notes: el('div', { class: 'notes' }),
      status: el('span', { class: 'status-text', text: 'Nothing selected' }),
      count: el('span', { class: 'count' })
    }
    this.root.replaceChildren(
      el(
        'header',
        { class: 'scan-head' },
        back,
        el('div', { class: 'scan-title' }, el('h1', { text: t.label }), this.ui.stage),
        el('div', { class: 'progress' }, el('div', { class: 'bar' }, this.ui.bar), this.ui.found),
        cancel
      ),
      this.ui.notes,
      el(
        'div',
        { class: 'browser' },
        this.ui.facets,
        el(
          'div',
          { class: 'table' },
          el('div', { class: 'toolbar' }, search, size, sort, this.ui.count),
          el('div', { class: 'thead' }, ...['', 'Name', 'Folder', 'Size', 'Modified', 'State'].map((h) => el('span', { text: h }))),
          list
        ),
        this.ui.preview
      ),
      el('footer', { class: 'actions' }, this.ui.status, recSel, recAll)
    )
    this.refresh()
  }

  private filterForServer(): ResultFilter {
    const f: ResultFilter = { ...this.filter }
    if (!f.statuses?.length) delete f.statuses
    if (!f.categories?.length) delete f.categories
    return f
  }

  private scheduleRefresh(resetScroll: boolean): void {
    if (resetScroll && this.ui.list) this.ui.list.scrollTop = 0
    window.clearTimeout(this.refreshTimer)
    this.refreshTimer = window.setTimeout(() => this.refresh(), resetScroll ? 120 : 16)
  }

  private async refresh(): Promise<void> {
    const id = this.scanId
    if (id === null || !this.ui.list) return
    const first = Math.max(0, Math.floor(this.ui.list.scrollTop / ROW_H) - 20)
    let page
    try {
      page = await api.query(id, this.filterForServer(), first, PAGE)
    } catch (e) {
      toast(errorText(e), 'error')
      return
    }
    if (id !== this.scanId) return
    this.total = page.total
    this.ui.spacer.style.height = `${page.total * ROW_H}px`
    this.ui.rows.style.transform = `translateY(${first * ROW_H}px)`
    this.ui.rows.replaceChildren(...page.rows.map((f) => this.row(f)))
    const all = Object.values(page.facets.status).reduce((a, b) => a + b, 0)
    this.ui.found.textContent = `${all.toLocaleString()} files found`
    this.ui.count.textContent = `${page.total.toLocaleString()} shown`
    this.ui.recAll.toggleAttribute('disabled', page.total === 0)
    this.ui.recAll.textContent = page.total ? `Recover all ${page.total.toLocaleString()} shown` : 'Recover all shown'
    this.renderFacets(page.facets)
    if (!page.running && this.running) this.running = false
  }

  private renderFacets(f: { category: Record<string, number>; status: Record<string, number> }): void {
    const group = (title: string, items: [string, string][], counts: Record<string, number>, key: 'statuses' | 'categories') =>
      el(
        'div',
        { class: 'facet-group' },
        el('h3', { text: title }),
        ...items
          .filter(([k]) => counts[k])
          .map(([k, label]) => {
            const on = this.filter[key]!.includes(k)
            const b = el('button', { class: `facet${on ? ' on' : ''}` }, el('span', { text: label }), el('span', { class: 'n', text: counts[k]!.toLocaleString() }))
            b.addEventListener('click', () => {
              const arr = this.filter[key]!
              const i = arr.indexOf(k)
              if (i >= 0) arr.splice(i, 1)
              else arr.push(k)
              this.scheduleRefresh(true)
            })
            return b
          })
      )
    this.ui.facets.replaceChildren(group('State', STATUSES, f.status, 'statuses'), group('Type', CATEGORIES, f.category, 'categories'))
  }

  private row(f: FoundFile): HTMLElement {
    const box = el('input', { type: 'checkbox', checked: this.selected.has(f.id) })
    box.addEventListener('click', (e) => e.stopPropagation())
    box.addEventListener('change', () => {
      if (box.checked) this.selected.add(f.id)
      else this.selected.delete(f.id)
      this.updateSelection()
    })
    const [qClass] = QUALITY[f.quality] ?? ['muted']
    const state = f.status === 'carved' ? 'By content' : f.status === 'deleted' ? 'Deleted' : 'Existing'
    const r = el(
      'div',
      { class: 'vrow', title: f.note ?? '' },
      box,
      el('span', { class: 'name', text: f.name }),
      el('span', { class: 'dir', text: [f.volume, f.dir].filter(Boolean).join(' / ') || '/' }),
      el('span', { class: 'num', text: formatBytes(f.size) }),
      el('span', { class: 'date', text: formatDate(f.mtime) }),
      el('span', { class: `state ${qClass}`, text: state })
    )
    r.addEventListener('click', () => void this.preview(f))
    return r
  }

  private updateSelection(): void {
    const n = this.selected.size
    this.ui.status.textContent = n ? `${n.toLocaleString()} selected` : 'Nothing selected'
    this.ui.recSel.toggleAttribute('disabled', n === 0)
  }

  private async preview(f: FoundFile): Promise<void> {
    const id = this.scanId
    if (id === null) return
    const pane = this.ui.preview
    pane.replaceChildren(el('div', { class: 'preview-empty', text: 'Loading preview…' }))
    if (this.blobUrl) URL.revokeObjectURL(this.blobUrl)
    this.blobUrl = null
    let data: Uint8Array
    let truncated: boolean
    try {
      ;({ data, truncated } = await api.preview(id, f.id))
    } catch (e) {
      pane.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
      return
    }
    const [qClass, qText] = QUALITY[f.quality] ?? ['muted', '']
    const ext = f.ext.toLowerCase()
    let view: HTMLElement
    const blob = (mime: string) => (this.blobUrl = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: mime })))
    if (IMAGE_MIME[ext] && !truncated) {
      const img = el('img', { src: blob(IMAGE_MIME[ext]!), alt: f.name })
      img.addEventListener('error', () => img.replaceWith(el('div', { class: 'preview-empty', text: 'This image is damaged or incomplete and cannot be shown.' })))
      view = img
    } else if (VIDEO_MIME[ext] && !truncated) {
      view = el('video', { src: blob(VIDEO_MIME[ext]!), controls: true })
    } else if (AUDIO_MIME[ext] && !truncated) {
      view = el('audio', { src: blob(AUDIO_MIME[ext]!), controls: true })
    } else if (TEXT_EXT.has(ext)) {
      view = el('pre', { class: 'text', text: new TextDecoder().decode(data.subarray(0, 65536)) })
    } else {
      view = el('pre', { class: 'hex', text: hexDump(data.subarray(0, 1024)) })
    }
    pane.replaceChildren(
      el('div', { class: 'preview-view' }, view),
      ...(truncated ? [el('p', { class: 'hint', text: 'File is larger than 16 MB, so only its start was loaded.' })] : []),
      el(
        'dl',
        { class: 'details' },
        el('dt', { text: 'Name' }),
        el('dd', { text: f.name }),
        el('dt', { text: 'Folder' }),
        el('dd', { text: [f.volume, f.dir].filter(Boolean).join(' / ') || '/' }),
        el('dt', { text: 'Size' }),
        el('dd', { text: `${formatBytes(f.size)} (${f.size.toLocaleString()} bytes)` }),
        f.mtime ? el('dt', { text: 'Modified' }) : null,
        f.mtime ? el('dd', { text: formatDate(f.mtime) }) : null,
        el('dt', { text: 'Condition' }),
        el('dd', { class: qClass, text: qText }),
        f.note ? el('dt', { text: 'Note' }) : null,
        f.note ? el('dd', { text: f.note }) : null
      )
    )
  }

  private async recover(pick: { ids?: number[]; filter?: ResultFilter }): Promise<void> {
    const id = this.scanId
    if (id === null) return
    const dir = await api.pickFolder()
    if (!dir) return
    this.ui.recAll.setAttribute('disabled', '')
    this.ui.recSel.setAttribute('disabled', '')
    try {
      const res = await api.recover(id, pick, dir)
      const open = el('button', { class: 'btn small', text: 'Open folder' })
      open.addEventListener('click', () => void api.openFolder(res.folder).catch((e) => toast(errorText(e), 'error')))
      const failed = res.failed.length
        ? el(
            'details',
            { class: 'failed' },
            el('summary', { text: `${res.failed.length} file${res.failed.length === 1 ? '' : 's'} could not be saved` }),
            el('ul', {}, ...res.failed.slice(0, 200).map((f) => el('li', { text: `${f.name}: ${f.error}` })))
          )
        : null
      this.ui.notes.replaceChildren(
        el('div', { class: res.failed.length ? 'warn-box' : 'ok-box' }, el('strong', { text: `Recovered ${res.recovered.toLocaleString()} files (${formatBytes(res.bytes)}).` }), ' ', el('span', { text: `Saved to ${res.folder}` }), ' ', open, failed),
        ...[...this.ui.notes.querySelectorAll('.note-box')]
      )
      this.ui.status.textContent = 'Done'
    } catch (e) {
      toast(errorText(e), 'error')
      this.ui.status.textContent = 'Recovery failed'
    } finally {
      this.ui.recAll.toggleAttribute('disabled', this.total === 0)
      this.updateSelection()
    }
  }

  private onProgress(p: ScanProgress): void {
    const pct = p.total ? (p.done / p.total) * 100 : 0
    const stagePct = ((p.stageIndex + pct / 100) / p.stageCount) * 100
    this.ui.stage.textContent = `${p.stage} · step ${p.stageIndex + 1} of ${p.stageCount}`
    this.ui.bar.style.width = `${Math.min(100, stagePct).toFixed(1)}%`
  }

  private onDone(d: ScanDone): void {
    window.clearInterval(this.pollTimer)
    this.running = false
    this.ui.bar.style.width = '100%'
    this.ui.stage.textContent = d.cancelled ? 'Scan stopped. Results so far are below.' : 'Scan complete'
    this.ui.cancel.remove()
    const boxes: HTMLElement[] = []
    for (const e of d.errors) boxes.push(el('div', { class: 'error-box note-box', text: e }))
    for (const n of d.notes) boxes.push(el('div', { class: 'info-box note-box', text: n }))
    this.ui.notes.replaceChildren(...boxes)
    void this.refresh()
  }
}

function hexDump(b: Uint8Array): string {
  const lines: string[] = []
  for (let i = 0; i < b.length; i += 16) {
    const chunk = b.subarray(i, i + 16)
    const hex = [...chunk].map((x) => x.toString(16).padStart(2, '0')).join(' ')
    const txt = [...chunk].map((x) => (x >= 0x20 && x < 0x7f ? String.fromCharCode(x) : '.')).join('')
    lines.push(`${i.toString(16).padStart(6, '0')}  ${hex.padEnd(47)}  ${txt}`)
  }
  return lines.join('\n')
}
