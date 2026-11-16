// Clone & Migrate: choose a task, pick source and target, review a plan that names exactly what
// is erased, type the target disk number, then watch progress and the verify result.

import { invoke, onEvent, type WinDisk, type WinPartition } from '../api'
import { el, errorText, formatBytes, toast } from '../util'
import type { JobStatus } from '../../main/modules/clone/index'
import type { PlanRequest, PlanView, SourcePick, TargetPick } from '../../main/modules/clone/planner'
import type { CloneTask } from '../../main/modules/clone/protocol'
import './clone.css'

const TASKS: { id: CloneTask; title: string; text: string }[] = [
  { id: 'clone-disk', title: 'Clone disk', text: 'Copy a whole disk onto another disk.' },
  { id: 'clone-partition', title: 'Clone partition', text: 'Copy one partition into a partition on another disk.' },
  { id: 'create-image', title: 'Create image', text: 'Save a disk or partition as an .img file.' },
  { id: 'restore-image', title: 'Restore image', text: 'Write an .img file back onto a disk.' },
  { id: 'migrate-os', title: 'Migrate OS to SSD', text: 'Move Windows to a new SSD, reading it from a snapshot.' }
]

const PHASE: Record<string, string> = { starting: 'Starting…', copy: 'Copying', verify: 'Verifying', finish: 'Fixing the partition table' }

interface Picks {
  task: CloneTask
  sourceDisk: number | null
  sourcePart: number | null
  wholeDisk: boolean
  imagePath: string | null
  targetDisk: number | null
  targetPart: number | null
  savePath: { path: string; overwrite: boolean } | null
  mode: 'sector' | 'used'
  verify: boolean
}

function duration(sec: number | null): string {
  if (sec === null) return '—'
  if (sec < 60) return `${sec} s`
  const m = Math.floor(sec / 60)
  if (m < 60) return `${m} min ${sec % 60} s`
  return `${Math.floor(m / 60)} h ${m % 60} min`
}

function diskLine(d: WinDisk): string {
  return `Disk ${d.number} · ${d.name} · ${formatBytes(d.size)} · ${d.busType} · ${d.partitionStyle}`
}

function partLine(p: WinPartition): string {
  return [`Partition ${p.number}`, p.letter ? `${p.letter}:` : null, p.label, p.fileSystem ?? p.type, formatBytes(p.size)].filter(Boolean).join(' · ')
}

class CloneView {
  readonly root = el('section', { class: 'module-page clone-page' })
  private body = el('div')
  private disks: WinDisk[] = []
  private picks: Picks | null = null
  private plan: PlanView | null = null
  private request: PlanRequest | null = null
  private status: JobStatus | null = null
  private progressUi: { bar: HTMLElement; phase: HTMLElement; numbers: HTMLElement; log: HTMLElement; cancel: HTMLButtonElement } | null = null

  constructor() {
    this.root.append(
      el(
        'div',
        { class: 'page-head' },
        el('div', { class: 'eyebrow', text: 'Clone & Migrate' }),
        el('h1', { text: 'Copy disks, partitions and images' }),
        el('p', { class: 'lead', text: 'Every job shows exactly what it overwrites before anything is written. DriveKit never writes to the disk Windows runs from.' })
      ),
      this.body
    )
    onEvent<JobStatus>('clone-progress', (s) => {
      if (this.status && s.jobId !== this.status.jobId) return
      this.status = s
      if (s.state === 'starting' || s.state === 'running') this.updateProgress()
      else this.renderResult()
    })
    void this.init()
  }

  private async init(): Promise<void> {
    try {
      const s = await invoke<JobStatus | null>('clone:status')
      if (s && (s.state === 'starting' || s.state === 'running')) {
        this.status = s
        this.renderProgress()
        return
      }
    } catch (e) {
      this.error(e)
    }
    this.renderTasks()
  }

  private error(e: unknown): void {
    toast(errorText(e), 'error')
  }

  private show(...nodes: (Node | null)[]): void {
    this.body.replaceChildren(...nodes.filter((n): n is Node => n !== null))
  }

  // ---------------------------------------------------------------- step 1: task

  private renderTasks(): void {
    this.plan = null
    this.show(
      el('h2', { text: 'What do you want to do?' }),
      el(
        'div',
        { class: 'clone-tasks' },
        ...TASKS.map((t) => {
          const b = el('button', { class: 'clone-task', type: 'button' }, el('strong', { text: t.title }), el('span', { text: t.text }))
          b.addEventListener('click', () => void this.startTask(t.id))
          return b
        })
      )
    )
  }

  private async startTask(task: CloneTask): Promise<void> {
    this.show(el('p', { class: 'hint', text: 'Reading the disk list…' }))
    try {
      this.disks = await invoke<WinDisk[]>('clone:disks')
    } catch (e) {
      this.error(e)
      this.renderTasks()
      return
    }
    const system = this.disks.find((d) => d.isSystem || d.isBoot)
    this.picks = {
      task,
      sourceDisk: task === 'migrate-os' ? (system?.number ?? null) : null,
      sourcePart: null,
      wholeDisk: true,
      imagePath: null,
      targetDisk: null,
      targetPart: null,
      savePath: null,
      mode: task === 'clone-disk' || task === 'migrate-os' || task === 'create-image' ? 'used' : 'sector',
      verify: true
    }
    this.renderPicks()
  }

  // ---------------------------------------------------------------- step 2: source and target

  private radio(name: string, label: string, checked: boolean, disabled: string | null, onPick: () => void): HTMLElement {
    const input = el('input', { type: 'radio', name, checked, disabled: disabled !== null })
    input.addEventListener('change', onPick)
    return el('label', { class: `clone-choice${disabled ? ' off' : ''}` }, input, el('span', { text: label }), disabled ? el('small', { text: disabled }) : null)
  }

  private renderPicks(): void {
    const p = this.picks!
    const t = TASKS.find((x) => x.id === p.task)!
    const rerender = () => this.renderPicks()
    const sourceCard = el('div', { class: 'card' }, el('h3', { text: 'Source (read only)' }))
    const targetCard = el('div', { class: 'card' }, el('h3', { text: 'Target (will be overwritten)' }))

    if (p.task === 'restore-image') {
      const btn = el('button', { class: 'btn', type: 'button', text: p.imagePath ? 'Choose another image…' : 'Choose an image…' })
      btn.addEventListener('click', async () => {
        try {
          const path = await invoke<string | null>('clone:pick-image', 'open')
          if (path) p.imagePath = path
          rerender()
        } catch (e) {
          this.error(e)
        }
      })
      sourceCard.append(el('p', { class: 'hint', text: p.imagePath ?? 'No image chosen.' }), btn)
    } else if (p.task === 'migrate-os') {
      const sys = this.disks.find((d) => d.number === p.sourceDisk)
      sourceCard.append(el('p', { text: sys ? diskLine(sys) : 'Could not find the Windows disk.' }))
    } else {
      if (p.task === 'create-image') {
        const whole = el('input', { type: 'checkbox', checked: p.wholeDisk })
        whole.addEventListener('change', () => {
          p.wholeDisk = whole.checked
          p.sourcePart = null
          rerender()
        })
        sourceCard.append(el('label', { class: 'clone-choice' }, whole, el('span', { text: 'Whole disk (uncheck to image one partition)' })))
      }
      const wantPart = p.task === 'clone-partition' || (p.task === 'create-image' && !p.wholeDisk)
      for (const d of this.disks) {
        sourceCard.append(
          this.radio('src', diskLine(d), p.sourceDisk === d.number, null, () => {
            p.sourceDisk = d.number
            p.sourcePart = null
            if (p.targetDisk === d.number) p.targetDisk = null
            rerender()
          })
        )
        if (wantPart && p.sourceDisk === d.number) {
          const list = el('div', { class: 'clone-parts' })
          for (const part of d.partitions) {
            list.append(
              this.radio('srcpart', partLine(part), p.sourcePart === part.number, null, () => {
                p.sourcePart = part.number
                rerender()
              })
            )
          }
          if (!d.partitions.length) list.append(el('p', { class: 'hint', text: 'This disk has no partitions.' }))
          sourceCard.append(list)
        }
      }
    }

    if (p.task === 'create-image') {
      const btn = el('button', { class: 'btn', type: 'button', text: p.savePath ? 'Change…' : 'Save as…' })
      btn.addEventListener('click', async () => {
        try {
          const name = p.sourceDisk !== null ? `disk${p.sourceDisk}${p.sourcePart !== null ? `-part${p.sourcePart}` : ''}.img` : 'disk.img'
          const r = await invoke<{ path: string; overwrite: boolean } | null>('clone:pick-image', 'save', name)
          if (r) p.savePath = r
          rerender()
        } catch (e) {
          this.error(e)
        }
      })
      targetCard.append(el('p', { class: 'hint', text: p.savePath ? p.savePath.path : 'Save the image on a different disk than the one being copied.' }), btn)
    } else {
      for (const d of this.disks) {
        const why = d.isSystem || d.isBoot ? 'Windows runs from this disk' : d.number === p.sourceDisk ? 'This is the source' : null
        targetCard.append(
          this.radio('dst', diskLine(d), p.targetDisk === d.number, why, () => {
            p.targetDisk = d.number
            p.targetPart = null
            rerender()
          })
        )
        if (p.task === 'clone-partition' && p.targetDisk === d.number && !why) {
          const list = el('div', { class: 'clone-parts' })
          for (const part of d.partitions) {
            list.append(
              this.radio('dstpart', partLine(part), p.targetPart === part.number, null, () => {
                p.targetPart = part.number
                rerender()
              })
            )
          }
          if (!d.partitions.length) list.append(el('p', { class: 'hint', text: 'Create a partition on this disk first.' }))
          targetCard.append(list)
        }
      }
    }

    const opts = el('div', { class: 'card' }, el('h3', { text: 'Options' }))
    if (p.task === 'clone-disk' || p.task === 'create-image') {
      if (p.task === 'clone-disk' || p.wholeDisk) {
        opts.append(
          this.radio('mode', 'Used space: copy partition tables and partitions, skip empty gaps (faster; fits a smaller disk when the partitions fit)', p.mode === 'used', null, () => {
            p.mode = 'used'
          }),
          this.radio('mode', 'Sector by sector: copy every byte, including empty space', p.mode === 'sector', null, () => {
            p.mode = 'sector'
          })
        )
      }
    }
    const verify = el('input', { type: 'checkbox', checked: p.verify })
    verify.addEventListener('change', () => (p.verify = verify.checked))
    opts.append(el('label', { class: 'clone-choice' }, verify, el('span', { text: 'Verify: read everything back afterwards and compare (takes about as long again)' })))

    const back = el('button', { class: 'btn ghost', type: 'button', text: 'Back' })
    back.addEventListener('click', () => this.renderTasks())
    const next = el('button', { class: 'btn primary', type: 'button', text: 'Review plan' })
    next.disabled = this.buildRequest() === null
    next.addEventListener('click', () => void this.loadPlan())

    this.show(el('h2', { text: t.title }), el('p', { class: 'hint', text: t.text }), sourceCard, targetCard, opts, el('div', { class: 'clone-actions' }, back, next))
  }

  private buildRequest(): PlanRequest | null {
    const p = this.picks
    if (!p) return null
    let source: SourcePick | null = null
    let target: TargetPick | null = null
    if (p.task === 'restore-image') source = p.imagePath ? { kind: 'image', path: p.imagePath } : null
    else if (p.sourceDisk !== null) {
      const wantPart = p.task === 'clone-partition' || (p.task === 'create-image' && !p.wholeDisk)
      if (wantPart) source = p.sourcePart !== null ? { kind: 'partition', disk: p.sourceDisk, partition: p.sourcePart } : null
      else source = { kind: 'disk', disk: p.sourceDisk }
    }
    if (p.task === 'create-image') target = p.savePath ? { kind: 'file', path: p.savePath.path, overwrite: p.savePath.overwrite } : null
    else if (p.targetDisk !== null) {
      if (p.task === 'clone-partition') target = p.targetPart !== null ? { kind: 'partition', disk: p.targetDisk, partition: p.targetPart } : null
      else target = { kind: 'disk', disk: p.targetDisk }
    }
    if (!source || !target) return null
    return { task: p.task, source, target, mode: p.mode, verify: p.verify }
  }

  // ---------------------------------------------------------------- step 3: plan and confirmation

  private async loadPlan(): Promise<void> {
    const req = this.buildRequest()
    if (!req) return
    this.show(el('p', { class: 'hint', text: 'Planning…' }))
    try {
      this.plan = await invoke<PlanView>('clone:plan', req)
      this.request = req
      this.renderPlan()
    } catch (e) {
      this.error(e)
      this.renderPicks()
    }
  }

  private renderPlan(): void {
    const plan = this.plan!
    const parts: (Node | null)[] = [el('h2', { text: 'Review the plan' })]
    parts.push(
      el(
        'div',
        { class: 'card' },
        el('div', { class: 'clone-kv' }, el('span', { text: 'From' }), el('strong', { text: plan.sourceTitle })),
        el('div', { class: 'clone-kv' }, el('span', { text: 'To' }), el('strong', { text: plan.targetTitle })),
        el('div', { class: 'clone-kv' }, el('span', { text: 'Needs' }), el('strong', { text: `${formatBytes(plan.requiredSize)}${plan.estimate ? ' (estimated from Windows’ partition list)' : ''} of ${formatBytes(plan.targetSize)}` })),
        el('ul', { class: 'clone-list' }, ...plan.copy.map((c) => el('li', { text: c })))
      )
    )
    if (plan.erase) {
      parts.push(el('div', { class: 'error-box clone-erase' }, el('strong', { text: plan.erase.title }), plan.erase.items.length ? el('ul', {}, ...plan.erase.items.map((i) => el('li', { text: i }))) : null))
    }
    for (const b of plan.blockers) parts.push(el('div', { class: 'error-box', text: b }))
    for (const w of plan.warnings) parts.push(el('div', { class: 'warn-box', text: w }))
    if (plan.alignment) {
      const rows = plan.alignment.items.map((i) =>
        el('tr', {}, el('td', { text: String(i.index) }), el('td', { text: formatBytes(i.offset) }), el('td', { class: i.aligned ? 'good' : 'bad', text: i.aligned ? 'Aligned to 1 MiB' : `Off by ${i.remainder} bytes` }))
      )
      parts.push(
        el(
          'div',
          { class: 'card' },
          el('h3', { text: 'SSD alignment' }),
          el('table', { class: 'grid' }, el('thead', {}, el('tr', {}, el('th', { text: 'Partition' }), el('th', { text: 'Starts at' }), el('th', { text: 'Alignment' }))), el('tbody', {}, ...rows))
        )
      )
    }
    if (plan.resizeCommand) {
      parts.push(
        el(
          'div',
          { class: 'card' },
          el('h3', { text: 'Use the extra space afterwards' }),
          el('p', { class: 'hint', text: 'The target is bigger. After the copy, grow the last partition with this PowerShell command (as administrator). Check the partition number with Get-Partition first; a recovery partition after it blocks growing.' }),
          el('code', { class: 'clone-code', text: plan.resizeCommand })
        )
      )
    }

    const start = el('button', { class: 'btn primary', type: 'button', text: plan.confirmText ? `Erase disk ${plan.confirmText} and start` : 'Start' })
    const back = el('button', { class: 'btn ghost', type: 'button', text: 'Back' })
    back.addEventListener('click', () => this.renderPicks())
    let typed = ''
    const ready = () => plan.blockers.length === 0 && (plan.confirmText === null || typed.trim() === plan.confirmText)
    start.disabled = !ready()
    if (plan.confirmText !== null && !plan.blockers.length) {
      const input = el('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: plan.confirmText })
      input.addEventListener('input', () => {
        typed = input.value
        start.disabled = !ready()
      })
      parts.push(el('label', { class: 'field clone-confirm' }, el('span', { text: `Type the target disk number (${plan.confirmText}) to confirm that everything listed in red is erased` }), input))
    }
    start.addEventListener('click', async () => {
      start.disabled = true
      try {
        // planId ties the start to this exact plan: the app refuses it if the disks changed since.
        const r = await invoke<{ jobId: number }>('clone:start', this.request, typed, plan.planId)
        this.status = { jobId: r.jobId, state: 'starting', phase: 'starting', done: 0, total: 0, bytesPerSec: 0, etaSec: null, log: [], result: null, error: null, task: plan.job.task, startedAt: Date.now(), usesWriter: plan.usesWriter, resizeCommand: plan.resizeCommand }
        this.renderProgress()
      } catch (e) {
        this.error(e)
        start.disabled = !ready()
      }
    })
    parts.push(el('div', { class: 'clone-actions' }, back, start))
    this.show(...parts)
  }

  // ---------------------------------------------------------------- step 4: progress

  private renderProgress(): void {
    const fill = el('div', { class: 'bar-fill' })
    const cancel = el('button', { class: 'btn', type: 'button', text: 'Cancel' })
    cancel.addEventListener('click', async () => {
      if (!this.status) return
      cancel.disabled = true
      try {
        await invoke('clone:cancel', this.status.jobId)
      } catch (e) {
        this.error(e)
        cancel.disabled = false
      }
    })
    this.progressUi = { bar: fill, phase: el('div', { class: 'stage' }), numbers: el('div', { class: 'found' }), log: el('ul', { class: 'clone-log' }), cancel }
    const u = this.progressUi
    this.show(
      el('h2', { text: TASKS.find((t) => t.id === this.status?.task)?.title ?? 'Working' }),
      el('div', { class: 'card' }, u.phase, el('div', { class: 'bar clone-bar' }, fill), u.numbers),
      el('p', { class: 'hint', text: 'Keep DriveKit open and the disks connected until this finishes. Cancelling leaves the target partly written.' }),
      u.log,
      el('div', { class: 'clone-actions' }, cancel)
    )
    this.updateProgress()
  }

  private updateProgress(): void {
    const s = this.status
    if (!s) return
    if (!this.progressUi || !this.progressUi.bar.isConnected) this.renderProgress()
    const u = this.progressUi!
    const pct = s.total > 0 ? Math.min(100, (s.done / s.total) * 100) : 0
    u.bar.style.width = `${pct.toFixed(1)}%`
    u.phase.textContent = `${PHASE[s.phase] ?? s.phase}${s.total ? ` · ${pct.toFixed(1)}%` : ''}`
    u.numbers.textContent = s.total ? `${formatBytes(s.done)} of ${formatBytes(s.total)} · ${formatBytes(s.bytesPerSec)}/s · ${duration(s.etaSec)} left` : ''
    u.log.replaceChildren(...s.log.slice(-8).map((l) => el('li', { text: l })))
  }

  // ---------------------------------------------------------------- step 5: result

  private renderResult(): void {
    const s = this.status!
    this.progressUi = null
    const r0 = s.result
    const failedHeading = r0?.verify?.mismatches.length ? 'Verification failed' : r0?.imageCheck === 'mismatch' ? 'The image is damaged' : 'Failed'
    const parts: (Node | null)[] = [el('h2', { text: s.state === 'done' ? 'Finished' : s.state === 'cancelled' ? 'Cancelled' : failedHeading })]
    if (s.state === 'failed') parts.push(el('div', { class: 'error-box', text: s.error ?? 'The job failed.' }))
    const r = s.result
    if (r) {
      if (r.cancelled) parts.push(el('div', { class: 'warn-box', text: 'The copy was stopped. The target holds a partial copy and is not usable as it is.' }))
      const lines: string[] = [`Copied ${formatBytes(r.bytesCopied)}${r.bytesSkipped ? `, skipped ${formatBytes(r.bytesSkipped)} of empty space` : ''}.`]
      if (r.gpt) lines.push(r.gpt.problems.length ? `Partition table problems: ${r.gpt.problems.join('; ')}` : 'The backup GPT was moved to the end of the target and checks out.')
      if (r.sidecarPath) lines.push(`Description saved to ${r.sidecarPath}`)
      if (r.sha256) lines.push(`SHA-256: ${r.sha256}`)
      if (r.targetOffline) lines.push('The new disk was left offline on purpose. Shut down, swap the disks or choose the new one as boot disk, then start Windows.')
      parts.push(el('div', { class: 'card' }, el('ul', { class: 'clone-list' }, ...lines.map((l) => el('li', { text: l })))))
      if (r.verify) {
        const bad = r.verify.mismatches.length
        parts.push(
          bad
            ? el('div', { class: 'error-box', text: `Verify found ${bad} chunk(s) that differ on the target (first at byte ${r.verify.mismatches[0]!.offset}). Do not rely on this copy; the target disk may be failing.` })
            : el('div', { class: 'ok-box', text: `Verified: all ${formatBytes(r.verify.bytes)} read back identical.` })
        )
      }
      if (r.imageCheck === 'ok') parts.push(el('div', { class: 'ok-box', text: 'The image matched its recorded SHA-256.' }))
      if (r.imageCheck === 'mismatch') parts.push(el('div', { class: 'error-box', text: 'The image did not match its recorded SHA-256: it changed or was damaged after it was made.' }))
      if (s.resizeCommand && !r.cancelled) {
        parts.push(el('div', { class: 'card' }, el('h3', { text: 'Use the extra space' }), el('code', { class: 'clone-code', text: s.resizeCommand })))
      }
    }
    if (s.log.length) parts.push(el('ul', { class: 'clone-log' }, ...s.log.map((l) => el('li', { text: l }))))
    const again = el('button', { class: 'btn primary', type: 'button', text: 'Start over' })
    again.addEventListener('click', () => this.renderTasks())
    parts.push(el('div', { class: 'clone-actions' }, again))
    this.show(...parts)
  }
}

export function createView(): HTMLElement {
  return new CloneView().root
}
