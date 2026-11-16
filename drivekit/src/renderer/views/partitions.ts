// Partition Manager view: disk map, per-partition actions, a pending queue with the predicted
// layout, and an Apply dialog that shows every step and asks for the disk number before
// destructive changes. All planning and validation happens in the main process.

import {
  FILE_SYSTEMS,
  MiB,
  MOVE_RISK,
  protection,
  type DiskLayout,
  type DiskState,
  type FileSystemName,
  type LayoutState,
  type Op,
  type PartState,
  type Plan,
  type RunReport
} from '../../engine/partitions-ops'
import { invoke, onEvent } from '../api'
import { el, errorText, formatBytes, toast } from '../util'
import './partitions.css'

interface StateResult {
  state: LayoutState
  layout: DiskLayout[]
  notes: string[]
}
interface PlanResult extends Plan {
  layout: DiskLayout[]
  script: string
  planId: string
}
interface ApplyResult {
  report: RunReport
  steps: string[]
  after: StateResult
}

type Selection = { kind: 'part'; disk: number; part: number } | { kind: 'free'; disk: number; offset: number; size: number } | null

const LETTERS = 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('')

function opText(op: Op): string {
  const p = 'partition' in op ? ` partition ${op.partition}` : ''
  switch (op.kind) {
    case 'create':
      return `Create ${formatBytes(op.size)} ${op.fileSystem}${op.letter ? ` ${op.letter}:` : ''} on disk ${op.disk}`
    case 'delete':
      return `Delete${p} on disk ${op.disk}`
    case 'format':
      return `Format${p} on disk ${op.disk} as ${op.fileSystem}`
    case 'resize':
      return `Resize${p} on disk ${op.disk} to ${formatBytes(op.size)}`
    case 'split':
      return `Split${p} on disk ${op.disk} at ${formatBytes(op.size)}`
    case 'merge':
      return `Merge${p} on disk ${op.disk} with the next partition`
    case 'letter':
      return op.letter ? `Set${p} on disk ${op.disk} to ${op.letter}:` : `Remove the letter of${p} on disk ${op.disk}`
    case 'label':
      return `Label${p} on disk ${op.disk} "${op.label}"`
    case 'convertDisk':
      return `Convert disk ${op.disk} to ${op.to}`
    case 'convertNtfs':
      return `Convert${p} on disk ${op.disk} to NTFS`
    case 'setActive':
      return `Mark${p} on disk ${op.disk} active`
    case 'setOnline':
      return `Take disk ${op.disk} ${op.online ? 'online' : 'offline'}`
    case 'move':
      return `Move${p} on disk ${op.disk} to start at ${formatBytes(op.offset)}`
    case 'resumeMove':
      return `Resume the interrupted move on disk ${op.disk}`
  }
}

class PartitionsView {
  readonly root = el('section', { class: 'module-page partitions' })
  private current: StateResult | null = null
  private plan: PlanResult | null = null
  private queue: Op[] = []
  private sel: Selection = null
  private busy = false
  private ui = {
    notes: el('div'),
    maps: el('div', { class: 'pm-maps' }),
    actions: el('div', { class: 'pm-actions' }),
    queue: el('div', { class: 'card pm-queue' })
  }

  constructor() {
    const refresh = el('button', { class: 'btn', text: 'Refresh' })
    refresh.addEventListener('click', () => void this.load())
    this.root.append(
      el(
        'div',
        { class: 'page-head pm-head' },
        el(
          'div',
          {},
          el('h1', { text: 'Partition Manager' }),
          el('p', { class: 'lead', text: "Plan changes first, review the exact steps, then let Windows' own tools apply them." })
        ),
        refresh
      ),
      this.ui.notes,
      this.ui.maps,
      this.ui.actions,
      this.ui.queue
    )
    void this.load()
  }

  // ------------------------------------------------------------------ data

  private async load(): Promise<void> {
    this.ui.maps.replaceChildren(el('div', { class: 'loading', text: 'Reading disks…' }))
    try {
      this.current = await invoke<StateResult>('partitions:state')
      this.queue = []
      this.plan = null
      this.sel = null
      this.render()
    } catch (e) {
      this.ui.maps.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
    }
  }

  /** The layout the user is editing: predicted if anything is queued. */
  private view(): { state: LayoutState; layout: DiskLayout[] } {
    if (this.plan) return { state: this.plan.state, layout: this.plan.layout }
    return { state: this.current!.state, layout: this.current!.layout }
  }

  /** Re-plans with a new queue; the queue only changes when the planner accepts it. */
  private async replan(next: Op[]): Promise<void> {
    if (next.length === 0) {
      this.queue = []
      this.plan = null
    } else {
      this.plan = await invoke<PlanResult>('partitions:plan', next)
      this.queue = next
    }
    this.sel = null
    this.render()
  }

  // ------------------------------------------------------------------ rendering

  private render(): void {
    if (!this.current) return
    const { state, layout } = this.view()
    this.ui.notes.replaceChildren(...this.current.notes.map((n) => el('div', { class: 'info-box pm-note', text: n })))
    this.ui.maps.replaceChildren(...layout.map((l) => this.diskCard(l, state)))
    this.renderActions(state, layout)
    this.renderQueue()
  }

  private diskCard(l: DiskLayout, state: LayoutState): HTMLElement {
    const d = l.disk
    const sys = d.isSystem || d.isBoot || d.partitions.some((p) => p.letter === state.systemLetter)
    const bar = el('div', { class: 'pm-bar' })
    for (const s of l.segments) {
      const size = s.kind === 'free' ? s.size : s.part.size
      const block = el('button', { class: 'pm-block', type: 'button' })
      block.style.flexGrow = String(Math.max(size / d.size, 0.001))
      if (s.kind === 'free') {
        block.classList.add('free')
        block.append(el('span', { class: 'pm-l', text: 'Free' }), el('span', { class: 'pm-s', text: formatBytes(s.size) }))
        if (this.sel?.kind === 'free' && this.sel.disk === d.number && this.sel.offset === s.offset) block.classList.add('sel')
        block.addEventListener('click', () => this.select({ kind: 'free', disk: d.number, offset: s.offset, size: s.size }))
      } else {
        const p = s.part
        const prot = protection(d, p, state)
        if (prot) block.classList.add('prot')
        if (p.pending) block.classList.add('pending')
        if (this.sel?.kind === 'part' && this.sel.disk === d.number && this.sel.part === p.number) block.classList.add('sel')
        block.title = `Partition ${p.number}${p.type ? ` · ${p.type}` : ''} · ${formatBytes(p.size)}${prot ? ` · protected: ${prot.reason}` : ''}`
        block.append(
          el('span', { class: 'pm-l', text: p.letter ? `${p.letter}:` : p.type && p.type !== 'Basic' && p.type !== 'IFS' ? p.type : `#${p.number}` }),
          el('span', { class: 'pm-n', text: p.label ?? '' }),
          // Windows only reports a file system for volumes it mounts; a lettered volume without one is truly RAW.
          el('span', { class: 'pm-s', text: [p.fileSystem ?? (p.letter ? 'RAW' : null), formatBytes(p.size)].filter(Boolean).join(' · ') })
        )
        if (p.usedBytes !== null && p.size > 0) {
          const used = el('span', { class: 'pm-used' })
          used.style.width = `${Math.min(100, (p.usedBytes / p.size) * 100)}%`
          block.append(used)
          block.title += ` · ${formatBytes(p.usedBytes)} used`
        }
        block.addEventListener('click', () => this.select({ kind: 'part', disk: d.number, part: p.number }))
      }
      bar.append(block)
    }
    if (l.segments.length === 0) bar.append(el('div', { class: 'pm-empty', text: d.partitionStyle === 'MBR' || d.partitionStyle === 'GPT' ? 'No usable space' : 'Not initialized' }))

    const diskBtns = el('div', { class: 'pm-diskbtns' })
    const target = d.partitionStyle === 'GPT' ? 'MBR' : 'GPT'
    if (d.interruptedMove) diskBtns.append(this.opButton('Resume move', { kind: 'resumeMove', disk: d.number }, 'btn primary small'))
    else
      diskBtns.append(
        this.opButton(`Convert to ${target}`, { kind: 'convertDisk', disk: d.number, to: target }),
        this.opButton(d.isOffline ? 'Bring online' : 'Take offline', { kind: 'setOnline', disk: d.number, online: d.isOffline })
      )
    return el(
      'div',
      { class: 'card pm-disk' },
      el(
        'div',
        { class: 'pm-dhead' },
        el(
          'div',
          {},
          el('strong', { text: `Disk ${d.number}` }),
          el('span', { class: 'muted', text: ` · ${d.name} · ${formatBytes(d.size)} · ${d.partitionStyle}` }),
          sys ? el('span', { class: 'badge', text: 'Windows' }) : null,
          d.isOffline ? el('span', { class: 'badge', text: 'Offline' }) : null,
          d.isReadOnly ? el('span', { class: 'badge', text: 'Read-only' }) : null,
          d.locked ? el('span', { class: 'badge', text: 'Pending conversion' }) : null,
          d.interruptedMove ? el('span', { class: 'badge', text: 'Interrupted move' }) : null
        ),
        diskBtns
      ),
      bar
    )
  }

  private select(s: Selection): void {
    this.sel = s
    this.render()
  }

  /** A button that queues an op directly (no form). */
  private opButton(text: string, op: Op, cls = 'btn small'): HTMLButtonElement {
    const b = el('button', { class: cls, text })
    b.addEventListener('click', () => void this.add(op))
    return b
  }

  private async add(op: Op, errBox?: HTMLElement): Promise<void> {
    try {
      await this.replan([...this.queue, op])
    } catch (e) {
      if (errBox) errBox.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
      else toast(errorText(e), 'error')
    }
  }

  private renderActions(state: LayoutState, layout: DiskLayout[]): void {
    const s = this.sel
    if (!s) {
      this.ui.actions.replaceChildren(el('p', { class: 'hint', text: 'Select a partition or free space on a disk to see what you can do with it.' }))
      return
    }
    const d = layout.find((l) => l.disk.number === s.disk)?.disk
    if (!d) return
    const form = el('div', { class: 'pm-form' })
    const box = el('div', { class: 'card' }, form)
    if (s.kind === 'free') {
      box.prepend(el('h2', { text: `Free space on disk ${d.number} · ${formatBytes(s.size)}` }))
      this.createForm(form, state, d, s.offset, s.size)
      this.ui.actions.replaceChildren(box)
      return
    }
    const p = d.partitions.find((x) => x.number === s.part)
    if (!p) return
    const prot = protection(d, p, state)
    box.prepend(
      el('h2', { text: `Disk ${d.number} · partition ${p.number}${p.letter ? ` (${p.letter}:)` : ''}${p.label ? ` "${p.label}"` : ''}` }),
      el('p', {
        class: 'hint',
        text: `${p.fileSystem ?? 'No file system'} · ${formatBytes(p.size)}${p.usedBytes !== null ? ` · ${formatBytes(p.usedBytes)} used` : ''}${p.pending ? ' · pending' : ''}`
      }),
      prot ? el('div', { class: 'warn-box pm-note', text: `Protected: ${prot.reason}. DriveKit will not delete, format or merge it.` }) : ''
    )
    const btns = el('div', { class: 'pm-btns' })
    const show = (name: string, build: (f: HTMLElement) => void) => {
      const b = el('button', { class: 'btn small', text: name })
      b.addEventListener('click', () => {
        form.replaceChildren()
        build(form)
      })
      btns.append(b)
    }
    show('Resize', (f) => this.resizeForm(f, d, p))
    show('Move', (f) => this.moveForm(f, layout.find((l) => l.disk.number === d.number)!, p))
    show('Split', (f) => this.splitForm(f, state, d, p))
    show('Merge with next', (f) => this.mergeForm(f, d, p))
    show('Format', (f) => this.formatForm(f, d, p))
    show('Delete', (f) => this.confirmForm(f, `Delete partition ${p.number}? Everything on it will be lost when the queue is applied.`, { kind: 'delete', disk: d.number, partition: p.number }))
    show('Drive letter', (f) => this.letterForm(f, state, d, p))
    show('Label', (f) => this.labelForm(f, d, p))
    btns.append(
      this.opButton('Convert to NTFS', { kind: 'convertNtfs', disk: d.number, partition: p.number }),
      this.opButton('Set active', { kind: 'setActive', disk: d.number, partition: p.number })
    )
    box.insertBefore(btns, form)
    this.ui.actions.replaceChildren(box)
  }

  // ------------------------------------------------------------------ forms

  private field(label: string, input: HTMLElement): HTMLElement {
    return el('label', { class: 'field' }, label, input)
  }

  private mbInput(value: number, max?: number): HTMLInputElement {
    return el('input', { type: 'number', min: 16, max, step: 1, value: Math.floor(value / MiB) })
  }

  private fsSelect(): HTMLSelectElement {
    const s = el('select')
    for (const f of FILE_SYSTEMS) s.append(el('option', { value: f, text: f }))
    return s
  }

  private letterSelect(state: LayoutState, allowNone: boolean): HTMLSelectElement {
    const used = new Set([state.systemLetter, ...state.reservedLetters, ...state.disks.flatMap((d) => d.partitions.map((p) => p.letter))])
    const s = el('select')
    if (allowNone) s.append(el('option', { value: '', text: 'No letter' }))
    for (const l of LETTERS) if (!used.has(l)) s.append(el('option', { value: l, text: `${l}:` }))
    if (s.options.length > (allowNone ? 1 : 0)) s.selectedIndex = allowNone ? 1 : 0
    return s
  }

  private submit(form: HTMLElement, text: string, build: () => Op): void {
    const err = el('div', { class: 'pm-err' })
    const b = el('button', { class: 'btn primary small', text })
    b.addEventListener('click', () => {
      err.replaceChildren()
      let op: Op
      try {
        op = build()
      } catch (e) {
        err.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
        return
      }
      void this.add(op, err)
    })
    form.append(el('div', { class: 'pm-submit' }, b), err)
  }

  private mb(input: HTMLInputElement): number {
    const v = Number(input.value)
    if (!Number.isInteger(v) || v <= 0) throw new Error('Enter a whole number of MB.')
    return v * MiB
  }

  private createForm(f: HTMLElement, state: LayoutState, d: DiskState, offset: number, size: number): void {
    const sz = this.mbInput(size, Math.floor(size / MiB))
    const fs = this.fsSelect()
    const label = el('input', { type: 'text', maxlength: 32, placeholder: 'Letters, digits, space, _ -' })
    const letter = this.letterSelect(state, true)
    f.append(this.field('Size (MB)', sz), this.field('File system', fs), this.field('Label', label), this.field('Drive letter', letter))
    this.submit(f, 'Add to queue', () => ({
      kind: 'create',
      disk: d.number,
      offset,
      size: this.mb(sz),
      fileSystem: fs.value as FileSystemName,
      label: label.value,
      letter: letter.value || null
    }))
  }

  private growMax(d: DiskState, p: PartState): number {
    const next = d.partitions.filter((x) => x.offset > p.offset).reduce((m, x) => Math.min(m, x.offset), d.size)
    return Math.floor((next - p.offset) / MiB) * MiB
  }

  private resizeForm(f: HTMLElement, d: DiskState, p: PartState): void {
    const lower = Math.max(p.sizeMin ?? 0, p.usedBytes ?? 0, 16 * MiB)
    const upper = p.sizeMax ?? this.growMax(d, p)
    const sz = this.mbInput(p.size)
    f.append(
      el('p', { class: 'hint', text: `Allowed: about ${formatBytes(lower)} to ${formatBytes(upper)}${p.sizeMin === null || p.sizeMax === null ? ' (Windows checks the exact limits when applying)' : ''}.` }),
      this.field('New size (MB)', sz)
    )
    this.submit(f, 'Add to queue', () => ({ kind: 'resize', disk: d.number, partition: p.number, size: this.mb(sz) }))
  }

  private moveForm(f: HTMLElement, l: DiskLayout, p: PartState): void {
    // The free space directly before and after the partition (segments are 1 MiB aligned).
    const i = l.segments.findIndex((s) => s.kind === 'partition' && s.part.number === p.number)
    const before = l.segments[i - 1]
    const after = l.segments[i + 1]
    const leftmost = before?.kind === 'free' ? before.offset : null
    const rightmost = after?.kind === 'free' ? Math.floor((after.offset + after.size - p.size) / MiB) * MiB : null
    const start = el('input', { type: 'number', min: 1, step: 1, value: Math.floor(p.offset / MiB) })
    const btns = el('div', { class: 'pm-btns' })
    const preset = (text: string, offset: number) => {
      const b = el('button', { class: 'btn small', text })
      b.addEventListener('click', () => (start.value = String(offset / MiB)))
      btns.append(b)
    }
    if (leftmost !== null) preset(`To the start of the ${formatBytes(before!.kind === 'free' ? before!.size : 0)} free before it`, leftmost)
    if (rightmost !== null && rightmost > p.offset) preset(`To the end of the ${formatBytes(after!.kind === 'free' ? after!.size : 0)} free after it`, rightmost)
    f.append(
      el('div', { class: 'warn-box pm-note', text: MOVE_RISK }),
      el('p', {
        class: 'hint',
        text: `Starts at ${formatBytes(p.offset)} now. It can only move within free space next to it. To grow it to the left, queue Move left and then Resize; to shrink it from the left, queue Resize and then Move right.`
      }),
      leftmost === null && rightmost === null ? el('p', { class: 'hint', text: 'There is no free space next to this partition.' }) : btns,
      this.field('New start (MB from the start of the disk)', start)
    )
    this.submit(f, 'Add to queue', () => ({ kind: 'move', disk: l.disk.number, partition: p.number, offset: this.mb(start) }))
  }

  private splitForm(f: HTMLElement, state: LayoutState, d: DiskState, p: PartState): void {
    const sz = this.mbInput(Math.floor(p.size / 2))
    const fs = this.fsSelect()
    const label = el('input', { type: 'text', maxlength: 32 })
    const letter = this.letterSelect(state, true)
    f.append(
      el('p', { class: 'hint', text: 'Shrinks this partition and creates a new one in the freed space. Files stay in the first part.' }),
      this.field('Keep for this partition (MB)', sz),
      this.field('New partition file system', fs),
      this.field('New partition label', label),
      this.field('New partition letter', letter)
    )
    this.submit(f, 'Add to queue', () => ({
      kind: 'split',
      disk: d.number,
      partition: p.number,
      size: this.mb(sz),
      fileSystem: fs.value as FileSystemName,
      label: label.value,
      letter: letter.value || null
    }))
  }

  private mergeForm(f: HTMLElement, d: DiskState, p: PartState): void {
    const next = [...d.partitions].sort((a, b) => a.offset - b.offset).find((x) => x.offset > p.offset)
    if (!next) {
      f.append(el('p', { class: 'hint', text: 'There is no partition after this one.' }))
      return
    }
    const box = el('input', { type: 'checkbox' })
    f.append(
      el('div', {
        class: 'warn-box pm-note',
        text: `Merging deletes partition ${next.number}${next.letter ? ` (${next.letter}:)` : ''}${next.usedBytes !== null ? `, which holds ${formatBytes(next.usedBytes)}` : ''}, and extends this partition over its space. Its files are NOT moved.`
      }),
      next.pending ? '' : el('label', { class: 'option pm-check' }, box, el('span', { text: `I understand everything on partition ${next.number} will be destroyed.` }))
    )
    this.submit(f, 'Add to queue', () => ({ kind: 'merge', disk: d.number, partition: p.number, confirmDataLoss: box.checked }))
  }

  private formatForm(f: HTMLElement, d: DiskState, p: PartState): void {
    const fs = this.fsSelect()
    const label = el('input', { type: 'text', maxlength: 32, value: p.label ?? '' })
    f.append(el('div', { class: 'warn-box pm-note', text: 'Formatting erases everything on this partition.' }), this.field('File system', fs), this.field('Label', label))
    this.submit(f, 'Add to queue', () => ({ kind: 'format', disk: d.number, partition: p.number, fileSystem: fs.value as FileSystemName, label: label.value }))
  }

  private confirmForm(f: HTMLElement, text: string, op: Op): void {
    f.append(el('div', { class: 'warn-box pm-note', text }))
    this.submit(f, 'Add to queue', () => op)
  }

  private letterForm(f: HTMLElement, state: LayoutState, d: DiskState, p: PartState): void {
    const letter = this.letterSelect(state, p.letter !== null)
    if (p.letter) letter.options[0].text = `Remove ${p.letter}:`
    f.append(this.field(p.letter ? `Change ${p.letter}: to` : 'Assign letter', letter))
    this.submit(f, 'Add to queue', () => ({ kind: 'letter', disk: d.number, partition: p.number, letter: letter.value || null }))
  }

  private labelForm(f: HTMLElement, d: DiskState, p: PartState): void {
    const label = el('input', { type: 'text', maxlength: 32, value: p.label ?? '' })
    f.append(this.field('Label', label))
    this.submit(f, 'Add to queue', () => ({ kind: 'label', disk: d.number, partition: p.number, label: label.value }))
  }

  // ------------------------------------------------------------------ queue + apply

  private renderQueue(): void {
    const q = this.ui.queue
    if (this.queue.length === 0 || !this.plan) {
      q.replaceChildren(el('h2', { text: 'Pending changes' }), el('p', { class: 'hint', text: 'Nothing queued. The disk map above shows the current layout.' }))
      return
    }
    const plan = this.plan
    const list = el('ol', { class: 'pm-ops' })
    this.queue.forEach((op, i) => {
      const rm = el('button', { class: 'btn ghost small', text: 'Remove', title: 'Remove from the queue' })
      rm.addEventListener('click', async () => {
        try {
          await this.replan(this.queue.filter((_, j) => j !== i))
        } catch (e) {
          toast(`Can't remove it: ${errorText(e)} Remove the later operations that depend on it first.`, 'error')
        }
      })
      list.append(el('li', {}, el('span', { text: opText(op) }), rm))
    })
    const clear = el('button', { class: 'btn small', text: 'Clear queue' })
    clear.addEventListener('click', () => void this.replan([]))
    const apply = el('button', { class: plan.destructive ? 'btn primary pm-danger' : 'btn primary', text: `Apply ${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'}…` })
    apply.addEventListener('click', () => this.openApply())
    q.replaceChildren(
      el('h2', { text: `Pending changes (${this.queue.length})` }),
      el('p', { class: 'hint', text: 'The disk map shows the predicted result. Nothing changes until you apply.' }),
      list,
      ...plan.warnings.map((w) => el('div', { class: 'warn-box pm-note', text: w })),
      el('div', { class: 'pm-qbtns' }, clear, apply)
    )
  }

  private openApply(): void {
    const plan = this.plan
    if (!plan || this.busy) return
    const queue = [...this.queue]
    const steps = el('ol', { class: 'pm-steps' }, ...plan.steps.map((s) => el('li', { class: s.destructive ? 'bad' : '' }, s.description, el('pre', { class: 'pm-code', text: s.script }))))
    const inputs = plan.destructiveDisks.map((n) => {
      const i = el('input', { type: 'text', inputmode: 'numeric', placeholder: String(n) })
      return { n, i }
    })
    const go = el('button', { class: 'btn primary pm-danger', text: 'Apply as administrator', disabled: inputs.length > 0 })
    const cancel = el('button', { class: 'btn', text: 'Cancel' })
    const status = el('div', { class: 'pm-status' })
    const check = () => (go.disabled = this.busy || !inputs.every(({ n, i }) => i.value.trim() === String(n)))
    for (const { i } of inputs) i.addEventListener('input', check)
    const full = el('details', {}, el('summary', { text: 'Full script' }), el('pre', { class: 'pm-code', text: plan.script }))
    const dialog = el(
      'div',
      { class: 'pm-dialog' },
      el('h2', { text: 'Apply these changes?' }),
      el('p', { class: 'hint', text: "DriveKit runs these steps with Windows' own tools in one administrator session. It stops at the first error." }),
      steps,
      ...plan.warnings.map((w) => el('div', { class: 'warn-box pm-note', text: w })),
      full,
      ...inputs.map(({ n, i }) =>
        el('label', { class: 'field' }, el('span', { class: 'error-text', text: `Destructive changes on disk ${n}. Type ${n} to confirm:` }), i)
      ),
      status,
      el('div', { class: 'pm-qbtns' }, cancel, go)
    )
    const overlay = el('div', { class: 'pm-overlay' }, dialog)
    const off = onEvent<{ stage: string; message: string }>('partitions-progress', (p) => (status.textContent = p.message))
    const close = () => {
      off()
      overlay.remove()
    }
    cancel.addEventListener('click', () => !this.busy && close())
    go.addEventListener('click', async () => {
      this.busy = true
      go.disabled = true
      cancel.disabled = true
      try {
        // Main checks the typed numbers and the plan id itself; the window is not trusted.
        const typed = Object.fromEntries(inputs.map(({ n, i }) => [String(n), i.value.trim()]))
        const res = await invoke<ApplyResult>('partitions:apply', { ops: queue, planId: plan.planId, typed })
        this.current = res.after
        this.queue = []
        this.plan = null
        this.sel = null
        this.render()
        dialog.replaceChildren(el('h2', { text: res.report.ok ? 'Done' : 'Stopped' }), this.reportView(res))
        const ok = el('button', { class: 'btn primary', text: 'Close' })
        ok.addEventListener('click', close)
        dialog.append(el('div', { class: 'pm-qbtns' }, ok))
      } catch (e) {
        if (/disks changed since you reviewed the plan/i.test(errorText(e))) {
          // Show the plan for the disks as they are now; the user has to review and confirm again.
          this.busy = false
          close()
          toast(errorText(e), 'error')
          await this.reviewAgain(queue)
          return
        }
        status.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
        cancel.disabled = false
        check()
      } finally {
        this.busy = false
      }
    })
    this.root.append(overlay)
    ;(inputs[0]?.i ?? go).focus()
  }

  /** Reloads the live layout and re-plans the same queue, or clears it if it no longer fits. */
  private async reviewAgain(queue: Op[]): Promise<void> {
    try {
      this.current = await invoke<StateResult>('partitions:state')
    } catch (e) {
      this.ui.maps.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
      return
    }
    try {
      await this.replan(queue)
    } catch (e) {
      this.queue = []
      this.plan = null
      this.sel = null
      this.render()
      toast(`The queued changes no longer fit the disks and were cleared: ${errorText(e)}`, 'error')
    }
  }

  private reportView(res: ApplyResult): HTMLElement {
    const r = res.report
    const list = el(
      'ol',
      { class: 'pm-steps' },
      ...res.steps.map((s, i) => {
        const n = i + 1
        const mark = n <= r.completed ? '✓ ' : n === r.failedStep ? '✗ ' : '– '
        return el('li', { class: n <= r.completed ? 'good' : n === r.failedStep ? 'bad' : 'muted' }, mark + s + (n > r.completed && n !== r.failedStep ? ' (not run)' : ''))
      })
    )
    return el(
      'div',
      {},
      el('div', {
        class: r.ok ? 'ok-box' : 'error-box',
        text: r.ok ? `All ${res.steps.length} steps finished. The disk map shows the new layout.` : `${r.completed} of ${res.steps.length} steps finished. Step ${r.failedStep ?? '?'} failed: ${r.error}`
      }),
      list,
      r.output ? el('details', {}, el('summary', { text: 'Output' }), el('pre', { class: 'pm-code', text: r.output })) : ''
    )
  }
}

export function createView(): HTMLElement {
  return new PartitionsView().root
}
