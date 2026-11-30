/**
 * A small built-in table of well-known start-up programs and how much they usually matter at
 * sign-in. It is a rough guide written by hand: nothing is measured, no boot time is claimed.
 * A program that is not in the table is "unknown" and says so.
 * The notes are in the "assist" catalog (assist.startup.note.*), read when the list is built.
 */
import type { StartupImpact } from '../../shared/extras'
import { t } from '../i18n'

type NoteId =
  | 'launcherHeavy'
  | 'launcherEpic'
  | 'launcher'
  | 'discord'
  | 'spotify'
  | 'onedrive'
  | 'teams'
  | 'skype'
  | 'zoom'
  | 'slack'
  | 'dropbox'
  | 'gdrive'
  | 'adobe'
  | 'browser'
  | 'nvidia'
  | 'amd'
  | 'audio'
  | 'ghub'
  | 'peripheral'
  | 'afterburner'
  | 'wallpaper'
  | 'ccleaner'
  | 'apple'
  | 'java'
  | 'remote'
  | 'security'
  | 'media'
  | 'messenger'

interface Known {
  /** Matched against the program's file name and the entry's name (lower case). */
  match: RegExp
  impact: Exclude<StartupImpact, 'unknown'>
  note: NoteId
}

const KNOWN: readonly Known[] = [
  { match: /\bsteam(webhelper)?\b|steam\.exe/, impact: 'high', note: 'launcherHeavy' },
  { match: /epicgameslauncher|epic games launcher/, impact: 'high', note: 'launcherEpic' },
  { match: /battle\.?net|blizzard/, impact: 'medium', note: 'launcher' },
  { match: /riotclient|riot client|vanguard/, impact: 'medium', note: 'launcher' },
  { match: /ubisoft|upc\.exe|uplay/, impact: 'medium', note: 'launcher' },
  { match: /galaxyclient|gog galaxy/, impact: 'medium', note: 'launcher' },
  { match: /eadesktop|ea app|origin\.exe/, impact: 'medium', note: 'launcher' },
  { match: /discord|update\.exe.*discord/, impact: 'medium', note: 'discord' },
  { match: /spotify/, impact: 'medium', note: 'spotify' },
  { match: /onedrive/, impact: 'medium', note: 'onedrive' },
  { match: /\bteams|ms-teams/, impact: 'high', note: 'teams' },
  { match: /skype/, impact: 'medium', note: 'skype' },
  { match: /zoom/, impact: 'low', note: 'zoom' },
  { match: /slack/, impact: 'medium', note: 'slack' },
  { match: /dropbox/, impact: 'medium', note: 'dropbox' },
  { match: /googledrive|googledrivefs/, impact: 'medium', note: 'gdrive' },
  { match: /adobe|creative cloud|ccxprocess|acrotray|armsvc/, impact: 'medium', note: 'adobe' },
  { match: /googleupdate|microsoftedgeupdate|msedge|chrome/, impact: 'low', note: 'browser' },
  { match: /nvidia|nvbackend|nvcontainer|geforce|nvtray|nvspcaps/, impact: 'low', note: 'nvidia' },
  { match: /\bamd\b|radeon|cnext/, impact: 'low', note: 'amd' },
  { match: /rtkauduservice|ravbg64|realtek|rthdvcpl|waves ?maxx/, impact: 'low', note: 'audio' },
  { match: /ghub|lghub|logitech/, impact: 'medium', note: 'ghub' },
  { match: /icue|corsair/, impact: 'medium', note: 'peripheral' },
  { match: /razer|synapse/, impact: 'medium', note: 'peripheral' },
  { match: /steelseries/, impact: 'medium', note: 'peripheral' },
  { match: /msiafterburner|afterburner|rtss|rivatuner/, impact: 'low', note: 'afterburner' },
  { match: /wallpaper ?engine|wallpaper32|wallpaper64/, impact: 'high', note: 'wallpaper' },
  { match: /ccleaner/, impact: 'low', note: 'ccleaner' },
  { match: /itunes|ipodservice|applemobiledevice/, impact: 'low', note: 'apple' },
  { match: /java|jusched/, impact: 'low', note: 'java' },
  { match: /anydesk|teamviewer/, impact: 'low', note: 'remote' },
  { match: /securityhealth|windows security|windowsdefender|msmpeng/, impact: 'low', note: 'security' },
  { match: /vlc|winamp/, impact: 'low', note: 'media' },
  { match: /whatsapp|telegram|\bsignal\b/, impact: 'low', note: 'messenger' }
]

export interface ImpactAnswer {
  impact: StartupImpact
  note: string
}

/** `exeName` is the program's file name when known (may be null); `entryName` is the entry's name. */
export function impactFor(exeName: string | null, entryName: string): ImpactAnswer {
  const hay = `${(exeName ?? '').toLowerCase()} ${entryName.toLowerCase()}`
  for (const k of KNOWN) {
    if (k.match.test(hay)) return { impact: k.impact, note: t('assist.startup.known', { note: t(`assist.startup.note.${k.note}`) }) }
  }
  return { impact: 'unknown', note: t('assist.startup.unknown') }
}
