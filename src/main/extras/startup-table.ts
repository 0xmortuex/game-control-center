/**
 * A small built-in table of well-known start-up programs and how much they usually matter at
 * sign-in. It is a rough guide written by hand: nothing is measured, no boot time is claimed.
 * A program that is not in the table is "unknown" and says so.
 */
import type { StartupImpact } from '../../shared/extras'

interface Known {
  /** Matched against the program's file name and the entry's name (lower case). */
  match: RegExp
  impact: Exclude<StartupImpact, 'unknown'>
  note: string
}

const KNOWN: readonly Known[] = [
  { match: /\bsteam(webhelper)?\b|steam\.exe/, impact: 'high', note: 'Game launcher. It starts a lot of background work at sign-in; it is only needed when you play.' },
  { match: /epicgameslauncher|epic games launcher/, impact: 'high', note: 'Game launcher. Starts background work at sign-in; it is only needed when you play.' },
  { match: /battle\.?net|blizzard/, impact: 'medium', note: 'Game launcher. Only needed when you play its games.' },
  { match: /riotclient|riot client|vanguard/, impact: 'medium', note: 'Game launcher. Only needed when you play its games.' },
  { match: /ubisoft|upc\.exe|uplay/, impact: 'medium', note: 'Game launcher. Only needed when you play its games.' },
  { match: /galaxyclient|gog galaxy/, impact: 'medium', note: 'Game launcher. Only needed when you play its games.' },
  { match: /eadesktop|ea app|origin\.exe/, impact: 'medium', note: 'Game launcher. Only needed when you play its games.' },
  { match: /discord|update\.exe.*discord/, impact: 'medium', note: 'Chat app. Often kept running in the tray; turn this off if you open it by hand.' },
  { match: /spotify/, impact: 'medium', note: 'Music app. It is only needed when you listen.' },
  { match: /onedrive/, impact: 'medium', note: 'Cloud sync. Keep it if you use OneDrive folders; it keeps syncing in the background.' },
  { match: /\bteams|ms-teams/, impact: 'high', note: 'Chat and meetings app. Heavy at sign-in for something many people open only for work.' },
  { match: /skype/, impact: 'medium', note: 'Chat app. Only needed when you call.' },
  { match: /zoom/, impact: 'low', note: 'Meetings app. Only needed when you join a meeting.' },
  { match: /slack/, impact: 'medium', note: 'Chat app. Only needed during work.' },
  { match: /dropbox/, impact: 'medium', note: 'Cloud sync. Keep it if you use Dropbox folders.' },
  { match: /googledrive|googledrivefs/, impact: 'medium', note: 'Cloud sync. Keep it if you use Google Drive folders.' },
  { match: /adobe|creative cloud|ccxprocess|acrotray|armsvc/, impact: 'medium', note: 'Adobe helper or updater. Rarely needed at sign-in.' },
  { match: /googleupdate|microsoftedgeupdate|msedge|chrome/, impact: 'low', note: 'Browser updater or background mode. Safe to leave off; the browser still updates when opened.' },
  { match: /nvidia|nvbackend|nvcontainer|geforce|nvtray|nvspcaps/, impact: 'low', note: 'Graphics driver helper. Some features (overlay, recording) need it; the driver itself does not.' },
  { match: /\bamd\b|radeon|cnext/, impact: 'low', note: 'Graphics driver helper. The driver itself does not need it.' },
  { match: /rtkauduservice|ravbg64|realtek|rthdvcpl|waves ?maxx/, impact: 'low', note: 'Audio driver helper. Keep it if you use its audio control panel or jack detection.' },
  { match: /ghub|lghub|logitech/, impact: 'medium', note: 'Peripheral software. Needed for profiles and lighting only.' },
  { match: /icue|corsair/, impact: 'medium', note: 'Peripheral software. Needed for lighting and profiles only.' },
  { match: /razer|synapse/, impact: 'medium', note: 'Peripheral software. Needed for lighting and profiles only.' },
  { match: /steelseries/, impact: 'medium', note: 'Peripheral software. Needed for lighting and profiles only.' },
  { match: /msiafterburner|afterburner|rtss|rivatuner/, impact: 'low', note: 'GPU tuning tool. Keep it if you want your fan or overclock profile applied at sign-in.' },
  { match: /wallpaper ?engine|wallpaper32|wallpaper64/, impact: 'high', note: 'Animated wallpaper. It uses the GPU and CPU all the time it runs.' },
  { match: /ccleaner/, impact: 'low', note: 'Cleaner tool. Not needed at sign-in.' },
  { match: /itunes|ipodservice|applemobiledevice/, impact: 'low', note: 'Apple helper. Only needed when you connect an iPhone.' },
  { match: /java|jusched/, impact: 'low', note: 'Java updater. Not needed at sign-in.' },
  { match: /anydesk|teamviewer/, impact: 'low', note: 'Remote-access tool. Keep it only if you want to be reachable all the time.' },
  { match: /securityhealth|windows security|windowsdefender|msmpeng/, impact: 'low', note: 'Windows security. Leave it on.' },
  { match: /vlc|winamp/, impact: 'low', note: 'Media player helper. Not needed at sign-in.' },
  { match: /whatsapp|telegram|\bsignal\b/, impact: 'low', note: 'Messenger. Only needed if you want messages as soon as you sign in.' }
]

export interface ImpactAnswer {
  impact: StartupImpact
  note: string
}

const UNKNOWN: ImpactAnswer = {
  impact: 'unknown',
  note: 'Not in the built-in list, so there is no hint. Look at the publisher and path; if you do not recognise it, search for the file name before turning it off.'
}

/** `exeName` is the program's file name when known (may be null); `entryName` is the entry's name. */
export function impactFor(exeName: string | null, entryName: string): ImpactAnswer {
  const hay = `${(exeName ?? '').toLowerCase()} ${entryName.toLowerCase()}`
  for (const k of KNOWN) {
    if (k.match.test(hay)) return { impact: k.impact, note: `${k.note} (A rough guide; nothing was measured.)` }
  }
  return UNKNOWN
}
