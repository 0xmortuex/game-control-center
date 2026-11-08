// Bootable Media: checklist (ADK, WinPE add-on, Node.js, rescue tool), target, plan, build.

import { invoke, onEvent } from '../api'
import { el, errorText, formatBytes } from '../util'
import './bootable.css'

interface UsbCandidate {
  diskNumber: number
  name: string
  size: number
  uniqueId: string
  serialNumber: string
  letters: string[]
}

/** What main checks to make sure the disk erased is the one shown here. */
const identity = (d: UsbCandidate) => ({ uniqueId: d.uniqueId, serialNumber: d.serialNumber, size: d.size })

interface Status {
  adk: { kitsRoot: string | null; deploymentTools: boolean; winpe: boolean; missing: string[] }
  node: { path: string; version: string; supported: boolean } | null
  cli: { path: string; exists: boolean }
  usb: UsbCandidate[]
  usbError: string | null
  systemLetter: string
  building: boolean
  installingAdk: boolean
}

interface AdkInstallProgress {
  step: number
  total: number
  label: string
  line?: string
}

interface PlanStep {
  title: string
  detail: string
  command: string
}

interface Plan {
  steps: PlanStep[]
  warnings: string[]
  destructive: boolean
  /** Hash of the previewed script; the build is refused if it would run anything else. */
  planId: string
}

interface Progress {
  phase: 'admin' | 'step' | 'done' | 'failed'
  step?: number
  total?: number
  title?: string
  message?: string
}

type Target = { kind: 'iso'; path: string | null } | { kind: 'usb'; disk: UsbCandidate | null }

export function createView(): HTMLElement {
  const root = el('section', { class: 'module-page bootable' })
  let status: Status | null = null
  let target: Target = { kind: 'iso', path: null }
  let plan: Plan | null = null
  let running = false
  let installing = false
  const installStage = el('div', { class: 'hint' })

  const checklist = el('div', { class: 'card' })
  const targetCard = el('div', { class: 'card' })
  const planCard = el('div', { class: 'card', hidden: true })
  const progressCard = el('div', { class: 'card', hidden: true })

  root.append(
    el(
      'div',
      { class: 'page-head' },
      el('h1', { text: 'Bootable Media' }),
      el('p', { class: 'lead', text: 'Make a rescue USB drive or ISO that starts the PC into Windows PE and recovers files when Windows itself won\'t start.' })
    ),
    checklist,
    targetCard,
    planCard,
    progressCard
  )

  const ready = () => !!status && status.adk.deploymentTools && status.adk.winpe && !!status.node?.supported && status.cli.exists

  // ---------------------------------------------------------------- checklist

  const item = (ok: boolean, title: string, detail: string, help?: Node) =>
    el('li', { class: ok ? 'ok' : 'missing' }, el('span', { class: 'mark', text: ok ? '✓' : '✗' }), el('div', {}, el('strong', { text: title }), el('div', { class: 'hint', text: detail }), help ?? null))

  const renderChecklist = () => {
    checklist.replaceChildren()
    checklist.append(el('h2', { text: 'What you need' }))
    if (!status) {
      checklist.append(el('div', { class: 'loading', text: 'Checking…' }))
      return
    }
    const s = status
    const adkLink = el('button', { class: 'btn small', text: 'Open the ADK download page' })
    adkLink.addEventListener('click', () => void invoke('bootable:open-adk-page').catch((e) => showError(checklist, e)))
    const adkHelp = el(
      'div',
      { class: 'help' },
      el('p', { class: 'hint', text: 'Both downloads are free from Microsoft. In the ADK installer, the "Deployment Tools" feature is enough. Then run the separate "Windows PE add-on" installer.' }),
      adkLink,
      installAdkBlock()
    )
    const missingList = s.adk.missing.length && s.adk.kitsRoot ? el('ul', { class: 'missing-files' }, ...s.adk.missing.map((m) => el('li', { text: m }))) : null
    const recheck = el('button', { class: 'btn small ghost', text: 'Check again' })
    recheck.addEventListener('click', () => void refresh())
    checklist.append(
      el(
        'ul',
        { class: 'checklist' },
        item(s.adk.deploymentTools, 'Windows ADK (Deployment Tools)', s.adk.kitsRoot ? `Installed in ${s.adk.kitsRoot}` : 'Not installed.', s.adk.deploymentTools ? undefined : adkHelp),
        item(
          s.adk.winpe,
          'Windows PE add-on',
          s.adk.winpe ? '64-bit WinPE and its optional components were found.' : 'Not installed. It is a separate download on the same page as the ADK.',
          s.adk.winpe ? undefined : el('div', {}, s.adk.deploymentTools ? adkHelp : null, missingList)
        ),
        item(
          !!s.node?.supported,
          'Node.js runtime',
          s.node ? `${s.node.path} (${s.node.version})${s.node.supported ? '' : ': version 18 or newer is needed'}` : 'No node.exe on PATH.',
          s.node?.supported
            ? undefined
            : el('p', { class: 'hint', text: 'Install Node.js LTS from nodejs.org (the Windows x64 installer adds node.exe to PATH), then restart DriveKit. The rescue tool runs on this standalone node.exe because DriveKit itself (Electron) cannot run on WinPE.' })
        ),
        item(s.cli.exists, 'DriveKit rescue tool', s.cli.exists ? s.cli.path : `Not found at ${s.cli.path}. This DriveKit build does not include it.`)
      ),
      recheck
    )
  }

  // ---------------------------------------------------------------- install ADK with winget

  function installAdkBlock(): HTMLElement {
    const btn = el('button', { class: 'btn small primary', text: installing ? 'Installing…' : 'Install ADK for me', disabled: installing || running })
    btn.addEventListener('click', () => void installAdk())
    return el(
      'div',
      { class: 'help' },
      el('p', {
        class: 'hint',
        text: 'Or let DriveKit install them with winget. This downloads several GB from Microsoft (only the Deployment Tools and the Windows PE add-on, version 10.1.26100.9457) and can take a long time. Windows asks for administrator permission for each installer. Nothing is downloaded until you click.'
      }),
      btn,
      installStage
    )
  }

  onEvent<AdkInstallProgress>('bootable-adk-progress', (p) => {
    installStage.textContent = `Step ${p.step} of ${p.total}: ${p.label}${p.line ? ` · ${p.line}` : ''}`
  })

  const installAdk = async () => {
    installing = true
    installStage.textContent = 'Starting winget…'
    renderChecklist()
    try {
      await invoke('bootable:install-adk')
      installStage.textContent = ''
    } catch (e) {
      installing = false
      await refresh()
      installStage.textContent = ''
      showError(checklist, e)
      return
    }
    installing = false
    await refresh()
  }

  // ---------------------------------------------------------------- target

  const renderTarget = () => {
    targetCard.replaceChildren(el('h2', { text: 'Make' }))
    const radio = (kind: 'iso' | 'usb', title: string, hint: string) => {
      const r = el('input', { type: 'radio', name: 'bootable-target', checked: target.kind === kind })
      r.addEventListener('change', () => {
        target = kind === 'iso' ? { kind: 'iso', path: null } : { kind: 'usb', disk: null }
        plan = null
        renderTarget()
        renderPlan()
      })
      return el('label', { class: 'option' }, r, el('span', {}, el('strong', { text: title }), el('small', { text: hint })))
    }
    targetCard.append(
      el('div', { class: 'options' }, radio('iso', 'ISO file', 'Burn to a DVD, boot in a virtual machine, or write to USB later with another tool.'), radio('usb', 'USB drive', 'The drive is erased completely.'))
    )
    if (target.kind === 'iso') {
      const t = target
      const pathText = el('code', { class: 'path', text: t.path ?? 'No file chosen' })
      const choose = el('button', { class: 'btn', text: 'Choose file…' })
      choose.addEventListener('click', async () => {
        try {
          const p = await invoke<string | null>('bootable:pick-iso')
          if (p) {
            t.path = p
            plan = null
            renderTarget()
            renderPlan()
          }
        } catch (e) {
          showError(targetCard, e)
        }
      })
      targetCard.append(el('div', { class: 'row' }, choose, pathText))
    } else {
      const t = target
      const usb = status?.usb ?? []
      if (status?.usbError) targetCard.append(el('div', { class: 'error-box', text: status.usbError }))
      if (!usb.length) {
        targetCard.append(el('p', { class: 'hint', text: 'No removable USB drive found. Plug one in and click "Check again". Fixed disks, external hard disks and the Windows disk are never offered.' }))
      } else {
        const sel = el('select', {}, el('option', { value: '', text: 'Choose a USB drive…' }), ...usb.map((d) => el('option', { value: String(d.diskNumber), text: `${d.letters.map((l) => `${l}:`).join(' ')}  ${d.name}  (${formatBytes(d.size)}, disk ${d.diskNumber})`, selected: t.disk?.diskNumber === d.diskNumber })))
        sel.addEventListener('change', () => {
          t.disk = usb.find((d) => String(d.diskNumber) === sel.value) ?? null
          plan = null
          renderPlan()
        })
        targetCard.append(el('label', { class: 'field' }, 'USB drive', sel))
      }
    }
    const show = el('button', { class: 'btn primary', text: 'Show the plan', disabled: !ready() || running })
    show.addEventListener('click', () => void loadPlan())
    targetCard.append(el('div', { class: 'row actions' }, show, ready() ? null : el('span', { class: 'hint', text: 'Install the missing items above first.' })))
  }

  const targetArg = () => {
    if (target.kind === 'iso') {
      if (!target.path) throw new Error('Choose where to save the ISO file')
      return { kind: 'iso', path: target.path }
    }
    if (!target.disk) throw new Error('Choose a USB drive')
    return { kind: 'usb', letter: target.disk.letters[0], diskNumber: target.disk.diskNumber, identity: identity(target.disk) }
  }

  const loadPlan = async () => {
    try {
      plan = await invoke<Plan>('bootable:plan', targetArg())
      renderPlan()
    } catch (e) {
      plan = null
      renderPlan()
      showError(targetCard, e)
    }
  }

  // ---------------------------------------------------------------- plan + confirm

  const renderPlan = () => {
    planCard.replaceChildren()
    planCard.hidden = !plan
    if (!plan) return
    const p = plan
    planCard.append(
      el('h2', { text: 'What will happen' }),
      el('p', { class: 'hint', text: 'These steps run in one administrator task (Windows asks for permission). It takes about 5 to 15 minutes.' }),
      el('ol', { class: 'steps' }, ...p.steps.map((s) => el('li', {}, el('strong', { text: s.title }), el('div', { class: 'hint', text: s.detail }), el('code', { text: s.command }))))
    )
    for (const w of p.warnings) planCard.append(el('div', { class: 'warn-box', text: w }))
    const start = el('button', { class: p.destructive ? 'btn danger' : 'btn primary', text: p.destructive ? 'Erase the USB drive and build' : 'Build the ISO', disabled: running })
    if (p.destructive && target.kind === 'usb' && target.disk) {
      const letter = target.disk.letters[0]!
      const disk = target.disk
      const input = el('input', { type: 'text', maxlength: 2, placeholder: letter, autocomplete: 'off', spellcheck: 'false' })
      start.disabled = true
      input.addEventListener('input', () => (start.disabled = running || input.value.trim().replace(/:$/, '').toUpperCase() !== letter))
      planCard.append(
        el('div', { class: 'error-box' }, `Everything on disk ${disk.diskNumber} "${disk.name}" (${disk.letters.map((l) => `${l}:`).join(' ')}, ${formatBytes(disk.size)}) will be erased.`),
        el('label', { class: 'field' }, `Type ${letter} to confirm`, input)
      )
      start.addEventListener('click', () => void runBuild(() => invoke('bootable:build-usb', letter, disk.diskNumber, input.value, identity(disk), p.planId)))
    } else if (target.kind === 'iso' && target.path) {
      const path = target.path
      start.addEventListener('click', () => void runBuild(() => invoke('bootable:build-iso', path, p.planId)))
    }
    planCard.append(el('div', { class: 'row actions' }, start))
  }

  // ---------------------------------------------------------------- build

  const bar = el('div', { class: 'bar' }, el('div', { class: 'bar-fill' }))
  const stage = el('div', { class: 'stage' })
  const outcome = el('div', {})

  onEvent<Progress>('bootable-progress', (p) => {
    if (p.phase === 'admin') stage.textContent = p.message ?? 'Waiting for administrator permission…'
    if (p.phase === 'step') {
      if (p.title) stage.textContent = `Step ${p.step} of ${p.total}: ${p.title}`
      else if (p.message) stage.textContent = p.message
      if (p.step && p.total) (bar.firstChild as HTMLElement).style.width = `${Math.round(((p.step - 1) / p.total) * 100)}%`
    }
  })

  const runBuild = async (go: () => Promise<unknown>) => {
    running = true
    renderTarget()
    renderPlan()
    progressCard.hidden = false
    ;(bar.firstChild as HTMLElement).style.width = '0%'
    stage.textContent = 'Starting…'
    outcome.replaceChildren()
    progressCard.replaceChildren(el('h2', { text: 'Building' }), stage, el('div', { class: 'progress' }, bar), outcome)
    try {
      const r = (await go()) as { warnings: string[] }
      ;(bar.firstChild as HTMLElement).style.width = '100%'
      stage.textContent = 'Finished'
      const how =
        target.kind === 'iso'
          ? `The ISO is ready: ${target.path}.`
          : 'The USB drive is ready.'
      outcome.append(
        el('div', { class: 'ok-box' }, el('strong', { text: how }), el('p', { text: 'Start the broken PC from it (usually F12, F8 or Esc at power-on opens the boot menu; Secure Boot can stay on). DriveKit\'s menu appears after a short wait. Save recovered files to a different drive than the one you recover from.' })),
        ...r.warnings.map((w) => el('div', { class: 'warn-box', text: w }))
      )
    } catch (e) {
      stage.textContent = 'Failed'
      outcome.append(el('div', { class: 'error-box error-text', text: errorText(e) }))
    } finally {
      running = false
      renderTarget()
      renderPlan()
    }
  }

  // ---------------------------------------------------------------- helpers

  function showError(card: HTMLElement, e: unknown) {
    card.querySelector(':scope > .error-box.transient')?.remove()
    card.append(el('div', { class: 'error-box transient', text: errorText(e) }))
  }

  const refresh = async () => {
    status = null
    renderChecklist()
    try {
      status = await invoke<Status>('bootable:status')
      running = running || status.building
      installing = installing || status.installingAdk
      if (target.kind === 'usb' && target.disk && !status.usb.some((d) => d.diskNumber === (target as { disk: UsbCandidate }).disk.diskNumber && d.uniqueId === (target as { disk: UsbCandidate }).disk.uniqueId)) {
        target = { kind: 'usb', disk: null }
        plan = null
      }
    } catch (e) {
      checklist.replaceChildren(el('h2', { text: 'What you need' }))
      showError(checklist, e)
      return
    }
    renderChecklist()
    renderTarget()
    renderPlan()
  }

  renderChecklist()
  renderTarget()
  void refresh()
  return root
}
