// Backup & Restore view. Screens: set list -> edit set -> run (progress) -> history -> restore/verify.
// All work happens in the main process through "backup:" channels; this file only renders.
// Disk image sets restore to an .img file (backup:image-export); writing that file to a disk goes
// through Clone & Migrate's channels (clone:plan / clone:start) and its confirmations.

import { invoke, onEvent, type WinDisk } from '../api'
import { el, errorText, formatBytes, formatDate, toast } from '../util'
import './backup.css'

type Mode = 'full' | 'incremental' | 'differential'
type Weekday = 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN'
type Schedule = { kind: 'daily'; time: string; mode?: Mode } | { kind: 'weekly'; days: Weekday[]; time: string; mode?: Mode } | { kind: 'onlogon'; mode?: Mode }

interface RunInfo {
  id: string
  mode: Mode
  complete: boolean
  startedAt: number
  finishedAt: number
  base: string | null
  files: number
  totalBytes: number
  stored: number
  storedBytes: number
  errors: number
  problem: string | null
}

interface ImageSpec {
  disk: number
  partition: number | null
  uniqueId: string
  description: string
}

interface BackupSet {
  id: string
  name: string
  kind?: 'image'
  image?: ImageSpec
  sources: string[]
  destination: string
  mode: Mode
  compression: boolean
  encryption: boolean
  excludes: string[]
  retention: number
  schedule: Schedule | null
}

type SetRow = BackupSet & { lastRun: RunInfo | null; problem: string | null; busy: string | null }

interface ProgressEvent {
  setId: string
  op: string
  phase: string
  done: number
  total: number
  bytes: number
  current?: string
}

interface RunResult {
  runId: string
  mode: Mode
  files: number
  totalBytes: number
  stored: number
  storedBytes: number
  errors: { path: string; error: string }[]
  skipped: { path: string; reason: string }[]
  notes: string[]
}

interface ImageRunResult extends RunResult {
  kind: 'image'
  size: number
  zeroBlocks: number
  reusedBlocks: number
}

interface ImageVerifyResult {
  runs: string[]
  deep: boolean
  packs: number
  blocks: number
  damaged: { run: string; block: number | null; pack: string; problem: string }[]
  unreadable: { run: string; problem: string }[]
}

interface ImageExportResult {
  path: string
  size: number
  sha256: string
  verified: boolean
}

/** The parts of Clone & Migrate's plan and job status this view shows. */
interface ClonePlan {
  sourceTitle: string
  targetTitle: string
  erase: { title: string; items: string[] } | null
  copy: string[]
  warnings: string[]
  blockers: string[]
  confirmText: string | null
  planId: string
}

interface CloneStatus {
  jobId: number
  state: 'starting' | 'running' | 'done' | 'failed' | 'cancelled'
  phase: string
  done: number
  total: number
  error: string | null
  log: string[]
  result: { imageCheck: string | null; verify: { mismatches: unknown[] } | null } | null
}

interface RestoreResult {
  restored: number
  skipped: number
  renamed: number
  bytes: number
  failed: { path: string; error: string }[]
  folder: string | null
}

interface VerifyResult {
  runId: string
  checked: number
  deep: boolean
  damaged: { path: string; run: string; blob: string; problem: string }[]
}

const MODE_LABEL: Record<Mode, string> = { full: 'Full', incremental: 'Incremental', differential: 'Differential' }
const MODE_HINT: Record<Mode, string> = {
  full: 'Copies every file.',
  incremental: 'Copies files changed since the last backup of any kind. Smallest and fastest.',
  differential: 'Copies files changed since the last full backup. Restores need only two runs.'
}
const IMAGE_HINT: Record<Mode, string> = {
  full: 'Stores every block of the disk or partition (empty, all-zero blocks take no space).',
  incremental: 'Stores blocks changed since the last backup of any kind. The whole disk is still read to find them.',
  differential: 'Stores blocks changed since the last full backup. The whole disk is still read to find them.'
}
const DAYS: Weekday[] = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']

function modeHint(s: Pick<BackupSet, 'kind'>, m: Mode): string {
  return s.kind === 'image' ? IMAGE_HINT[m] : MODE_HINT[m]
}

function diskText(d: WinDisk): string {
  return `Disk ${d.number}: ${d.name} (${formatBytes(d.size)}, ${d.partitionStyle})${d.isSystem || d.isBoot ? ' · Windows disk' : ''}`
}

function scheduleText(s: Schedule | null): string {
  if (!s) return 'Not scheduled'
  const mode = s.mode ? ` (${MODE_LABEL[s.mode].toLowerCase()})` : ''
  if (s.kind === 'daily') return `Daily at ${s.time}${mode}`
  if (s.kind === 'weekly') return `Weekly ${s.days.join(', ')} at ${s.time}${mode}`
  return `When you sign in${mode}`
}

function modeSelect(value: Mode, withDefault = false): HTMLSelectElement {
  const s = el('select', {})
  if (withDefault) s.append(el('option', { value: '', text: "Set's default mode" }))
  for (const m of Object.keys(MODE_LABEL) as Mode[]) s.append(el('option', { value: m, text: MODE_LABEL[m], selected: m === value }))
  return s
}

/** replaceChildren that skips null/false, so optional parts can be written inline. */
function fill(parent: Element, ...children: (Node | string | null | undefined | false)[]): void {
  parent.replaceChildren(...children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false))
}

function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return el('label', { class: 'field' }, el('span', { text: label }), control, hint ? el('small', { class: 'hint', text: hint }) : null)
}

function btn(text: string, cls: string, onClick: () => void | Promise<void>): HTMLButtonElement {
  const b = el('button', { class: `btn ${cls}`.trim(), text })
  b.addEventListener('click', async () => {
    b.disabled = true
    try {
      await onClick()
    } catch (e) {
      toast(errorText(e), 'error')
    } finally {
      b.disabled = false
    }
  })
  return b
}

class BackupView {
  readonly root = el('section', { class: 'module-page backup' })
  private progress: ((p: ProgressEvent) => void) | null = null
  private cloneProgress: ((s: CloneStatus) => void) | null = null

  constructor() {
    onEvent<ProgressEvent>('backup-progress', (p) => this.progress?.(p))
    onEvent<CloneStatus>('clone-progress', (s) => this.cloneProgress?.(s))
    void this.showList()
  }

  private head(title: string, lead: string, back?: () => void): HTMLElement {
    return el(
      'header',
      { class: 'page-head' },
      back ? btn('← Back', 'ghost small', back) : null,
      el('h1', { text: title }),
      el('p', { class: 'lead', text: lead })
    )
  }

  // ------------------------------------------------------------------ set list

  private async showList(): Promise<void> {
    this.progress = null
    const list = el('div', { class: 'bk-list' }, el('div', { class: 'hint', text: 'Loading backup sets…' }))
    fill(this.root, 
      this.head('Backup & Restore', 'Back up folders with versions. Every run can be restored on its own, and nothing leaves this PC.'),
      el('div', { class: 'row' }, btn('New backup set', 'primary', () => this.showEdit(null))),
      list
    )
    let sets: SetRow[]
    try {
      sets = await invoke<SetRow[]>('backup:list-sets')
    } catch (e) {
      fill(list, el('div', { class: 'error-box', text: errorText(e) }))
      return
    }
    if (!sets.length) {
      fill(list, el('div', { class: 'info-box', text: 'No backup sets yet. Create one to choose what to back up and where.' }))
      return
    }
    fill(list, ...sets.map((s) => this.setCard(s)))
  }

  private setCard(s: SetRow): HTMLElement {
    const mode = modeSelect(s.mode)
    const image = s.kind === 'image'
    const last = !s.lastRun
      ? 'Never backed up'
      : image
        ? `Last backup ${formatDate(s.lastRun.finishedAt)} · ${MODE_LABEL[s.lastRun.mode]} · ${formatBytes(s.lastRun.totalBytes)} image, ${formatBytes(s.lastRun.storedBytes)} stored`
        : `Last backup ${formatDate(s.lastRun.finishedAt)} · ${MODE_LABEL[s.lastRun.mode]} · ${s.lastRun.files} files, ${formatBytes(s.lastRun.totalBytes)}${s.lastRun.errors ? ` · ${s.lastRun.errors} errors` : ''}`
    return el(
      'div',
      { class: 'card bk-set' },
      el(
        'div',
        { class: 'bk-set-head' },
        el('strong', { text: s.name }),
        image ? el('span', { class: 'badge', text: 'Disk image' }) : null,
        s.encryption ? el('span', { class: 'badge', text: 'Encrypted' }) : null,
        s.compression ? el('span', { class: 'badge', text: 'Compressed' }) : null,
        s.busy ? el('span', { class: 'badge warn', text: s.busy }) : null
      ),
      el('div', { class: 'bk-meta', text: image ? `${s.image?.description ?? 'Disk image'} → ${s.destination}` : `${s.sources.length} folder${s.sources.length === 1 ? '' : 's'} → ${s.destination}` }),
      el('div', { class: 'bk-meta', text: `${scheduleText(s.schedule)} · ${s.retention ? `keeps last ${s.retention} full backups` : 'keeps every backup'}` }),
      el('div', { class: 'bk-meta', text: last }),
      s.problem ? el('div', { class: 'warn-box', text: s.problem }) : null,
      el(
        'div',
        { class: 'row bk-actions' },
        mode,
        btn('Run now', 'primary small', () => this.showRun(s, mode.value as Mode)),
        btn('History & restore', 'small', () => this.showHistory(s)),
        btn('Edit', 'ghost small', () => this.showEdit(s)),
        btn('Delete', 'ghost small', async () => {
          if (!confirm(`Delete the set "${s.name}"?\n\nOnly the settings are removed. Existing backups in ${s.destination} are kept.`)) return
          await invoke('backup:delete-set', s.id)
          toast(`Removed "${s.name}". Its backups are still in ${s.destination}.`)
          await this.showList()
        })
      )
    )
  }

  // ------------------------------------------------------------------ create / edit

  private showEdit(existing: BackupSet | null): void {
    this.progress = null
    const sources = [...(existing?.sources ?? [])]
    const name = el('input', { type: 'text', value: existing?.name ?? '', placeholder: 'Documents and photos' })
    const dest = el('input', { type: 'text', value: existing?.destination ?? '', placeholder: 'Click Browse… to choose', readonly: true })
    const mode = modeSelect(existing?.mode ?? 'incremental')
    // What the set backs up; fixed once the set exists.
    const what = el('select', { disabled: !!existing })
    what.append(el('option', { value: 'files', text: 'Folders (file backup)', selected: existing?.kind !== 'image' }))
    what.append(el('option', { value: 'image', text: 'A disk or partition (disk image)', selected: existing?.kind === 'image' }))
    const kindOf = () => (what.value === 'image' ? ({ kind: 'image' } as const) : {})
    const modeHintEl = el('small', { class: 'hint', text: modeHint(kindOf(), mode.value as Mode) })
    mode.addEventListener('change', () => (modeHintEl.textContent = modeHint(kindOf(), mode.value as Mode)))
    const diskSel = el('select', {})
    const partSel = el('select', {})
    let disks: WinDisk[] = []
    const renderParts = () => {
      const d = disks.find((x) => String(x.number) === diskSel.value)
      fill(partSel, el('option', { value: '', text: 'The whole disk' }), ...(d?.partitions ?? []).map((p) =>
        el('option', { value: String(p.number), text: `Partition ${p.number}${p.letter ? ` · ${p.letter}:` : ''}${p.label ? ` "${p.label}"` : ''} · ${p.fileSystem ?? p.type ?? 'unknown'} · ${formatBytes(p.size)}` })
      ))
    }
    diskSel.addEventListener('change', renderParts)
    const loadDisks = async () => {
      fill(diskSel, el('option', { value: '', text: 'Reading the disk list…' }))
      disks = await invoke<WinDisk[]>('backup:disks')
      fill(diskSel, el('option', { value: '', text: 'Choose a disk' }), ...disks.map((d) => el('option', { value: String(d.number), text: diskText(d) })))
      renderParts()
    }
    const imageCard = el(
      'div',
      { class: 'card' },
      el('h2', { text: 'Disk or partition to image' }),
      existing?.image
        ? el('p', { text: `${existing.image.description} (fixed when the set was created)` })
        : el('div', {}, field('Disk', diskSel), field('Partition', partSel)),
      el('p', {
        class: 'hint',
        text: 'Every block is read and checked (SHA-256); only blocks that changed are stored, and empty all-zero blocks take no space. On the Windows disk, Windows volumes are read from a shadow copy so files stay consistent. Reading a disk needs administrator rights, so Windows asks for permission on every run, scheduled runs too. Keep the destination on another disk.'
      })
    )
    const compression = el('input', { type: 'checkbox', checked: existing?.compression ?? true })
    const encryption = el('input', { type: 'checkbox', checked: existing?.encryption ?? false, disabled: !!existing })
    const pw = el('input', { type: 'password', autocomplete: 'new-password' })
    const pw2 = el('input', { type: 'password', autocomplete: 'new-password' })
    const excludes = el('textarea', { rows: 4, placeholder: '*.tmp\nnode_modules\nCache/**' })
    excludes.value = (existing?.excludes ?? ['*.tmp', 'Thumbs.db', 'desktop.ini']).join('\n')
    const retention = el('input', { type: 'number', min: 0, max: 1000, value: existing?.retention ?? 3 })

    const sched = existing?.schedule ?? null
    const kind = el('select', {})
    for (const [v, t] of [['none', 'No schedule'], ['daily', 'Daily'], ['weekly', 'Weekly'], ['onlogon', 'When I sign in to Windows']] as const)
      kind.append(el('option', { value: v, text: t, selected: (sched?.kind ?? 'none') === v }))
    const time = el('input', { type: 'time', value: sched && sched.kind !== 'onlogon' ? sched.time : '20:00' })
    const dayBoxes = DAYS.map((d) => {
      const c = el('input', { type: 'checkbox', checked: sched?.kind === 'weekly' ? sched.days.includes(d) : d === 'FRI' })
      return { d, c, label: el('label', { class: 'bk-day' }, c, el('span', { text: d })) }
    })
    const schedMode = modeSelect((sched?.mode ?? '') as Mode, true)
    if (!sched?.mode) schedMode.value = ''
    const timeField = field('Time', time)
    const daysField = field('Days', el('div', { class: 'bk-days' }, ...dayBoxes.map((x) => x.label)))
    const schedModeField = field('Scheduled runs use', schedMode)
    const syncSched = () => {
      timeField.hidden = kind.value === 'none' || kind.value === 'onlogon'
      daysField.hidden = kind.value !== 'weekly'
      schedModeField.hidden = kind.value === 'none'
    }
    kind.addEventListener('change', syncSched)
    syncSched()

    const srcList = el('div', { class: 'bk-sources' })
    const renderSources = () =>
      fill(srcList, 
        ...(sources.length
          ? sources.map((s, i) =>
              el(
                'div',
                { class: 'bk-source' },
                el('span', { text: s }),
                btn('Remove', 'ghost small', () => {
                  sources.splice(i, 1)
                  renderSources()
                })
              )
            )
          : [el('div', { class: 'hint', text: 'No folders yet.' })])
      )
    renderSources()

    const pwHint = existing?.encryption
      ? 'Needed only to save a schedule: DriveKit then keeps an encrypted key (Windows DPAPI, your account only) so scheduled runs work. The password itself is never stored.'
      : 'Encrypts the contents of every file and the list of file and folder names, sizes and dates (AES-256-GCM). Not hidden: the set name, when each run happened, file counts, total size and the size of each stored file. There is no way to recover backups if you forget the password. The password is never stored.'
    const pwBlock = el(
      'div',
      { class: 'bk-pw' },
      field('Password', pw, pwHint),
      existing ? null : field('Confirm password', pw2)
    )
    const syncPw = () => (pwBlock.hidden = !encryption.checked)
    encryption.addEventListener('change', syncPw)
    syncPw()

    const save = btn(existing ? 'Save changes' : 'Create set', 'primary', async () => {
      const isImage = what.value === 'image'
      if (isImage && !existing && !diskSel.value) throw new Error('Choose the disk to image')
      if (encryption.checked && !existing) {
        if (pw.value.length < 8) throw new Error('Use a password of at least 8 characters')
        if (pw.value !== pw2.value) throw new Error('The two passwords do not match')
      }
      let schedule: Schedule | null = null
      const sm = schedMode.value ? { mode: schedMode.value as Mode } : {}
      if (kind.value === 'daily') schedule = { kind: 'daily', time: time.value, ...sm }
      else if (kind.value === 'weekly') schedule = { kind: 'weekly', time: time.value, days: dayBoxes.filter((x) => x.c.checked).map((x) => x.d), ...sm }
      else if (kind.value === 'onlogon') schedule = { kind: 'onlogon', ...sm }
      const set = {
        ...(existing ? { id: existing.id } : {}),
        name: name.value,
        // The main process looks up the disk's ID and description itself.
        ...(isImage ? { kind: 'image', image: { disk: Number(diskSel.value), partition: partSel.value ? Number(partSel.value) : null } } : {}),
        sources: isImage ? [] : sources,
        destination: dest.value.trim(),
        mode: mode.value as Mode,
        compression: compression.checked,
        encryption: encryption.checked,
        excludes: isImage ? [] : excludes.value.split(/\r?\n/),
        retention: Number(retention.value),
        schedule
      }
      await invoke('backup:save-set', set, encryption.checked && pw.value ? pw.value : undefined)
      toast(existing ? 'Saved' : 'Backup set created')
      await this.showList()
    })

    const folderBlock = el(
      'div',
      {},
      el('div', { class: 'field' }, el('span', { text: 'Folders to back up' }), srcList),
      el(
        'div',
        { class: 'row' },
        btn('Add folders…', 'small', async () => {
          const picked = await invoke<string[]>('backup:pick-folders', { multi: true, title: 'Choose folders to back up' })
          for (const p of picked) if (!sources.some((s) => s.toLowerCase() === p.toLowerCase())) sources.push(p)
          renderSources()
        })
      )
    )
    const excludesField = field('Exclude (one pattern per line)', excludes, '"*.tmp" or "node_modules" match any file or folder name; "Cache/**" matches a path inside a source folder.')
    const syncKind = () => {
      const img = what.value === 'image'
      folderBlock.hidden = img
      excludesField.hidden = img
      imageCard.hidden = !img
      modeHintEl.textContent = modeHint(kindOf(), mode.value as Mode)
      if (img && !existing && !disks.length) loadDisks().catch((e) => toast(errorText(e), 'error'))
    }
    what.addEventListener('change', syncKind)
    syncKind()

    fill(this.root,
      this.head(existing ? `Edit "${existing.name}"` : 'New backup set', 'Choose what to back up, where to keep it, and how.', () => this.showList()),
      el(
        'div',
        { class: 'card' },
        el('h2', { text: 'What and where' }),
        field('Name', name),
        field('Back up', what),
        folderBlock,
        field('Destination folder', el('div', { class: 'row' }, dest, btn('Browse…', 'small', async () => {
          const [p] = await invoke<string[]>('backup:pick-folders', { title: 'Choose where to keep backups' })
          if (p) dest.value = p
        })), 'Best on a different drive (external disk or NAS), so a failing disk does not take the backups with it.')
      ),
      imageCard,
      el(
        'div',
        { class: 'card' },
        el('h2', { text: 'How' }),
        field('Default mode', mode),
        modeHintEl,
        el('label', { class: 'option-inline' }, compression, el('span', { text: 'Compress files (gzip)' })),
        el('label', { class: 'option-inline' }, encryption, el('span', { text: existing ? 'Encrypted (fixed when the set was created)' : 'Encrypt with a password' })),
        pwBlock,
        excludesField,
        field('Keep the last N full backups', retention, 'Older runs are removed after each backup, except data a kept run still needs. 0 keeps everything.')
      ),
      el(
        'div',
        { class: 'card' },
        el('h2', { text: 'Schedule' }),
        el('p', { class: 'hint', text: 'Uses Windows Task Scheduler for your account only, without administrator rights. Runs while you are signed in.' }),
        field('Run', kind),
        timeField,
        daysField,
        schedModeField
      ),
      el('div', { class: 'actions' }, save, btn('Cancel', 'ghost', () => this.showList()))
    )
  }

  // ------------------------------------------------------------------ run

  private showRun(s: BackupSet, mode: Mode): void {
    const pw = el('input', { type: 'password', autocomplete: 'current-password' })
    const area = el('div', {})
    const start = async () => {
      const bar = el('div', { class: 'bar-fill' })
      const status = el('div', { class: 'status-text', text: 'Starting…' })
      const current = el('div', { class: 'hint bk-current' })
      const cancel = btn('Cancel', 'ghost small', async () => {
        await invoke('backup:cancel', s.id)
      })
      fill(area, el('div', { class: 'card' }, el('div', { class: 'bar' }, bar), el('div', { class: 'row' }, status, cancel), current))
      this.progress = (p) => {
        if (p.setId !== s.id || p.phase === 'idle') return
        bar.style.width = p.total ? `${Math.round((p.done / p.total) * 100)}%` : '0'
        status.textContent =
          p.phase === 'scanning'
            ? 'Looking for files…'
            : s.kind === 'image' && p.phase === 'backing up'
              ? `Imaging: ${formatBytes(p.done)} of ${formatBytes(p.total)}`
              : `${p.phase[0]!.toUpperCase()}${p.phase.slice(1)}: ${p.done} of ${p.total} files (${formatBytes(p.bytes)})`
        current.textContent = p.current ?? ''
      }
      try {
        const { result, prune } = await invoke<{ result: RunResult; prune: { deletedRuns: string[] } | null }>('backup:run', s.id, mode, s.encryption ? pw.value : undefined)
        this.progress = null
        fill(area, this.runSummary(result, prune?.deletedRuns.length ?? 0))
      } catch (e) {
        this.progress = null
        fill(area, el('div', { class: 'error-box', text: errorText(e) }), el('div', { class: 'actions' }, btn('Try again', '', start)))
      }
    }
    fill(this.root, 
      this.head(`Back up "${s.name}"`, `${MODE_LABEL[mode]} backup. ${modeHint(s, mode)}${s.kind === 'image' ? ' Windows asks for administrator permission to read the disk.' : ''}`, () => this.showList()),
      area,
      el('div', { class: 'actions' }, btn('History & restore', 'ghost', () => this.showHistory(s)))
    )
    if (s.encryption) {
      fill(area, el('div', { class: 'card' }, field('Password', pw), el('div', { class: 'actions' }, btn('Start backup', 'primary', start))))
      pw.focus()
    } else void start()
  }

  private runSummary(r: RunResult, pruned: number): HTMLElement {
    if ((r as ImageRunResult).kind === 'image') {
      const i = r as ImageRunResult
      return el(
        'div',
        {},
        el('div', {
          class: 'ok-box',
          text: `${MODE_LABEL[i.mode]} image backup finished: ${formatBytes(i.size)} read, ${i.stored} changed blocks stored (${formatBytes(i.storedBytes)}), ${i.reusedBlocks} unchanged, ${i.zeroBlocks} empty.${pruned ? ` Removed ${pruned} old run${pruned === 1 ? '' : 's'}.` : ''}`
        }),
        ...i.notes.map((n) => el('div', { class: 'info-box', text: n }))
      )
    }
    return el(
      'div',
      {},
      el(
        'div',
        { class: r.errors.length ? 'warn-box' : 'ok-box', text: `${MODE_LABEL[r.mode]} backup finished: ${r.files} files (${formatBytes(r.totalBytes)}), ${r.stored} stored in this run (${formatBytes(r.storedBytes)}).${pruned ? ` Removed ${pruned} old run${pruned === 1 ? '' : 's'}.` : ''}` }
      ),
      ...r.notes.map((n) => el('div', { class: 'info-box', text: n })),
      r.errors.length ? this.problemList(`${r.errors.length} files could not be backed up`, r.errors.map((e) => `${e.path}: ${e.error}`)) : null,
      r.skipped.length ? this.problemList(`${r.skipped.length} items skipped`, r.skipped.map((e) => `${e.path}: ${e.reason}`)) : null
    )
  }

  private problemList(title: string, lines: string[]): HTMLElement {
    return el('details', { class: 'card bk-problems' }, el('summary', { text: title }), el('ul', {}, ...lines.slice(0, 500).map((l) => el('li', { text: l }))), lines.length > 500 ? el('div', { class: 'hint', text: `…and ${lines.length - 500} more` }) : null)
  }

  // ------------------------------------------------------------------ history

  /** Encrypted sets need the password: pruning authenticates the manifests before deleting anything. */
  private async prune(s: BackupSet, out: HTMLElement, password?: string): Promise<void> {
    if (s.encryption && password === undefined) {
      const input = el('input', { type: 'password', placeholder: 'Password of this backup set' })
      const go = el('button', { class: 'btn small', text: 'Prune' })
      go.addEventListener('click', () => void this.prune(s, out, input.value))
      input.addEventListener('keydown', (e) => e.key === 'Enter' && go.click())
      fill(out, el('label', { class: 'field' }, 'Password (needed to check the backups before deleting old ones)', input), go)
      input.focus()
      return
    }
    try {
      const r = await invoke<{ deletedRuns: string[]; removedIncomplete: string[] }>('backup:prune', s.id, password)
      toast(`Removed ${r.deletedRuns.length} old runs and ${r.removedIncomplete.length} unfinished ones`)
      await this.showHistory(s)
    } catch (e) {
      fill(out, el('div', { class: 'error-box', text: errorText(e) }))
    }
  }

  private async showHistory(s: BackupSet): Promise<void> {
    this.progress = null
    const body = el('div', {}, el('div', { class: 'hint', text: 'Loading runs…' }))
    const result = el('div', {})
    fill(this.root, 
      this.head(`History of "${s.name}"`, `Backups in ${s.destination}`, () => this.showList()),
      el(
        'div',
        { class: 'row' },
        btn('Run now', 'primary small', () => this.showRun(s, s.mode)),
        s.retention > 0
          ? btn(`Prune (keep last ${s.retention} full)`, 'small', () => this.prune(s, result))
          : null,
        s.kind === 'image' ? btn('Verify set', 'small', () => this.verifyImage(s, null, result)) : null
      ),
      result,
      body
    )
    let runs: RunInfo[]
    try {
      runs = await invoke<RunInfo[]>('backup:list-runs', s.id)
    } catch (e) {
      fill(body, el('div', { class: 'error-box', text: errorText(e) }))
      return
    }
    if (!runs.length) {
      fill(body, el('div', { class: 'info-box', text: 'No backups yet.' }))
      return
    }
    if (s.kind === 'image') {
      const imageRows = runs.map((r) =>
        el(
          'tr',
          {},
          el('td', { text: r.complete ? formatDate(r.startedAt) : r.id }),
          el('td', { text: MODE_LABEL[r.mode] }),
          el('td', { text: r.complete ? formatBytes(r.totalBytes) : '' }),
          el('td', { text: r.complete ? `${r.stored} blocks (${formatBytes(r.storedBytes)})` : '' }),
          el('td', { class: r.problem ? 'warn' : '', text: r.complete ? 'Complete' : r.problem ? `Damaged: ${r.problem}` : 'Unfinished' }),
          el(
            'td',
            { class: 'bk-row-actions' },
            r.complete ? btn('Restore…', 'small', () => this.showImageRestore(s, r)) : null,
            r.complete ? btn('Verify', 'ghost small', () => this.verifyImage(s, r, result)) : null
          )
        )
      )
      fill(body,
        el(
          'table',
          { class: 'grid' },
          el('thead', {}, el('tr', {}, ...['Started', 'Mode', 'Image size', 'Stored in this run', 'State', ''].map((h) => el('th', { text: h })))),
          el('tbody', {}, ...imageRows)
        ),
        runs.some((r) => !r.complete && !r.problem) ? el('p', { class: 'hint', text: 'Unfinished runs were interrupted. They are ignored and removed by the next prune.' }) : null
      )
      return
    }
    const rows = runs.map((r) =>
      el(
        'tr',
        {},
        el('td', { text: r.complete ? formatDate(r.startedAt) : r.id }),
        el('td', { text: MODE_LABEL[r.mode] }),
        el('td', { text: r.complete ? String(r.files) : '' }),
        el('td', { text: r.complete ? formatBytes(r.totalBytes) : '' }),
        el('td', { text: r.complete ? `${r.stored} (${formatBytes(r.storedBytes)})` : '' }),
        el('td', { class: r.errors || r.problem ? 'warn' : '', text: r.complete ? String(r.errors) : r.problem ? `Damaged: ${r.problem}` : 'Unfinished' }),
        el(
          'td',
          { class: 'bk-row-actions' },
          r.complete ? btn('Restore…', 'small', () => this.showRestore(s, r)) : null,
          r.complete ? btn('Verify', 'ghost small', () => this.verify(s, r, result)) : null
        )
      )
    )
    fill(body, 
      el(
        'table',
        { class: 'grid' },
        el('thead', {}, el('tr', {}, ...['Started', 'Mode', 'Files', 'Size', 'Stored in this run', 'Errors', ''].map((h) => el('th', { text: h })))),
        el('tbody', {}, ...rows)
      ),
      runs.some((r) => !r.complete && !r.problem) ? el('p', { class: 'hint', text: 'Unfinished runs were interrupted. They are ignored and removed by the next prune.' }) : null,
      runs.some((r) => r.problem) ? el('p', { class: 'hint', text: 'Damaged runs have a backup record that cannot be read. They cannot be restored; new backups use the newest readable run instead.' }) : null
    )
  }

  private async verify(s: BackupSet, r: RunInfo, out: HTMLElement, password?: string): Promise<void> {
    // Electron has no window.prompt(), so encrypted sets ask for the password inline first.
    if (s.encryption && password === undefined) {
      const input = el('input', { type: 'password', placeholder: 'Leave empty to check only the stored bytes' })
      const go = el('button', { class: 'btn small', text: 'Check' })
      go.addEventListener('click', () => void this.verify(s, r, out, input.value))
      input.addEventListener('keydown', (e) => e.key === 'Enter' && go.click())
      fill(out, el('label', { class: 'field' }, 'Password for a full check', input), go)
      input.focus()
      return
    }
    if (password === '') password = undefined
    const status = el('div', { class: 'info-box', text: 'Verifying…' })
    fill(out, status)
    this.progress = (p) => {
      if (p.setId === s.id && p.phase === 'verifying') status.textContent = `Verifying ${p.done} of ${p.total} files…`
    }
    try {
      const v = await invoke<VerifyResult>('backup:verify', s.id, r.id, password)
      const depth = v.deep ? 'Content checked against the original checksums.' : 'Only stored bytes were checked (no password given), so problems are listed by stored file, not by name.'
      fill(out, 
        v.damaged.length
          ? el('div', { class: 'error-box', text: `${v.damaged.length} damaged files in the run from ${formatDate(r.startedAt)}. ${depth}` })
          : el('div', { class: 'ok-box', text: `All ${v.checked} stored files are intact. ${depth}` }),
        v.damaged.length ? this.problemList('Damaged files', v.damaged.map((d) => `${d.path}: ${d.problem}`)) : null
      )
    } catch (e) {
      fill(out, el('div', { class: 'error-box', text: errorText(e) }))
    } finally {
      this.progress = null
    }
  }

  /** Verifies one run of a disk image set, or (r null) every run. */
  private async verifyImage(s: BackupSet, r: RunInfo | null, out: HTMLElement, password?: string): Promise<void> {
    if (s.encryption && password === undefined) {
      const input = el('input', { type: 'password', placeholder: 'Leave empty to check only the stored bytes' })
      const go = el('button', { class: 'btn small', text: 'Check' })
      go.addEventListener('click', () => void this.verifyImage(s, r, out, input.value))
      input.addEventListener('keydown', (e) => e.key === 'Enter' && go.click())
      fill(out, el('label', { class: 'field' }, 'Password for a full check (every block decoded)', input), go)
      input.focus()
      return
    }
    if (password === '') password = undefined
    const status = el('div', { class: 'info-box', text: 'Verifying…' })
    fill(out, status)
    this.progress = (p) => {
      if (p.setId === s.id && p.phase === 'verifying') status.textContent = `Verifying ${p.done} of ${p.total} stored items…`
    }
    try {
      const v = r ? await invoke<ImageVerifyResult>('backup:verify', s.id, r.id, password) : await invoke<ImageVerifyResult>('backup:verify-set', s.id, password)
      const what = r ? `the run from ${formatDate(r.startedAt)}` : `${v.runs.length} run${v.runs.length === 1 ? '' : 's'}`
      const depth = v.deep ? `${v.blocks} stored blocks were decoded and checked against their SHA-256.` : 'Only the stored bytes were checked (no password given).'
      const lines = [
        ...v.unreadable.map((u) => `${u.run}: backup record unreadable: ${u.problem}`),
        ...v.damaged.map((d) => `${d.run}: ${d.block === null ? `pack ${d.pack}` : `block ${d.block}`}: ${d.problem}`)
      ]
      fill(out,
        lines.length
          ? el('div', { class: 'error-box', text: `Problems found in ${what}. ${depth} Runs listed here cannot be restored reliably.` })
          : el('div', { class: 'ok-box', text: `${v.packs} pack files of ${what} are intact. ${depth}` }),
        lines.length ? this.problemList(`${lines.length} problems`, lines) : null
      )
    } catch (e) {
      fill(out, el('div', { class: 'error-box', text: errorText(e) }))
    } finally {
      this.progress = null
    }
  }

  private showImageRestore(s: BackupSet, r: RunInfo): void {
    this.progress = null
    this.cloneProgress = null
    const pw = el('input', { type: 'password', autocomplete: 'current-password' })
    const path = el('input', { type: 'text', readonly: true, placeholder: 'Click Choose… to pick where to save the .img file' })
    const exportArea = el('div', {})
    const diskArea = el('div', {}, el('p', { class: 'hint', text: 'Rebuild the image file first.' }))
    const rebuild = btn('Rebuild image', 'primary', async () => {
      if (!path.value) throw new Error('Choose where to save the image file first')
      const bar = el('div', { class: 'bar-fill' })
      const status = el('div', { class: 'status-text', text: 'Rebuilding…' })
      fill(exportArea, el('div', { class: 'card' }, el('div', { class: 'bar' }, bar), el('div', { class: 'row' }, status, btn('Cancel', 'ghost small', async () => void (await invoke('backup:cancel', s.id))))))
      this.progress = (p) => {
        if (p.setId !== s.id || (p.phase !== 'restoring' && p.phase !== 'verifying')) return
        bar.style.width = p.total ? `${Math.round((p.done / p.total) * 100)}%` : '0'
        status.textContent = `${p.phase === 'verifying' ? 'Reading back and checking' : 'Rebuilding'}: ${formatBytes(p.done)} of ${formatBytes(p.total)}`
      }
      try {
        const res = await invoke<ImageExportResult>('backup:image-export', s.id, r.id, path.value, s.encryption ? pw.value : undefined)
        fill(exportArea,
          el('div', { class: 'ok-box', text: `Rebuilt ${formatBytes(res.size)} into ${res.path}. It matches the SHA-256 recorded at backup time and was read back and checked.` }),
          el('div', { class: 'actions' }, btn('Open folder', 'small', async () => void (await invoke('backup:open-folder', res.path.replace(/[\\/][^\\/]*$/, '')))))
        )
        await this.diskTarget(s, res, diskArea)
      } catch (e) {
        fill(exportArea, el('div', { class: 'error-box', text: errorText(e) }))
      } finally {
        this.progress = null
      }
    })
    fill(this.root,
      this.head(`Restore the image from ${formatDate(r.startedAt)}`, `${MODE_LABEL[r.mode]} run of "${s.name}": ${formatBytes(r.totalBytes)} of ${s.image?.description ?? 'a disk'}. The whole image is restored, exactly as it was then.`, () =>
        this.showHistory(s)
      ),
      el(
        'div',
        { class: 'card' },
        el('h2', { text: '1. Rebuild the image file' }),
        el('p', { class: 'hint', text: `DriveKit rebuilds the complete image of this run as an .img file (${formatBytes(r.totalBytes)} of free space needed), checks it against the SHA-256 recorded at backup time and reads it back. Keep it on a different disk than the one you restore onto.` }),
        el('div', { class: 'row' }, path, btn('Choose…', 'small', async () => {
          const res = await invoke<{ path: string; overwrite: boolean } | null>('backup:pick-image-file', `image-${r.id}.img`)
          if (res) path.value = res.path
        })),
        s.encryption ? field('Password', pw) : null,
        el('div', { class: 'actions' }, rebuild),
        exportArea
      ),
      el(
        'div',
        { class: 'card' },
        el('h2', { text: '2. Write it to a disk or partition (optional)' }),
        el('p', { class: 'hint', text: 'Uses Clone & Migrate\'s "Restore image" path: a plan that lists exactly what is erased, your typed confirmation and a Windows confirmation, the administrator writer, and a read-back check of every chunk. DriveKit never writes to the disk Windows runs from.' }),
        diskArea
      )
    )
  }

  /** Lets the user pick a target and hands the rebuilt image to Clone & Migrate's plan/confirm/write path. */
  private async diskTarget(s: BackupSet, img: ImageExportResult, area: HTMLElement): Promise<void> {
    const partitionImage = s.image?.partition !== null && s.image?.partition !== undefined
    fill(area, el('p', { class: 'hint', text: 'Reading the disk list…' }))
    const disks = await invoke<WinDisk[]>('clone:disks')
    const diskSel = el('select', {})
    const partSel = el('select', {})
    fill(diskSel, el('option', { value: '', text: 'Choose the target disk' }), ...disks.map((d) => el('option', { value: String(d.number), text: diskText(d), disabled: d.isSystem || d.isBoot })))
    const renderParts = () => {
      const d = disks.find((x) => String(x.number) === diskSel.value)
      fill(partSel, el('option', { value: '', text: 'Choose the target partition' }), ...(d?.partitions ?? []).map((p) =>
        el('option', { value: String(p.number), text: `Partition ${p.number}${p.letter ? ` · ${p.letter}:` : ''} · ${p.fileSystem ?? p.type ?? 'unknown'} · ${formatBytes(p.size)}` })
      ))
    }
    diskSel.addEventListener('change', renderParts)
    renderParts()
    const planArea = el('div', {})
    const review = btn('Review the plan', '', async () => {
      if (!diskSel.value) throw new Error('Choose the target disk')
      if (partitionImage && !partSel.value) throw new Error('Choose the target partition')
      const req = {
        // A partition image goes into a partition; Clone checks the image against its .json description while writing.
        task: partitionImage ? 'clone-partition' : 'restore-image',
        source: { kind: 'image', path: img.path },
        target: partitionImage ? { kind: 'partition', disk: Number(diskSel.value), partition: Number(partSel.value) } : { kind: 'disk', disk: Number(diskSel.value) },
        mode: 'sector',
        verify: true
      }
      const plan = await invoke<ClonePlan>('clone:plan', req)
      this.renderClonePlan(req, plan, planArea)
    })
    fill(area, field('Target disk', diskSel), partitionImage ? field('Target partition', partSel) : null, el('div', { class: 'actions' }, review), planArea)
  }

  private renderClonePlan(req: object, plan: ClonePlan, area: HTMLElement): void {
    const typed = el('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: plan.confirmText ?? '' })
    const start = btn(plan.confirmText ? `Erase disk ${plan.confirmText} and write the image` : 'Write the image', 'primary', async () => {
      if (plan.blockers.length) throw new Error(plan.blockers[0]!)
      if (plan.confirmText !== null && typed.value.trim() !== plan.confirmText) throw new Error(`Type ${plan.confirmText} to confirm which disk is erased`)
      // planId ties the start to this exact plan; Clone re-plans and asks again in a Windows dialog.
      const { jobId } = await invoke<{ jobId: number }>('clone:start', req, typed.value, plan.planId)
      const bar = el('div', { class: 'bar-fill' })
      const status = el('div', { class: 'status-text', text: 'Starting the writer (Windows asks for administrator permission)…' })
      const log = el('ul', { class: 'bk-log' })
      fill(area, el('div', { class: 'card' }, el('div', { class: 'bar' }, bar), el('div', { class: 'row' }, status, btn('Cancel', 'ghost small', async () => void (await invoke('clone:cancel', jobId))))), log)
      this.cloneProgress = (st) => {
        if (st.jobId !== jobId) return
        bar.style.width = st.total ? `${Math.min(100, Math.round((st.done / st.total) * 100))}%` : '0'
        fill(log, ...st.log.slice(-8).map((l) => el('li', { class: 'hint', text: l })))
        if (st.state === 'starting' || st.state === 'running') {
          status.textContent = `${st.phase === 'verify' ? 'Reading back and checking' : st.phase === 'copy' ? 'Writing' : st.phase}: ${formatBytes(st.done)} of ${formatBytes(st.total)}`
          return
        }
        this.cloneProgress = null
        const box =
          st.state === 'done'
            ? el('div', { class: 'ok-box', text: `The image was written${st.result?.verify ? ', read back and checked' : ''}${st.result?.imageCheck === 'ok' ? '; it matched its SHA-256 while it was read' : ''}.` })
            : st.state === 'cancelled'
              ? el('div', { class: 'warn-box', text: 'Cancelled. If writing had started, the target is only partly written.' })
              : el('div', { class: 'error-box', text: st.error ?? 'Writing the image failed.' })
        fill(area, box, log)
      }
    })
    fill(area,
      el(
        'div',
        { class: 'card' },
        el('div', { class: 'bk-meta', text: `From: ${plan.sourceTitle}` }),
        el('div', { class: 'bk-meta', text: `To: ${plan.targetTitle}` }),
        el('ul', {}, ...plan.copy.map((c) => el('li', { text: c })))
      ),
      plan.erase ? el('div', { class: 'error-box' }, el('strong', { text: plan.erase.title }), plan.erase.items.length ? el('ul', {}, ...plan.erase.items.map((i) => el('li', { text: i }))) : null) : null,
      ...plan.blockers.map((b) => el('div', { class: 'error-box', text: b })),
      ...plan.warnings.map((w) => el('div', { class: 'warn-box', text: w })),
      plan.confirmText !== null && !plan.blockers.length ? field(`Type the target disk number (${plan.confirmText}) to confirm that everything listed in red is erased`, typed) : null,
      plan.blockers.length ? null : el('div', { class: 'actions' }, start)
    )
  }

  // ------------------------------------------------------------------ restore

  private showRestore(s: BackupSet, r: RunInfo): void {
    this.progress = null
    const toFolder = el('input', { type: 'radio', name: 'bk-target', checked: true })
    const toOriginal = el('input', { type: 'radio', name: 'bk-target' })
    const folder = el('input', { type: 'text', placeholder: 'Click Browse… to choose an empty folder', readonly: true })
    const conflict = el('select', {})
    for (const [v, t] of [['rename', 'Keep both (restored copy gets a new name)'], ['skip', 'Skip the file'], ['overwrite', 'Replace the existing file']] as const)
      conflict.append(el('option', { value: v, text: t }))
    const paths = el('textarea', { rows: 3, placeholder: 'Leave empty to restore everything. One file or folder per line, e.g. Documents/Taxes' })
    const pw = el('input', { type: 'password', autocomplete: 'current-password' })
    const search = el('input', { type: 'search', placeholder: 'Find files in this backup' })
    const found = el('div', { class: 'bk-files' })
    const area = el('div', {})

    const doSearch = async () => {
      // File names of an encrypted set are encrypted too, so searching needs the password.
      const res = await invoke<{ total: number; files: { path: string; size: number; mtime: number }[] }>('backup:list-files', s.id, r.id, search.value, 200, s.encryption ? pw.value : undefined)
      fill(found, 
        el('div', { class: 'hint', text: `${res.total} files${res.total > res.files.length ? ` (showing ${res.files.length})` : ''}. Click one to add it.` }),
        ...res.files.map((f) => {
          const row = el('button', { class: 'bk-file', type: 'button' }, el('span', { text: f.path }), el('span', { class: 'hint', text: `${formatBytes(f.size)} · ${formatDate(f.mtime)}` }))
          row.addEventListener('click', () => {
            const lines = paths.value.split(/\r?\n/).filter(Boolean)
            if (!lines.includes(f.path)) paths.value = [...lines, f.path].join('\n')
          })
          return row
        })
      )
    }
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') doSearch().catch((err) => toast(errorText(err), 'error'))
    })

    const go = btn('Restore', 'primary', async () => {
      const target = toOriginal.checked ? 'original' : folder.value.trim()
      if (!target) throw new Error('Choose a folder to restore into')
      if (toOriginal.checked && conflict.value === 'overwrite' && !confirm('Replace existing files in the original folders with the backed-up versions?')) return
      const bar = el('div', { class: 'bar-fill' })
      const status = el('div', { class: 'status-text', text: 'Restoring…' })
      fill(area, el('div', { class: 'card' }, el('div', { class: 'bar' }, bar), el('div', { class: 'row' }, status, btn('Cancel', 'ghost small', async () => void (await invoke('backup:cancel', s.id))))))
      this.progress = (p) => {
        if (p.setId !== s.id || p.phase !== 'restoring') return
        bar.style.width = p.total ? `${Math.round((p.done / p.total) * 100)}%` : '0'
        status.textContent = `Restoring ${p.done} of ${p.total} files (${formatBytes(p.bytes)})`
      }
      try {
        const res = await invoke<RestoreResult>('backup:restore', s.id, r.id, {
          target,
          conflict: conflict.value,
          paths: paths.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean),
          password: s.encryption ? pw.value : undefined
        })
        const parts = [`Restored ${res.restored + res.renamed} files (${formatBytes(res.bytes)})`]
        if (res.renamed) parts.push(`${res.renamed} under a new name because a file already existed`)
        if (res.skipped) parts.push(`${res.skipped} skipped because they already existed`)
        fill(area, 
          el('div', { class: res.failed.length ? 'warn-box' : 'ok-box', text: `${parts.join(', ')}.` }),
          res.failed.length ? this.problemList(`${res.failed.length} files could not be restored`, res.failed.map((f) => `${f.path}: ${f.error}`)) : null,
          res.folder ? el('div', { class: 'actions' }, btn('Open folder', 'small', async () => void (await invoke('backup:open-folder', res.folder)))) : null
        )
      } catch (e) {
        fill(area, el('div', { class: 'error-box', text: errorText(e) }))
      } finally {
        this.progress = null
      }
    })

    fill(this.root, 
      this.head(`Restore from ${formatDate(r.startedAt)}`, `${MODE_LABEL[r.mode]} run of "${s.name}": ${r.files} files, ${formatBytes(r.totalBytes)}. Files are restored as they were at that time.`, () =>
        this.showHistory(s)
      ),
      el(
        'div',
        { class: 'card' },
        el('h2', { text: 'Restore to' }),
        el(
          'label',
          { class: 'option-inline' },
          toFolder,
          el('span', { text: 'A folder of my choice' })
        ),
        el('div', { class: 'row' }, folder, btn('Browse…', 'small', async () => {
          const [p] = await invoke<string[]>('backup:pick-folders', { title: 'Choose where to restore' })
          if (p) {
            folder.value = p
            toFolder.checked = true
          }
        })),
        el('label', { class: 'option-inline' }, toOriginal, el('span', { text: 'The original folders' })),
        field('If a file already exists', conflict),
        s.encryption ? field('Password', pw) : null
      ),
      el(
        'div',
        { class: 'card' },
        el('h2', { text: 'Only some files (optional)' }),
        paths,
        el('div', { class: 'row bk-search' }, search, btn('Find', 'small', doSearch)),
        found
      ),
      el('div', { class: 'actions' }, go),
      area
    )
  }
}

export function createView(): HTMLElement {
  return new BackupView().root
}
