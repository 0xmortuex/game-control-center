/** What a DependencyCard shows for a status: the buttons and the main line. Pure, so it is tested without React. */
import type { Dep, DepStatus } from '../../../shared/deps'
import type { I18n, Translate } from '../../../shared/i18n'

export type CardAction = 'download' | 'retry' | 'cancel' | 'runInstaller' | 'recheck' | 'reviewImport' | 'openPage' | 'openSettings'

/** Where the card is mounted: on the Bypass page the Zapret import is right below it; elsewhere the card sends you there. */
export type CardPlace = 'bypass' | 'elsewhere'

export function cardActions(dep: Dep, s: DepStatus, place: CardPlace): CardAction[] {
  if (dep.kind !== 'download') return dep.kind === 'open-page' ? ['openPage'] : ['openSettings']
  switch (s.phase) {
    case 'idle':
      return dep.id === 'vbcable' ? ['download', 'recheck'] : ['download']
    case 'failed':
      return dep.id === 'vbcable' ? ['retry', 'recheck'] : ['retry']
    case 'downloading':
      return ['cancel']
    case 'verifying':
    case 'extracting':
    case 'installing':
      return []
    case 'ready':
      if (dep.id === 'zapret') return place === 'bypass' ? [] : ['reviewImport']
      return dep.installer ? ['runInstaller'] : []
    case 'reboot-needed':
      return ['recheck']
    case 'installed':
      return []
  }
}

export type PhaseKey = `deps.phase.${'downloading' | 'verifying' | 'extracting' | 'installing' | 'readyZapretHere' | 'readyZapretElsewhere' | 'readyVbcable' | 'rebootNeeded'}`

/** The sentence under the title for the phase, or null when the phase has none. */
export function phaseText(dep: Dep, s: DepStatus, place: CardPlace): PhaseKey | null {
  switch (s.phase) {
    case 'downloading':
      return 'deps.phase.downloading'
    case 'verifying':
      return 'deps.phase.verifying'
    case 'extracting':
      return 'deps.phase.extracting'
    case 'installing':
      return 'deps.phase.installing'
    case 'ready':
      if (dep.id === 'zapret') return place === 'bypass' ? 'deps.phase.readyZapretHere' : 'deps.phase.readyZapretElsewhere'
      return 'deps.phase.readyVbcable'
    case 'reboot-needed':
      return 'deps.phase.rebootNeeded'
    default:
      return null
  }
}

/** "7,6 MB" / "1,95 GB" in the active language (decimal units, as download pages use). */
export function formatSize(bytes: number, i18n: Pick<I18n, 'fmt'> & { t: Translate }): string {
  if (bytes >= 1e9) return i18n.t('deps.unit.gb', { n: i18n.fmt.number(bytes / 1e9, { maximumFractionDigits: 2 }) })
  return i18n.t('deps.unit.mb', { n: i18n.fmt.number(bytes / 1e6, { maximumFractionDigits: 2 }) })
}
