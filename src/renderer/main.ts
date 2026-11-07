import { api } from './api'
import { MODULES, renderPlanned } from './modules'
import { RecoveryView } from './recovery'
import { el, errorText } from './util'

const content = document.getElementById('content')!
const nav = document.getElementById('modules')!
let recovery: RecoveryView | null = null

function show(id: string): void {
  for (const b of nav.querySelectorAll('button')) b.classList.toggle('active', b.dataset.module === id)
  const m = MODULES.find((x) => x.id === id)!
  if (m.id === 'recovery') {
    recovery ??= new RecoveryView()
    content.replaceChildren(recovery.root)
  } else {
    content.replaceChildren(renderPlanned(m))
  }
}

for (const m of MODULES) {
  const b = el('button', { class: 'nav-item', 'data-module': m.id }, el('span', { class: 'nav-icon', text: m.icon }), el('span', { class: 'nav-title', text: m.title }), m.phase ? el('span', { class: 'soon', text: 'Soon' }) : null)
  b.addEventListener('click', () => show(m.id))
  nav.append(b)
}

show('recovery')

api.info().then(
  (i) =>
    document
      .getElementById('foot')!
      .replaceChildren(el('div', { text: `Version ${i.version}` }), el('div', { class: 'privacy', text: 'Offline: no telemetry, no network access' })),
  (e) => document.getElementById('foot')!.replaceChildren(el('div', { class: 'error-text', text: errorText(e) }))
)
