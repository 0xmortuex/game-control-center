// PC Transfer view. Screens: choose role -> send (pick items, check sizes, connect, progress, result)
// or receive (code + addresses, offer review, progress, result) -> reinstall apps (winget list with
// checkboxes, per-app progress). All work runs in the main process through "transfer:" channels;
// this file only renders.

import { invoke, onEvent } from '../api'
import { el, errorText, formatBytes, toast } from '../util'
import type { FileProblem, Offer, Progress, ReceiveResult, SendResult } from '../../engine/transfer/protocol'
import type { AppList, InstallProgress, InstallResult } from '../../engine/transfer/winget'
import './transfer.css'

interface ReceiveInfo {
  port: number
  code: string
  addresses: string[]
  failures: number
  maxAttempts: number
  locked: boolean
}

interface Sources {
  folders: { id: string; label: string; path: string }[]
  bookmarks: string[]
  host: string
}

interface ScannedItem {
  kind: 'folder' | 'bookmarks' | 'apps'
  label: string
  files: number
  bytes: number
  problems: string[]
}

type ProgressEvent = Progress & { role: 'send' | 'receive' }
type AppsSummary = { count: number; manual: number } | { error: string } | null
type DoneEvent = { role: 'receive'; result: ReceiveResult; apps: AppsSummary } | { role: 'send'; result: SendResult }

const INSTALL_STATE: Record<InstallProgress['state'], string> = {
  installing: 'Installing…',
  installed: 'Installed',
  'already-installed': 'Already installed',
  'needs-admin': 'Needs administrator',
  failed: 'Failed',
  skipped: 'Not installed'
}

const STAGES: Record<string, string> = {
  connecting: 'Connecting to the new PC…',
  pairing: 'Checking the pairing code…',
  waiting: 'Waiting for the new PC to accept…',
  sending: 'Sending…'
}

export function createView(): HTMLElement {
  const root = el('section', { class: 'module-page transfer' })
  const body = el('div')
  root.append(
    el(
      'div',
      { class: 'page-head' },
      el('div', { class: 'eyebrow', text: 'PC Transfer' }),
      el('h1', { text: 'Move your files to a new PC' }),
      el('p', { class: 'lead', text: 'Directly between two PCs on the same network, both running DriveKit. Encrypted, no cloud, no account.' })
    ),
    body
  )

  let mode: 'choose' | 'send' | 'receive' | 'apps' = 'choose'
  // Per-screen hooks for pushed events; replaced whenever a screen is drawn.
  let onProgress: ((p: ProgressEvent) => void) | null = null
  let onDone: ((d: DoneEvent) => void) | null = null
  let onOffer: ((o: Offer) => void) | null = null
  let onAttempt: ((a: { failures: number; locked: boolean; message: string }) => void) | null = null
  let onStage: ((s: string) => void) | null = null
  let onAppProgress: ((p: InstallProgress) => void) | null = null
  let detachTimer: number | undefined

  onEvent<ProgressEvent>('transfer-progress', (p) => onProgress?.(p))
  onEvent<DoneEvent>('transfer-done', (d) => onDone?.(d))
  onEvent<Offer>('transfer-offer', (o) => onOffer?.(o))
  onEvent<{ failures: number; locked: boolean; message: string }>('transfer-attempt', (a) => onAttempt?.(a))
  onEvent<{ stage: string }>('transfer-stage', (s) => onStage?.(s.stage))
  onEvent<InstallProgress>('transfer-app-progress', (p) => onAppProgress?.(p))

  const clearHooks = () => {
    onProgress = onDone = onOffer = onAttempt = onStage = null
    onAppProgress = null
    window.clearInterval(detachTimer)
  }

  const back = (beforeLeave?: () => Promise<void>) => {
    const b = el('button', { class: 'btn ghost small', text: '← Back' })
    b.addEventListener('click', async () => {
      try {
        await beforeLeave?.()
      } catch (e) {
        toast(errorText(e), 'error')
      }
      showChoose()
    })
    return b
  }

  const progressBlock = () => {
    const fill = el('div', { class: 'bar-fill' })
    const text = el('div', { class: 'stage' })
    const current = el('div', { class: 'tx-current' })
    const box = el('div', { class: 'card' }, text, el('div', { class: 'bar tx-bar' }, fill), current)
    const update = (p: Progress) => {
      const pct = p.totalBytes ? Math.min(100, (p.bytes / p.totalBytes) * 100) : p.totalFiles ? (p.files / p.totalFiles) * 100 : 0
      fill.style.width = `${pct.toFixed(1)}%`
      text.textContent = `${p.files} of ${p.totalFiles} files · ${formatBytes(p.bytes)} of ${formatBytes(p.totalBytes)}`
      current.textContent = p.current
    }
    return { box, update, text }
  }

  const problemList = (title: string, list: FileProblem[]) => {
    if (!list.length) return null
    return el(
      'details',
      { class: 'tx-problems' },
      el('summary', { text: `${title} (${list.length})` }),
      el('ul', {}, ...list.slice(0, 500).map((f) => el('li', {}, el('span', { class: 'tx-path', text: f.path }), ' — ', el('span', { class: 'muted', text: f.error }))))
    )
  }

  // ------------------------------------------------------------------ choose

  function showChoose(): void {
    clearHooks()
    mode = 'choose'
    const pick = (title: string, hint: string, go: () => void) => {
      const b = el('button', { class: 'tx-role card' }, el('strong', { text: title }), el('span', { class: 'hint', text: hint }))
      b.addEventListener('click', go)
      return b
    }
    body.replaceChildren(
      el(
        'div',
        { class: 'tx-roles' },
        pick('This is the old PC (send)', 'Pick folders, bookmarks and the list of your apps, then send them to the new PC.', showSend),
        pick('This is the new PC (receive)', 'Get a pairing code and wait for the old PC to connect. You review everything before it is saved.', showReceive)
      ),
      el(
        'div',
        { class: 'card' },
        el('strong', { text: 'What moves, and what does not' }),
        el(
          'ul',
          { class: 'tx-list' },
          el('li', { text: 'Your folders: Desktop, Documents, Pictures, Music, Videos, Downloads, or any folder you choose.' }),
          el('li', { text: 'Browser bookmarks: Chrome and Edge "Bookmarks" files and Firefox places.sqlite, copied into a "Browser bookmarks" folder. They are not merged into the new PC\'s browsers; import them from there.' }),
          el('li', { text: 'Installed apps: DriveKit does not copy programs. Apps are spread over Program Files, the registry, services and licences, and copied files rarely work. Instead the new PC can reinstall the apps you tick from their official sources with winget, and you get a list (name, version, publisher) of the rest.' }),
          el('li', { text: 'App settings are not transferred: DriveKit only writes into the folder you choose on the new PC.' }),
          el('li', { text: 'Wi-Fi networks are not transferred: exporting them would include the passwords. Join your networks again on the new PC.' })
        ),
        el('p', { class: 'hint', text: 'Files never leave your local network. The two PCs pair with a one-time code; everything is encrypted and checked on the way.' })
      )
    )
  }

  // ------------------------------------------------------------------ receive

  function showReceive(): void {
    clearHooks()
    mode = 'receive'
    let stage: 'waiting' | 'offer' | 'receiving' | 'done' = 'waiting'
    let maxAttempts = 5
    const stop = async () => {
      await invoke('transfer:receive-stop')
    }
    const status = el('div', { class: 'tx-attempts hint' })
    const codeEl = el('div', { class: 'tx-code' })
    const addrList = el('ul', { class: 'tx-addr' })
    const lockBox = el('div')
    const newCode = el('button', { class: 'btn small', text: 'New code' })
    const waiting = el(
      'div',
      { class: 'card' },
      el('div', { class: 'stage', text: 'Pairing code' }),
      codeEl,
      el('div', { class: 'stage', text: 'Address (enter one of these on the old PC)' }),
      addrList,
      el('p', { class: 'hint', text: 'On the old PC, open DriveKit › PC Transfer › "This is the old PC", then enter an address and this code. The code works once.' }),
      el('div', { class: 'row' }, newCode, status),
      lockBox
    )
    const offerArea = el('div')
    const prog = progressBlock()
    const result = el('div')
    body.replaceChildren(
      el('div', { class: 'row' }, back(stop)),
      el('div', { class: 'warn-box tx-note', text: 'The first time, Windows Firewall may ask whether DriveKit may use the network. Allow it on private networks, or the old PC will not be able to connect.' }),
      waiting,
      offerArea,
      result
    )

    const render = (i: ReceiveInfo) => {
      maxAttempts = i.maxAttempts
      codeEl.textContent = i.code
      addrList.replaceChildren(
        ...(i.addresses.length
          ? i.addresses.map((a) => el('li', { text: `${a}:${i.port}` }))
          : [el('li', { class: 'error-text', text: 'No local network connection found. Connect this PC to the same Wi-Fi or network as the old PC.' })])
      )
      status.textContent = i.failures ? `Wrong codes tried: ${i.failures} of ${i.maxAttempts}` : ''
      lockBox.replaceChildren(i.locked ? el('div', { class: 'error-box', text: 'Too many wrong codes were tried, so this code no longer works. Get a new code to continue.' }) : '')
    }

    newCode.addEventListener('click', async () => {
      try {
        render(await invoke<ReceiveInfo>('transfer:new-code'))
      } catch (e) {
        toast(errorText(e), 'error')
      }
    })

    onAttempt = (a) => {
      status.textContent = `Wrong codes tried: ${a.failures} of ${maxAttempts}`
      if (a.locked) lockBox.replaceChildren(el('div', { class: 'error-box', text: 'Too many wrong codes were tried, so this code no longer works. Get a new code to continue.' }))
    }

    onOffer = (offer) => {
      stage = 'offer'
      waiting.remove()
      showOffer(offer)
    }

    const showOffer = (offer: Offer) => {
      let dest: string | null = null
      const destText = el('span', { class: 'tx-path', text: 'No folder chosen' })
      const freeText = el('span', { class: 'hint' })
      const err = el('div')
      const choose = el('button', { class: 'btn', text: 'Choose folder…' })
      const accept = el('button', { class: 'btn primary', text: 'Accept and receive', disabled: true })
      const decline = el('button', { class: 'btn', text: 'Decline' })
      choose.addEventListener('click', async () => {
        try {
          const d = await invoke<string | null>('transfer:pick-folder', 'Where should the transferred files go?')
          if (!d) return
          dest = d
          destText.textContent = d
          const free = await invoke<number>('transfer:free-space', d)
          freeText.textContent = `${formatBytes(free)} free`
          freeText.className = free < offer.totalBytes ? 'error-text' : 'hint'
          accept.disabled = false
        } catch (e) {
          err.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
        }
      })
      accept.addEventListener('click', async () => {
        if (!dest) return
        accept.disabled = decline.disabled = choose.disabled = true
        err.replaceChildren()
        try {
          await invoke('transfer:accept', dest)
          stage = 'receiving'
          offerArea.replaceChildren(prog.box)
          prog.text.textContent = 'Receiving…'
        } catch (e) {
          // e.g. not enough free space: let the user pick another folder or decline.
          err.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
          accept.disabled = decline.disabled = choose.disabled = false
        }
      })
      decline.addEventListener('click', async () => {
        try {
          await invoke('transfer:reject')
        } catch (e) {
          toast(errorText(e), 'error')
        }
      })
      offerArea.replaceChildren(
        el(
          'div',
          { class: 'card' },
          el('strong', { text: `${offer.from} wants to send:` }),
          el(
            'table',
            { class: 'grid' },
            el('thead', {}, el('tr', {}, el('th', { text: 'Item' }), el('th', { text: 'Files' }), el('th', { text: 'Size' }))),
            el(
              'tbody',
              {},
              ...offer.items.map((i) => el('tr', {}, el('td', { text: i.label }), el('td', { text: String(i.files) }), el('td', { text: formatBytes(i.bytes) }))),
              el('tr', { class: 'tx-total' }, el('td', { text: 'Total' }), el('td', { text: String(offer.totalFiles) }), el('td', { text: formatBytes(offer.totalBytes) }))
            )
          ),
          el('label', { class: 'field' }, 'Save into', el('div', { class: 'row' }, choose, destText, freeText)),
          el('p', { class: 'hint', text: 'Files go only into this folder. Nothing is overwritten: if a file already exists, the new one is saved as "name (1)". DriveKit will not accept more data than shown here.' }),
          err,
          el('div', { class: 'row tx-actions' }, accept, decline)
        )
      )
    }

    onProgress = (p) => p.role === 'receive' && prog.update(p)

    onDone = (d) => {
      if (d.role !== 'receive') return
      stage = 'done'
      window.clearInterval(detachTimer)
      waiting.remove()
      offerArea.replaceChildren()
      const r = d.result
      const again = el('button', { class: 'btn', text: 'Receive again' })
      again.addEventListener('click', showReceive)
      const open = r.folder && r.received ? el('button', { class: d.apps && 'count' in d.apps ? 'btn' : 'btn primary', text: 'Open folder' }) : null
      const apps = d.apps && 'count' in d.apps ? el('button', { class: 'btn primary', text: `Reinstall apps (${d.apps.count})…` }) : null
      apps?.addEventListener('click', showApps)
      const appsError = d.apps && 'error' in d.apps ? el('div', { class: 'error-box', text: `The app list could not be read, so apps can't be reinstalled from it: ${d.apps.error}` }) : null
      // Main only opens the folder of the last completed receive.
      open?.addEventListener('click', () => invoke('transfer:open-folder').catch((e: unknown) => toast(errorText(e), 'error')))
      const notes = r.notes?.length
        ? el('details', { class: 'tx-problems' }, el('summary', { text: `Saved with a note (${r.notes.length})` }), el('ul', {}, ...r.notes.slice(0, 500).map((n) => el('li', { class: 'muted', text: n }))))
        : null
      const head =
        r.outcome === 'done'
          ? el('div', { class: r.failed.length ? 'warn-box' : 'ok-box', text: `Received ${r.received} files (${formatBytes(r.bytes)}) into ${r.folder}.${r.renamed ? ` ${r.renamed} were renamed because a file with that name already existed.` : ''}${r.failed.length ? ` ${r.failed.length} could not be saved.` : ''}` })
          : r.outcome === 'rejected'
            ? el('div', { class: 'info-box', text: 'You declined the transfer. Nothing was received.' })
            : r.outcome === 'cancelled'
              ? el('div', { class: 'warn-box', text: `Transfer stopped: ${r.error ?? ''}. ${r.received} files were saved before that; the file in progress was removed.` })
              : el('div', { class: 'error-box', text: `Transfer failed: ${r.error ?? 'unknown error'}. ${r.received} files were saved before that; the file in progress was removed.` })
      result.replaceChildren(el('div', { class: 'card' }, head, problemList('Not saved', r.failed), notes, appsError, el('div', { class: 'row tx-actions' }, apps, open, again)))
    }

    invoke<ReceiveInfo>('transfer:receive-start').then(render, (e: unknown) => {
      waiting.replaceChildren(el('div', { class: 'error-box', text: `Could not start listening: ${errorText(e)}` }))
    })

    // Views are kept when the user switches module: stop listening if they leave while still waiting.
    detachTimer = window.setInterval(() => {
      if (root.isConnected || stage !== 'waiting' || mode !== 'receive') return
      window.clearInterval(detachTimer)
      stop().then(showChoose, (e: unknown) => toast(errorText(e), 'error'))
    }, 1000)
  }

  // ------------------------------------------------------------------ send

  function showSend(): void {
    clearHooks()
    mode = 'send'
    const picked = new Set<string>(['desktop', 'documents', 'pictures'])
    const custom: string[] = []
    let bookmarks = true
    let apps = true
    let winget = true
    let scanned: ScannedItem[] | null = null

    const folderBox = el('div', { class: 'tx-checks' }, el('div', { class: 'loading', text: 'Finding your folders…' }))
    const customBox = el('div', { class: 'tx-checks' })
    const extrasBox = el('div', { class: 'tx-checks' })
    const scanArea = el('div')
    const sendArea = el('div')
    const scanBtn = el('button', { class: 'btn primary', text: 'Check sizes' })
    const addFolder = el('button', { class: 'btn small', text: 'Add another folder…' })

    const invalidate = () => {
      scanned = null
      scanArea.replaceChildren()
      sendArea.replaceChildren()
    }

    const check = (label: string, hint: string, on: boolean, change: (v: boolean) => void) => {
      const box = el('input', { type: 'checkbox', checked: on })
      box.addEventListener('change', () => {
        change(box.checked)
        invalidate()
      })
      return el('label', { class: 'option' }, box, el('span', {}, el('strong', { text: label }), el('small', { text: hint })))
    }

    const drawCustom = () => {
      customBox.replaceChildren(
        ...custom.map((p, i) => {
          const rm = el('button', { class: 'btn ghost small', text: 'Remove' })
          rm.addEventListener('click', () => {
            custom.splice(i, 1)
            drawCustom()
            invalidate()
          })
          return el('div', { class: 'row tx-custom' }, el('span', { class: 'tx-path', text: p }), rm)
        })
      )
    }

    addFolder.addEventListener('click', async () => {
      try {
        const d = await invoke<string | null>('transfer:pick-folder', 'Choose a folder to send')
        if (!d || custom.includes(d)) return
        custom.push(d)
        drawCustom()
        invalidate()
      } catch (e) {
        toast(errorText(e), 'error')
      }
    })

    invoke<Sources>('transfer:sources').then(
      (s) => {
        folderBox.replaceChildren(...s.folders.map((f) => check(f.label, f.path, picked.has(f.id), (v) => (v ? picked.add(f.id) : picked.delete(f.id)))))
        extrasBox.replaceChildren(
          check(
            'Browser bookmarks',
            s.bookmarks.length ? `Found: ${s.bookmarks.join(', ')}. Close the browsers first so the files are up to date.` : 'No Chrome, Edge or Firefox bookmarks found on this PC.',
            bookmarks && s.bookmarks.length > 0,
            (v) => (bookmarks = v)
          ),
          check('List of installed apps', 'A text file with names, versions and publishers, to reinstall from. Programs themselves are not copied.', apps, (v) => (apps = v)),
          check('Apps to reinstall (winget)', 'The apps winget knows, by package ID, so the new PC can reinstall the ones you tick from the official sources. Needs winget (App Installer).', winget, (v) => (winget = v))
        )
        if (!s.bookmarks.length) bookmarks = false
      },
      (e: unknown) => folderBox.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
    )

    scanBtn.addEventListener('click', async () => {
      invalidate()
      scanBtn.disabled = true
      scanArea.replaceChildren(el('div', { class: 'loading', text: 'Counting files…' }))
      try {
        const items = await invoke<ScannedItem[]>('transfer:scan', { folders: [...picked], custom, bookmarks, apps, winget })
        if (!items.length) throw new Error('Nothing selected')
        scanned = items
        drawScan(items)
        drawConnect()
      } catch (e) {
        scanArea.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
      } finally {
        scanBtn.disabled = false
      }
    })

    const drawScan = (items: ScannedItem[]) => {
      const files = items.reduce((a, b) => a + b.files, 0)
      const bytes = items.reduce((a, b) => a + b.bytes, 0)
      scanArea.replaceChildren(
        el(
          'div',
          { class: 'card' },
          el(
            'table',
            { class: 'grid' },
            el('thead', {}, el('tr', {}, el('th', { text: 'Item' }), el('th', { text: 'Files' }), el('th', { text: 'Size' }))),
            el(
              'tbody',
              {},
              ...items.map((i) => el('tr', {}, el('td', { text: i.label }), el('td', { text: String(i.files) }), el('td', { text: formatBytes(i.bytes) }))),
              el('tr', { class: 'tx-total' }, el('td', { text: 'Total' }), el('td', { text: String(files) }), el('td', { text: formatBytes(bytes) }))
            )
          ),
          ...items
            .filter((i) => i.problems.length)
            .map((i) =>
              el('details', { class: 'tx-problems' }, el('summary', { text: `${i.label}: ${i.problems.length} things left out` }), el('ul', {}, ...i.problems.map((p) => el('li', { text: p }))))
            )
        )
      )
    }

    const drawConnect = () => {
      const addr = el('input', { type: 'text', placeholder: '192.168.1.20:48620', spellcheck: 'false' })
      const code = el('input', { type: 'text', placeholder: 'XXXX-XXXX-XXXX', spellcheck: 'false', class: 'tx-code-input' })
      const send = el('button', { class: 'btn primary', text: 'Send' })
      const err = el('div')
      const prog = progressBlock()
      const cancel = el('button', { class: 'btn', text: 'Cancel' })
      cancel.addEventListener('click', () => invoke('transfer:cancel').catch((e: unknown) => toast(errorText(e), 'error')))
      const running = el('div', {}, prog.box, el('div', { class: 'row tx-actions' }, cancel))

      onStage = (s) => (prog.text.textContent = STAGES[s] ?? s)
      onProgress = (p) => p.role === 'send' && prog.update(p)

      send.addEventListener('click', async () => {
        if (!scanned) return
        err.replaceChildren()
        send.disabled = true
        scanBtn.disabled = addFolder.disabled = true
        form.replaceWith(running)
        try {
          const r = await invoke<SendResult>('transfer:send', addr.value, code.value)
          running.replaceWith(sendResult(r))
        } catch (e) {
          running.replaceWith(form)
          err.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
        } finally {
          send.disabled = false
          scanBtn.disabled = addFolder.disabled = false
        }
      })

      const form = el(
        'div',
        { class: 'card' },
        el('strong', { text: 'Connect to the new PC' }),
        el('p', { class: 'hint', text: 'On the new PC choose "This is the new PC (receive)". It shows an address and a pairing code.' }),
        el('label', { class: 'field' }, 'Address of the new PC', addr),
        el('label', { class: 'field' }, 'Pairing code', code),
        err,
        el('div', { class: 'row tx-actions' }, send)
      )
      sendArea.replaceChildren(form)
    }

    const sendResult = (r: SendResult) => {
      const head =
        r.outcome === 'done'
          ? el('div', { class: r.skipped.length || r.receiverFailed.length ? 'warn-box' : 'ok-box', text: `Sent ${r.sent} files (${formatBytes(r.bytes)}).` })
          : r.outcome === 'rejected'
            ? el('div', { class: 'info-box', text: `The new PC declined: ${r.reason ?? ''}. Nothing was sent.` })
            : el('div', { class: 'warn-box', text: `Transfer stopped: ${r.reason ?? ''}.` })
      const again = el('button', { class: 'btn', text: 'Send something else' })
      again.addEventListener('click', showSend)
      return el('div', { class: 'card' }, head, problemList('Not sent (could not be read here)', r.skipped), problemList('Not saved on the new PC', r.receiverFailed), el('div', { class: 'row tx-actions' }, again))
    }

    body.replaceChildren(
      el('div', { class: 'row' }, back(async () => void (await invoke('transfer:cancel')))),
      el('h2', { class: 'tx-h', text: '1. What to send' }),
      folderBox,
      el('div', { class: 'row tx-add' }, addFolder),
      customBox,
      extrasBox,
      el('p', { class: 'hint', text: 'Not sent: Wi-Fi networks and their passwords, program files, and app settings. Links and junctions inside folders are skipped.' }),
      el('div', { class: 'row' }, scanBtn),
      scanArea,
      el('h2', { class: 'tx-h', text: '2. Send' }),
      sendArea
    )
  }

  // ------------------------------------------------------------------ apps (new PC)

  function showApps(): void {
    clearHooks()
    mode = 'apps'
    const area = el('div', {}, el('div', { class: 'loading', text: 'Reading the app list…' }))
    body.replaceChildren(el('div', { class: 'row' }, back()), area)
    void (async () => {
      let list: AppList & { elevated: boolean }
      try {
        list = await invoke<AppList & { elevated: boolean }>('transfer:app-list')
      } catch (e) {
        area.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
        return
      }
      const checking = el('div', { class: 'loading', text: 'Checking which apps are already installed here…' })
      const boxes = new Map<string, HTMLInputElement>()
      const status = new Map<string, HTMLElement>()
      const installBtn = el('button', { class: 'btn primary', text: 'Install', disabled: true })
      const stopBtn = el('button', { class: 'btn', text: 'Stop after this app' })
      const allBtn = el('button', { class: 'btn small', text: 'Tick all not installed', disabled: true })
      const noneBtn = el('button', { class: 'btn small', text: 'Untick all', disabled: true })
      const summary = el('div')
      let installed = new Set<string>()
      // Until the installed apps here are known, nothing can be ticked or installed.
      let known = false
      let busy = false
      const refresh = () => {
        const n = [...boxes.values()].filter((b) => b.checked).length
        installBtn.textContent = n === 1 ? 'Install 1 app' : `Install ${n} apps`
        installBtn.disabled = busy || !known || n === 0
        allBtn.disabled = noneBtn.disabled = busy || !known
        for (const b of boxes.values()) b.disabled = busy || !known
      }
      const rows = list.apps.map((a) => {
        const box = el('input', { type: 'checkbox', disabled: true })
        box.addEventListener('change', refresh)
        boxes.set(a.id, box)
        const st = el('td', { class: 'muted' })
        status.set(a.id, st)
        return el('tr', {}, el('td', {}, box), el('td', { text: a.name }), el('td', { class: 'tx-path', text: a.id }), el('td', { text: a.version }), st)
      })
      allBtn.addEventListener('click', () => {
        for (const [id, b] of boxes) b.checked = !installed.has(id)
        refresh()
      })
      noneBtn.addEventListener('click', () => {
        for (const b of boxes.values()) b.checked = false
        refresh()
      })
      stopBtn.addEventListener('click', () => invoke('transfer:apps-stop').catch((e: unknown) => toast(errorText(e), 'error')))
      onAppProgress = (p) => {
        const st = status.get(p.id)
        if (!st) return
        st.textContent = p.state === 'installing' ? `Installing… (${p.index + 1} of ${p.total})` : `${INSTALL_STATE[p.state]}${p.message && p.message !== INSTALL_STATE[p.state] ? `: ${p.message}` : ''}`
        st.className = p.state === 'failed' || p.state === 'needs-admin' ? 'error-text' : p.state === 'installing' ? '' : 'muted'
        if (p.state === 'installed' || p.state === 'already-installed') installed.add(p.id)
      }
      installBtn.addEventListener('click', async () => {
        const ids = [...boxes].filter(([, b]) => b.checked).map(([id]) => id)
        busy = true
        refresh()
        summary.replaceChildren(el('div', { class: 'row tx-actions' }, stopBtn))
        try {
          const res = await invoke<InstallResult[]>('transfer:apps-install', ids)
          const n = (s: InstallResult['state']) => res.filter((r) => r.state === s).length
          const bad = n('failed') + n('needs-admin')
          const parts = [
            `${n('installed')} installed`,
            n('already-installed') && `${n('already-installed')} already installed`,
            n('needs-admin') && `${n('needs-admin')} need administrator rights`,
            n('failed') && `${n('failed')} failed`,
            n('skipped') && `${n('skipped')} not installed because you stopped`
          ].filter(Boolean)
          summary.replaceChildren(el('div', { class: bad ? 'warn-box' : 'ok-box', text: `${parts.join(', ')}.` }))
        } catch (e) {
          summary.replaceChildren(el('div', { class: 'error-box', text: errorText(e) }))
        } finally {
          busy = false
          for (const b of boxes.values()) b.checked = false
          refresh()
        }
      })
      area.replaceChildren(
        el(
          'div',
          { class: 'card' },
          el('strong', { text: `Apps from ${list.from}` }),
          el('p', {
            class: 'hint',
            text: 'Ticked apps are installed one by one with winget, from the winget repository or the Microsoft Store, in their current version (not necessarily the version the old PC had). Nothing unticked is installed. Sign in again where apps need an account or licence.'
          }),
          list.elevated ? el('div', { class: 'warn-box', text: 'DriveKit is running as administrator, so installers will also run with administrator rights without asking.' }) : null,
          checking,
          list.apps.length
            ? el(
                'table',
                { class: 'grid' },
                el('thead', {}, el('tr', {}, el('th', { text: '' }), el('th', { text: 'App' }), el('th', { text: 'Package ID' }), el('th', { text: 'Version on old PC' }), el('th', { text: 'Status' }))),
                el('tbody', {}, ...rows)
              )
            : el('div', { class: 'info-box', text: 'The old PC had no apps that winget can install.' }),
          el('div', { class: 'row tx-actions' }, allBtn, noneBtn, installBtn),
          summary,
          list.manual.length
            ? el(
                'details',
                { class: 'tx-problems' },
                el('summary', { text: `Install these yourself (${list.manual.length}): winget has no package for them` }),
                el('ul', {}, ...list.manual.map((m) => el('li', { text: m.version ? `${m.name} ${m.version}` : m.name })))
              )
            : null
        )
      )
      try {
        const r = await invoke<{ installed: string[]; selected: string[] }>('transfer:apps-installed')
        installed = new Set(r.installed)
        const selected = new Set(r.selected)
        for (const [id, b] of boxes) {
          b.checked = selected.has(id)
          if (installed.has(id)) status.get(id)!.textContent = 'Already installed'
        }
        known = true
        checking.remove()
      } catch (e) {
        checking.replaceWith(el('div', { class: 'error-box', text: `Could not check the apps installed on this PC, so none can be installed: ${errorText(e)}` }))
      }
      refresh()
    })()
  }

  showChoose()
  return root
}
