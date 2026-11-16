// File Repair view: add damaged files, see what is wrong, pick an output folder, repair copies.

import type { FileReport, RunProgress, RunResult } from '../../main/modules/repair/protocol'
import { invoke, onEvent } from '../api'
import { el, errorText, formatBytes, toast } from '../util'
import './repair.css'

const MIME: Record<string, string> = { jpeg: 'image/jpeg', png: 'image/png' }

export function createView(): HTMLElement {
  const root = el('section', { class: 'module-page repair' })
  let reports: FileReport[] = []
  let reference: string | null = null
  let outDir: string | null = null
  let results: RunResult[] | null = null
  let busy = false
  let blobUrls: string[] = []

  const filesCard = el('div', { class: 'card' })
  const refCard = el('div', { class: 'card' })
  const outCard = el('div', { class: 'card' })
  const runRow = el('div', { class: 'repair-run' })
  const resultsArea = el('div', { class: 'repair-results' })
  const status = el('span', { class: 'hint' })

  onEvent<RunProgress>('repair-progress', (p) => {
    status.textContent = p.done < p.total ? `Repairing ${p.done + 1} of ${p.total}: ${p.name}…` : ''
  })

  const button = (text: string, cls: string, onClick: () => void | Promise<void>, disabled = false) => {
    const b = el('button', { class: cls, text, disabled })
    b.addEventListener('click', async () => {
      try {
        await onClick()
      } catch (e) {
        toast(errorText(e), 'error')
      }
    })
    return b
  }

  // Stops the check or repair that is running (it runs in a worker the main side terminates).
  const cancelButton = () => button('Cancel', 'btn ghost small', () => invoke('repair:cancel'))

  const analyze = async (paths: string[]) => {
    busy = true
    render()
    try {
      const fresh = await invoke<FileReport[]>('repair:analyze', paths, reference)
      const byPath = new Map(reports.map((r) => [r.path, r]))
      for (const r of fresh) byPath.set(r.path, r)
      reports = [...byPath.values()]
    } finally {
      busy = false
      render()
    }
  }

  const statusOf = (r: FileReport): [string, string] => {
    if (r.error) return ['bad', 'Cannot check']
    if (r.ok) return ['good', 'Healthy']
    if (r.repairable) return ['warn', 'Repairable']
    if (r.needsReference) return ['warn', 'Needs a reference photo']
    return ['bad', 'Not repairable']
  }

  function renderFiles(): void {
    const add = button('Add files…', 'btn primary', async () => {
      const picked = await invoke<string[]>('repair:pick-files')
      if (picked.length) await analyze(picked)
    }, busy)
    const clear = button('Clear', 'btn ghost', () => {
      reports = []
      results = null
      render()
    }, busy || !reports.length)
    const rows = reports.map((r) => {
      const [cls, text] = statusOf(r)
      const remove = button('Remove', 'btn ghost small', () => {
        reports = reports.filter((x) => x !== r)
        render()
      }, busy)
      const problems = r.error ? [r.error] : r.problems.length ? r.problems : ['No problems found']
      return el(
        'tr',
        {},
        el('td', { title: r.path }, el('strong', { text: r.name }), el('div', { class: 'hint', text: formatBytes(r.size) })),
        el('td', { text: r.label }),
        el('td', {}, el('ul', { class: 'repair-problems' }, ...problems.map((p) => el('li', { text: p })))),
        el('td', {}, el('span', { class: cls, text })),
        el('td', {}, remove)
      )
    })
    filesCard.replaceChildren(
      el('h2', { text: '1. Files' }),
      el('div', { class: 'row' }, add, clear, busy ? el('span', { class: 'hint', text: 'Checking files…' }) : null, busy ? cancelButton() : null),
      reports.length
        ? el(
            'table',
            { class: 'grid' },
            el('thead', {}, el('tr', {}, ...['File', 'Type', 'Problems', 'Status', ''].map((h) => el('th', { text: h })))),
            el('tbody', {}, ...rows)
          )
        : el('p', { class: 'hint', text: 'Supported: JPEG and PNG photos, ZIP-based documents (DOCX, XLSX, PPTX, ODT, EPUB, ZIP), PDF, MP4 and MOV.' })
    )
  }

  function renderReference(): void {
    const needs = reports.some((r) => r.kind === 'jpeg' && r.needsReference)
    refCard.hidden = !needs && !reference
    const choose = button(reference ? 'Change reference…' : 'Choose reference photo…', 'btn', async () => {
      const p = await invoke<string | null>('repair:pick-reference')
      if (!p) return
      const prev = reference
      reference = p
      try {
        // Re-check the photos with the reference so they show as repairable.
        await analyze(reports.map((r) => r.path))
      } catch (e) {
        reference = prev
        render()
        throw e
      }
    }, busy)
    const drop = button('Remove', 'btn ghost small', async () => {
      reference = null
      if (reports.length) await analyze(reports.map((r) => r.path))
      else render()
    }, busy)
    refCard.replaceChildren(
      el('h2', { text: '2. Reference photo (for broken photo headers)' }),
      el('p', { class: 'hint', text: 'Some photos have a damaged header. DriveKit can rebuild it from a healthy photo taken with the same camera at the same size and quality setting.' }),
      el('div', { class: 'row' }, choose, reference ? el('span', { text: reference }) : null, reference ? drop : null)
    )
  }

  function renderOutput(): void {
    const choose = button(outDir ? 'Change folder…' : 'Choose folder…', 'btn', async () => {
      const d = await invoke<string | null>('repair:pick-folder')
      if (d) {
        outDir = d
        render()
      }
    }, busy)
    outCard.replaceChildren(
      // Step 2 (reference photo) only appears for photos with broken headers, so number this step to match.
      el('h2', { text: `${refCard.hidden ? 2 : 3}. Where to save repaired copies` }),
      el('p', { class: 'hint', text: 'Your original files are never changed. Repaired copies get the same name; if that name exists, DriveKit adds (1), (2), ….' }),
      el('div', { class: 'row' }, choose, outDir ? el('span', { text: outDir }) : null)
    )
  }

  function renderRun(): void {
    const todo = reports.filter((r) => r.repairable)
    const go = button(todo.length ? `Repair ${todo.length} file${todo.length === 1 ? '' : 's'}` : 'Repair', 'btn primary', async () => {
      busy = true
      results = null
      render()
      try {
        results = await invoke<RunResult[]>('repair:run', { files: todo.map((r) => r.path), reference, outDir })
      } finally {
        busy = false
        status.textContent = ''
        render()
      }
    }, busy || !todo.length || !outDir)
    const why = !reports.length ? 'Add files first.' : !todo.length ? 'None of the files can be repaired.' : !outDir ? 'Choose an output folder first.' : ''
    runRow.replaceChildren(go, status, el('span', { class: 'hint', text: why }))
  }

  async function preview(res: RunResult, box: HTMLElement): Promise<void> {
    const mime = MIME[res.kind ?? '']!
    const pane = async (title: string, path: string) => {
      const fig = el('figure', {}, el('figcaption', { text: title }))
      try {
        const data = await invoke<Uint8Array>('repair:read-file', path)
        const url = URL.createObjectURL(new Blob([data as BlobPart], { type: mime }))
        blobUrls.push(url)
        const img = el('img', { src: url, alt: title })
        img.addEventListener('error', () => img.replaceWith(el('div', { class: 'repair-noimg', text: 'Cannot be displayed' })))
        fig.append(img)
      } catch (e) {
        fig.append(el('div', { class: 'error-text', text: errorText(e) }))
      }
      return fig
    }
    box.append(await pane('Before', res.path), await pane('After', res.output!))
  }

  function renderResults(): void {
    for (const u of blobUrls) URL.revokeObjectURL(u)
    blobUrls = []
    if (!results) {
      resultsArea.replaceChildren()
      return
    }
    const repaired = results.filter((r) => r.status === 'repaired').length
    const openBtn = outDir && repaired ? button('Open folder', 'btn small', () => invoke('repair:open-folder', outDir)) : null
    resultsArea.replaceChildren(
      el('h2', { text: 'Results' }),
      el('div', { class: 'row' }, el('span', { text: `${repaired} of ${results.length} file(s) repaired.` }), openBtn),
      ...results.map((r) => {
        const cls = r.status === 'repaired' ? 'ok-box' : r.status === 'healthy' ? 'info-box' : 'error-box'
        const box = el(
          'div',
          { class: `${cls} repair-result` },
          el('strong', { text: r.name }),
          r.output ? el('div', { class: 'hint', text: `Saved as ${r.output}` }) : null,
          r.error ? el('div', { text: r.error }) : null,
          r.actions.length ? el('ul', {}, ...r.actions.map((a) => el('li', { text: a }))) : null
        )
        if (r.status === 'repaired' && r.output && r.kind && MIME[r.kind]) {
          const pv = el('div', { class: 'repair-preview' })
          box.append(pv)
          void preview(r, pv)
        }
        return box
      })
    )
  }

  function render(): void {
    renderFiles()
    renderReference()
    renderOutput()
    renderRun()
    renderResults()
  }

  root.append(
    el('header', { class: 'page-head' }, el('h1', { text: 'File Repair' }), el('p', { class: 'lead', text: 'Repair damaged photos, documents and videos. DriveKit writes a repaired copy and never changes the original.' })),
    filesCard,
    refCard,
    outCard,
    runRow,
    resultsArea
  )
  render()
  return root
}
