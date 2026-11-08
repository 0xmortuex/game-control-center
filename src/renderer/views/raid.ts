// NAS & RAID: add member images -> detect or enter parameters -> assembled volume -> browse ext
// volumes and recover files, or export the whole array as an image for Data Recovery.

import { invoke, onEvent } from '../api'
import { el, errorText, formatBytes, formatDate, toast } from '../util'
import './raid.css'

type Level = 'raid0' | 'raid1' | 'raid5' | 'raid6' | 'raid10' | 'jbod'
type Layout = 'left-symmetric' | 'left-asymmetric' | 'right-symmetric' | 'right-asymmetric'

interface Config {
  level: Level
  order: number[]
  chunk: number
  layout: Layout
  /** RAID 10 near copies. */
  copies?: number
  offsets: number[]
  lengths?: (number | null | undefined)[]
}

interface MemberRow {
  index: number
  path: string
  size: number
  md: { version: string; name: string; uuid: string; level: number; role: number | null; raidDisks: number; partition: number | null; dataOffset: number; checksumOk?: boolean }[]
}

interface Candidate {
  config: Config
  description: string
  source: 'md' | 'search'
  score: number
  evidence: string[]
  size: number
}

interface DetectResult {
  candidates: Candidate[]
  notes: string[]
  cancelled: boolean
}

interface Volume {
  index: number
  offset: number
  size: number
  kind: string | null
  label?: string
  browsable: boolean
  notes: string[]
  lv?: { vg: string; name: string }
}

interface Summary {
  size: number
  scheme: string
  volumes: Volume[]
}

interface Entry {
  name: string
  path: string
  type: 'file' | 'dir' | 'symlink' | 'other'
  size: number
  mtime?: number
}

interface Progress {
  op: string
  done: number
  total: number
  bytes?: number
}

const LEVELS: [Level, string][] = [
  ['raid5', 'RAID 5'],
  ['raid6', 'RAID 6'],
  ['raid10', 'RAID 10 (near / striped mirrors)'],
  ['raid0', 'RAID 0 (stripe)'],
  ['raid1', 'RAID 1 (mirror)'],
  ['jbod', 'JBOD / linear']
]
const LAYOUTS: Layout[] = ['left-symmetric', 'left-asymmetric', 'right-symmetric', 'right-asymmetric']
const CHUNKS = [4, 8, 16, 32, 64, 128, 256, 512, 1024]
const KIND: Record<string, string> = { ntfs: 'NTFS', fat12: 'FAT12', fat16: 'FAT16', fat32: 'FAT32', exfat: 'exFAT', ext2: 'ext2', ext3: 'ext3', ext4: 'ext4', btrfs: 'Btrfs', lvm: 'LVM', md: 'Linux RAID member' }

function select<T extends string | number>(options: [T, string][], value: T, onChange: (v: T) => void): HTMLSelectElement {
  const s = el('select', {}, ...options.map(([v, label]) => el('option', { value: String(v), text: label, selected: v === value })))
  s.addEventListener('change', () => onChange(options.find(([v]) => String(v) === s.value)![0]))
  return s
}

function button(text: string, cls: string, onClick: () => void | Promise<void>): HTMLButtonElement {
  const b = el('button', { class: `btn ${cls}`.trim(), text })
  b.addEventListener('click', async () => {
    try {
      await onClick()
    } catch (e) {
      toast(errorText(e), 'error')
    }
  })
  return b
}

export function createView(): HTMLElement {
  let members: MemberRow[] = []
  let config: Config = { level: 'raid5', order: [], chunk: 65536, layout: 'left-symmetric', offsets: [] }
  let summary: Summary | null = null
  let busy = false
  let browse: { volume: number; path: string; entries: Entry[]; problems: string[] } | null = null
  const picked = new Set<string>()

  const membersBox = el('div')
  const detectBox = el('div')
  const paramsBox = el('div')
  const arrayBox = el('div')
  const browseBox = el('div')
  const status = el('div', { class: 'status-text raid-status' })

  onEvent<Progress>('raid-progress', (p) => {
    const pct = p.total ? Math.floor((p.done / p.total) * 100) : 0
    if (p.op === 'detect') status.textContent = `Trying configurations: ${p.done} of ${p.total} (${pct}%)`
    else if (p.op === 'export') status.textContent = `Writing image: ${formatBytes(p.done)} of ${formatBytes(p.total)} (${pct}%)`
    else if (p.op === 'recover') status.textContent = `Saving ${p.done} of ${p.total} files (${formatBytes(p.bytes ?? 0)})`
  })

  const cancel = button('Cancel', 'ghost small', () => invoke('raid:cancel'))
  cancel.hidden = true

  /** Runs a long task with the shared status line and cancel button. */
  const task = async <T>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
    if (busy) {
      toast('Another task is running', 'error')
      return undefined
    }
    busy = true
    cancel.hidden = false
    status.textContent = label
    try {
      return await fn()
    } catch (e) {
      status.textContent = ''
      toast(errorText(e), 'error')
      return undefined
    } finally {
      busy = false
      cancel.hidden = true
    }
  }

  // ------------------------------------------------------------------ members

  const resetConfig = () => {
    const n = members.length
    config = { ...config, order: [...Array(n).keys()], offsets: Array(n).fill(0), lengths: undefined }
  }

  const renderMembers = () => {
    const rows = members.map((m) =>
      el(
        'tr',
        {},
        el('td', { text: `#${m.index + 1}` }),
        el('td', { class: 'raid-path', text: m.path, title: m.path }),
        el('td', { text: formatBytes(m.size) }),
        el(
          'td',
          {},
          m.md.length
            ? m.md
                .map((s) => `md ${s.version}${s.name ? ` "${s.name}"` : ''}, ${s.level === -1 ? 'linear' : `raid${s.level}`}, ${s.role === null ? 'spare' : `role ${s.role}`} of ${s.raidDisks}${s.partition ? `, partition ${s.partition}` : ''}${s.checksumOk === false ? ', bad checksum' : ''}`)
                .join('; ')
            : el('span', { class: 'muted', text: 'none' })
        ),
        el('td', {}, button('Remove', 'ghost small', async () => {
          members = await invoke<MemberRow[]>('raid:remove-member', m.index)
          afterMembersChanged()
        }))
      )
    )
    membersBox.replaceChildren(
      el('h2', { text: '1. Member images' }),
      el('p', { class: 'hint', text: 'Add a disk image of every drive from the NAS or RAID (make them with Clone & Migrate first). DriveKit only reads them.' }),
      members.length
        ? el('table', { class: 'grid' }, el('thead', {}, el('tr', {}, ...['#', 'Image', 'Size', 'Linux RAID superblock', ''].map((h) => el('th', { text: h })))), el('tbody', {}, ...rows))
        : el('div', { class: 'info-box', text: 'No member images yet.' }),
      el('div', { class: 'actions' }, button('Add images…', 'primary', async () => {
        members = await invoke<MemberRow[]>('raid:add-members')
        afterMembersChanged()
      }))
    )
  }

  const afterMembersChanged = () => {
    summary = null
    browse = null
    resetConfig()
    renderMembers()
    renderDetect(null)
    renderParams()
    renderArray()
    renderBrowse()
  }

  // ------------------------------------------------------------------ detection

  const missingBox = el('input', { type: 'checkbox' })
  const offsetInput = el('input', { type: 'number', min: 0, step: 1, placeholder: 'optional' })

  const renderDetect = (res: DetectResult | null) => {
    const list: HTMLElement[] = []
    if (res) {
      if (res.cancelled) list.push(el('div', { class: 'warn-box', text: 'Detection was cancelled; these are the results so far.' }))
      for (const n of res.notes) list.push(el('div', { class: 'warn-box raid-note', text: n }))
      if (res.candidates.length) {
        list.push(
          el(
            'table',
            { class: 'grid' },
            el('thead', {}, el('tr', {}, ...['Score', 'Configuration', 'Array size', 'Evidence', ''].map((h) => el('th', { text: h })))),
            el(
              'tbody',
              {},
              ...res.candidates.map((c, i) =>
                el(
                  'tr',
                  { class: i === 0 ? 'raid-best' : undefined },
                  el('td', { text: c.score.toFixed(1) }),
                  el('td', {}, c.description, c.source === 'md' ? el('span', { class: 'badge', text: 'md superblock' }) : null),
                  el('td', { text: formatBytes(c.size) }),
                  el('td', {}, el('details', {}, el('summary', { text: c.evidence[0] ?? '' }), el('ul', {}, ...c.evidence.slice(1).map((e) => el('li', { text: e }))))),
                  el('td', {}, button('Use', i === 0 ? 'primary small' : 'small', async () => {
                    config = { ...c.config }
                    renderParams()
                    await assemble()
                  }))
                )
              )
            )
          )
        )
      }
    }
    detectBox.replaceChildren(
      el('h2', { text: '2. Find the RAID parameters' }),
      el('p', { class: 'hint', text: 'Auto-detect reads Linux RAID (md) superblocks and tries every member order, chunk size and RAID 5 layout, then ranks them by the file system it finds. Check the files before trusting a result.' }),
      el(
        'div',
        { class: 'row raid-detect-opts' },
        el('label', { class: 'option-inline' }, missingBox, ' One drive is missing (RAID 5)'),
        el('label', { class: 'option-inline' }, 'Also try data offset (bytes) ', offsetInput)
      ),
      el(
        'div',
        { class: 'actions' },
        button('Auto-detect', 'primary', async () => {
          if (!members.length) throw new Error('Add the member images first')
          const extra = offsetInput.value === '' ? null : Number(offsetInput.value)
          const res = await task('Detecting…', () => invoke<DetectResult>('raid:detect', { missing: missingBox.checked ? 1 : 0, extraOffset: extra }))
          if (res) {
            status.textContent = res.candidates.length ? `Found ${res.candidates.length} candidate configuration(s).` : 'Nothing recognisable found.'
            renderDetect(res)
          }
        })
      ),
      ...list
    )
  }

  // ------------------------------------------------------------------ manual parameters

  const renderParams = () => {
    const n = members.length
    const slots = config.order.length
    const memberOpts: [number, string][] = [[-1, 'missing'], ...members.map((m): [number, string] => [m.index, `#${m.index + 1} ${m.path.split(/[\\/]/).pop()}`])]
    const slotInput = el('input', { type: 'number', min: 1, max: 32, value: slots || n })
    slotInput.addEventListener('change', () => {
      const s = Math.max(1, Math.min(32, Math.floor(Number(slotInput.value)) || 1))
      config.order = Array.from({ length: s }, (_, i) => config.order[i] ?? (i < n ? i : -1))
      renderParams()
    })
    const striped = config.level === 'raid0' || config.level === 'raid5' || config.level === 'raid6' || config.level === 'raid10'
    const copiesInput = el('input', { type: 'number', min: 2, max: 32, value: config.copies ?? 2 })
    copiesInput.addEventListener('change', () => (config.copies = Math.floor(Number(copiesInput.value))))
    paramsBox.replaceChildren(
      el('h2', { text: '3. Parameters' }),
      el('p', { class: 'hint', text: 'Filled in by "Use" above, or set them yourself if you know how the array was built. RAID 6 rebuilds up to two missing drives; RAID 10 any drives whose data still has a copy.' }),
      el(
        'div',
        { class: 'raid-params' },
        el(
          'label',
          { class: 'field' },
          'Level',
          select(LEVELS, config.level, (v) => {
            config.level = v
            if (v === 'raid10') config.copies ??= 2
            renderParams()
          })
        ),
        striped ? el('label', { class: 'field' }, 'Chunk size', select(CHUNKS.map((k): [number, string] => [k * 1024, `${k} KiB`]), config.chunk, (v) => (config.chunk = v))) : null,
        config.level === 'raid5' || config.level === 'raid6' ? el('label', { class: 'field' }, 'Layout', select(LAYOUTS.map((l): [Layout, string] => [l, l]), config.layout, (v) => (config.layout = v))) : null,
        config.level === 'raid10' ? el('label', { class: 'field', title: 'md "near" layout: n2 is 2 copies. With an even number of drives and 2 copies this is plain striped mirrors (positions 1+2, 3+4, ... are pairs).' }, 'Copies (near)', copiesInput) : null,
        el('label', { class: 'field' }, 'Drives in the array', slotInput)
      ),
      el('h3', { class: 'raid-sub', text: 'Drive order' }),
      el(
        'div',
        { class: 'raid-params' },
        ...config.order.map((m, slot) => el('label', { class: 'field' }, `Position ${slot + 1}`, select(memberOpts, m, (v) => (config.order[slot] = v))))
      ),
      el('h3', { class: 'raid-sub', text: 'Data offset on each image (bytes)' }),
      el(
        'div',
        { class: 'raid-params' },
        ...members.map((m) => {
          const input = el('input', { type: 'number', min: 0, step: 512, value: config.offsets[m.index] ?? 0 })
          input.addEventListener('change', () => (config.offsets[m.index] = Number(input.value)))
          return el('label', { class: 'field' }, `#${m.index + 1}`, input)
        })
      ),
      el('div', { class: 'actions' }, button('Assemble', 'primary', () => assemble()))
    )
  }

  const assemble = async () => {
    if (!members.length) throw new Error('Add the member images first')
    summary = await invoke<Summary>('raid:assemble', config)
    browse = null
    picked.clear()
    renderArray()
    renderBrowse()
    arrayBox.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  // ------------------------------------------------------------------ assembled array

  const renderArray = () => {
    if (!summary) {
      arrayBox.replaceChildren()
      return
    }
    const s = summary
    arrayBox.replaceChildren(
      el('h2', { text: '4. Assembled array' }),
      el('p', { class: 'lead', text: `${formatBytes(s.size)}, ${s.scheme === 'none' ? 'no partition table' : `${s.scheme.toUpperCase()} partition table`}` }),
      el(
        'table',
        { class: 'grid' },
        el('thead', {}, el('tr', {}, ...['Volume', 'Starts at', 'Size', 'File system', 'Notes', ''].map((h) => el('th', { text: h })))),
        el(
          'tbody',
          {},
          ...s.volumes.map((v) =>
            el(
              'tr',
              {},
              el('td', { text: `${v.index}${v.label ? ` (${v.label})` : ''}` }),
              el('td', { text: v.lv ? `LVM ${v.lv.vg}/${v.lv.name}` : formatBytes(v.offset) }),
              el('td', { text: formatBytes(v.size) }),
              el('td', { text: v.kind ? (KIND[v.kind] ?? v.kind) : 'unknown' }),
              el('td', { class: 'raid-notes' }, ...v.notes.map((n) => el('div', { text: n }))),
              el(
                'td',
                {},
                v.browsable ? button('Browse', 'primary small', () => openDir(v.index, '/')) : null,
                // Partitions and LVM logical volumes can be saved on their own for Data Recovery.
                s.volumes.length > 1 || v.lv ? button('Export…', 'small', () => exportImage(v.index)) : null
              )
            )
          )
        )
      ),
      el(
        'div',
        { class: 'actions' },
        button('Export as image…', '', () => exportImage(null)),
        el('span', { class: 'hint', text: 'A raw image of the whole array, for Deep Scan in Data Recovery.' })
      )
    )
  }

  /** Saves the whole array (`volume` null) or one volume of it as a raw image. */
  const exportImage = async (volume: number | null) => {
    const path = await invoke<string | null>('raid:pick-export')
    if (!path) return
    const r = await task('Writing image…', () => invoke<{ path: string; bytes: number; cancelled: boolean }>('raid:export', path, volume))
    if (r) status.textContent = r.cancelled ? 'Export cancelled; the partial image was deleted.' : `Saved ${formatBytes(r.bytes)} to ${r.path}. Open it in Data Recovery with "Open disk image".`
  }

  // ------------------------------------------------------------------ browser

  const openDir = async (volume: number, path: string) => {
    const res = await invoke<{ entries: Entry[]; problems: string[] }>('raid:list-dir', volume, path)
    if (browse?.volume !== volume) picked.clear()
    browse = { volume, path, ...res }
    renderBrowse()
  }

  const renderBrowse = () => {
    if (!browse) {
      browseBox.replaceChildren()
      return
    }
    const b = browse
    const parts = b.path.split('/').filter(Boolean)
    const crumbs = [el('a', { href: '#', text: 'root' }), ...parts.map((p) => el('a', { href: '#', text: p }))]
    crumbs.forEach((c, i) =>
      c.addEventListener('click', (e) => {
        e.preventDefault()
        openDir(b.volume, '/' + parts.slice(0, i).join('/')).catch((err) => toast(errorText(err), 'error'))
      })
    )
    const countText = el('span', { class: 'hint' })
    const updateCount = () => (countText.textContent = picked.size ? `${picked.size} selected` : 'Nothing selected')
    updateCount()
    const rows = b.entries.map((e) => {
      const box = el('input', { type: 'checkbox', checked: picked.has(e.path), disabled: e.type !== 'file' && e.type !== 'dir' })
      box.addEventListener('change', () => {
        if (box.checked) picked.add(e.path)
        else picked.delete(e.path)
        updateCount()
      })
      const name =
        e.type === 'dir'
          ? el('a', { href: '#', text: `${e.name}/` })
          : el('span', { text: e.name + (e.type === 'symlink' ? ' (link, not copied)' : e.type === 'other' ? ' (special file)' : '') })
      if (e.type === 'dir') name.addEventListener('click', (ev) => (ev.preventDefault(), openDir(b.volume, e.path).catch((err) => toast(errorText(err), 'error'))))
      return el('tr', {}, el('td', {}, box), el('td', {}, name), el('td', { text: e.type === 'dir' ? '' : formatBytes(e.size) }), el('td', { text: formatDate(e.mtime) }))
    })
    const result = el('div')
    browseBox.replaceChildren(
      el('h2', { text: `5. Files on volume ${b.volume}` }),
      el('p', { class: 'hint', text: 'Existing files only. Deleted files on ext4 cannot be listed by name; export the array and use Deep Scan in Data Recovery for those.' }),
      el('div', { class: 'raid-crumbs' }, ...crumbs.flatMap((c, i) => (i ? [' / ', c] : [c]))),
      ...b.problems.map((p) => el('div', { class: 'warn-box raid-note', text: p })),
      b.entries.length
        ? el('table', { class: 'grid' }, el('thead', {}, el('tr', {}, ...['', 'Name', 'Size', 'Modified'].map((h) => el('th', { text: h })))), el('tbody', {}, ...rows))
        : el('div', { class: 'info-box', text: 'This folder is empty.' }),
      el(
        'div',
        { class: 'actions' },
        button('Select all here', 'ghost small', () => {
          for (const e of b.entries) if (e.type === 'file' || e.type === 'dir') picked.add(e.path)
          renderBrowse()
        }),
        button('Clear selection', 'ghost small', () => {
          picked.clear()
          renderBrowse()
        }),
        countText,
        button('Recover selected…', 'primary', async () => {
          if (!picked.size) throw new Error('Select files or folders first')
          const dir = await invoke<string | null>('raid:pick-folder')
          if (!dir) return
          const r = await task('Saving files…', () =>
            invoke<{ recovered: number; bytes: number; failed: { name: string; error: string }[]; folder: string; skipped: string[]; cancelled: boolean }>('raid:recover', b.volume, [...picked], dir)
          )
          if (!r) return
          status.textContent = ''
          const open = button('Open folder', 'small', () => invoke('raid:open-folder', r.folder))
          result.replaceChildren(
            el('div', { class: r.failed.length ? 'warn-box' : 'ok-box' }, `${r.cancelled ? 'Cancelled. ' : ''}Saved ${r.recovered} file(s), ${formatBytes(r.bytes)}, to ${r.folder}. `, r.recovered ? open : null),
            ...r.failed.slice(0, 50).map((f) => el('div', { class: 'error-text raid-note', text: `${f.name}: ${f.error}` })),
            ...r.skipped.slice(0, 50).map((s) => el('div', { class: 'hint raid-note', text: s }))
          )
        })
      ),
      result
    )
  }

  const root = el(
    'section',
    { class: 'module-page raid' },
    el('header', { class: 'page-head' }, el('h1', { text: 'NAS & RAID' }), el('p', { class: 'lead', text: 'Rebuild a RAID 0, 1, 5, 6, 10 or JBOD array from images of its drives, open LVM volumes on it, then copy files out or save the array or a volume as one image. Nothing is written to the images.' })),
    el('div', { class: 'card' }, membersBox),
    el('div', { class: 'card' }, detectBox),
    el('div', { class: 'card' }, paramsBox),
    el('div', { class: 'card raid-array' }, arrayBox),
    el('div', { class: 'card raid-browse' }, browseBox),
    el('div', { class: 'raid-statusbar' }, status, cancel)
  )

  invoke<MemberRow[]>('raid:members')
    .then((m) => {
      members = m
      afterMembersChanged()
    })
    .catch((e) => toast(errorText(e), 'error'))
  renderMembers()
  renderDetect(null)
  renderParams()
  return root
}
