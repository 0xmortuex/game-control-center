/**
 * The app's own data files, as one list: what each is called on the page, which schema
 * reads it, and the newest version this app understands. The Doctor reads them, the backup
 * exports them, and a restore refuses anything that does not pass the same check.
 *
 * Only files this app wrote are listed. Never micboost's files, never the helper session
 * file (it holds a token), never the restore records that exist only while something is changed.
 */
import { z } from 'zod'
import { DATA_FILE } from '../../shared/app'
import { MIC_DATA_VERSION, MIC_FILE, micFileSchema } from '../../shared/mic'
import { APP_DATA_VERSION, appDataSchema, appDataV1Schema, appDataV2Schema } from '../../shared/schemas'
import { SOUNDS_FILE, SOUNDS_FILE_VERSION, soundsFileSchema } from '../../shared/sounds'
import { BYPASS_EXTRA_FILE } from '../../shared/zapret'
import { BYPASS_EXTRA_VERSION, bypassExtraSchema } from '../zapret/extra-store'
import { TOOLS_DATA_VERSION, TOOLS_FILE, toolsDataSchema } from '../tools/store'
import { BOOST2_CONFIG_FILE, BOOST2_CONFIG_VERSION, BOOST_COMPARE_FILE, BOOST_COMPARE_VERSION, boost2ConfigFileSchema, compareFileSchema } from '../../shared/boost2'
import { NETQ_FILE_VERSION, netqFileSchema } from '../../shared/netq'
import { AUTOTUNE_FILE, AUTOTUNE_VERSION, autotuneFileSchema } from '../../shared/autotune' // tune: Auto-tune
import { GUIDE_FILE, GUIDE_FILE_VERSION, guideFileSchema } from '../../shared/guide'
import { QUICK_FILE, QUICK_FILE_VERSION, quickFileSchema } from '../../shared/quick-actions'
import { VOICE_FILE, VOICE_FILE_VERSION, voiceFileSchema } from '../../shared/voice' // voice
import { SESSIONS_FILE, SESSIONS_FILE_VERSION, sessionsFileSchema } from '../../shared/sessions'
import { NETQ_FILE } from '../netq/store'
// isp: begin
import { ISP_FILE, ISP_FILE_VERSION, ispFileSchema } from '../../shared/isp'
// isp: end
import { SESSIONS_MIGRATIONS } from '../sessions/service'
import { DIARY_FILE, DIARY_FILE_VERSION, diaryFileSchema } from '../../shared/diary' // diary
import { RUNCARDS_FILE, RUNCARDS_FILE_VERSION, runcardsFileSchema } from '../../shared/runcard' // runcard
import { COACH_FILE, COACH_FILE_VERSION, coachFileSchema } from '../../shared/coach' // coach
import { MAX_HISTORY, STORAGE_HISTORY_FILE, STORAGE_HISTORY_VERSION, storageHistorySchema } from '../../shared/storage-chat' // storagechat
import { SCENES_FILE, SCENES_FILE_VERSION, scenesFileSchema, MAX_SCENES } from '../../shared/scenes' // scenes
// saferun: begin
import { SAFERUN_FILE, SAFERUN_FILE_VERSION, saferunFileSchema } from '../../shared/saferun'
// saferun: end
// restore: begin
import { JOURNAL_FILE, JOURNAL_FILE_VERSION, journalFileSchema } from '../../shared/restore'
// restore: end
// conductor: begin
import { CONDUCTOR_FILE, CONDUCTOR_FILE_VERSION, conductorFileSchema } from '../../shared/conductor'
// conductor: end
// blackbox: begin
import { BLACKBOX_FILE, BLACKBOX_FILE_VERSION, blackBoxFileSchema } from '../../shared/blackbox'
// blackbox: end
// health: begin
import { HEALTH_FILE, HEALTH_FILE_VERSION, healthFileSchema } from '../../shared/health'
// health: end
// mixer: begin
import { MIXER_FILE, MIXER_FILE_VERSION, mixerFileSchema } from '../../shared/mixer'
// mixer: end
import { BATTERY_FILE, BATTERY_FILE_VERSION, BATTERY_MIGRATIONS, batteryFileSchema } from '../../shared/battery' // battery
// extras: begin
import { DISPLAY_FILE, DISPLAY_FILE_VERSION, displayFileSchema, NOTIFICATIONS_FILE, NOTIFICATIONS_FILE_VERSION, notificationsFileSchema, STARTUP_FILE, STARTUP_FILE_VERSION, startupFileSchema } from '../../shared/extras'
// extras: end

import { NL_FILE, NL_FILE_VERSION, nlFileSchema } from '../../shared/nlcontrol' // nlcontrol

export type DataFileInspection =
  | { state: 'ok'; version: number; summary: string[] }
  | { state: 'invalid'; reason: string }
  | { state: 'newer'; version: number; known: number }

export interface DataFileSpec {
  name: string
  label: string
  /** The app cannot run without it (data.json); the others are created when their page is first used. */
  required: boolean
  /** The newest version this app writes and understands. */
  currentVersion: number
  /** Validate parsed JSON of the given (known) version and describe it in counts. Throws a ZodError or Error when invalid. */
  describe(version: number, raw: unknown): string[]
}

function plural(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

export const DATA_FILES: readonly DataFileSpec[] = [
  // nlcontrol: begin
  {
    name: NL_FILE,
    label: 'Quick find: sentence runs',
    required: false,
    currentVersion: NL_FILE_VERSION,
    describe(_v, raw) {
      const d = nlFileSchema.parse(raw)
      return [plural(d.runs.length, 'remembered run'), d.model === null ? 'rules only' : `helper model ${d.model}`]
    }
  },
  // nlcontrol: end
  {
    name: DATA_FILE,
    label: 'Settings, profiles, games and crosshairs',
    required: true,
    currentVersion: APP_DATA_VERSION,
    describe(version, raw) {
      // Older versions are upgraded by the app at its next start (with its own backup), so they are valid here too.
      const schema = version === 1 ? appDataV1Schema : version === 2 ? appDataV2Schema : appDataSchema
      const d = schema.parse(raw) as { games: unknown[]; bypassProfiles: unknown[]; crosshairs?: unknown[] }
      return [plural(d.games.length, 'game'), plural(d.bypassProfiles.length, 'bypass profile'), plural(d.crosshairs?.length ?? 0, 'saved crosshair')]
    }
  },
  {
    name: MIC_FILE,
    label: 'Audio page: microphone',
    required: false,
    currentVersion: MIC_DATA_VERSION,
    describe(_v, raw) {
      const d = micFileSchema.parse(raw)
      return [`preset ${d.settings.preset}`]
    }
  },
  {
    name: SOUNDS_FILE,
    label: 'Audio page: soundboard',
    required: false,
    currentVersion: SOUNDS_FILE_VERSION,
    describe(_v, raw) {
      const d = soundsFileSchema.parse(raw)
      return [plural(d.sounds.length, 'sound'), plural(d.categories.length, 'category', 'categories')]
    }
  },
  // mixer: begin
  {
    name: MIXER_FILE,
    label: 'Audio page: app volumes (mixer)',
    required: false,
    currentVersion: MIXER_FILE_VERSION,
    describe(_v, raw) {
      const d = mixerFileSchema.parse(raw)
      return [plural(Object.keys(d.rules).length, 'game rule'), plural(d.held.length, 'app still changed', 'apps still changed')]
    }
  },
  // mixer: end
  // battery: begin
  {
    name: BATTERY_FILE,
    label: 'Battery page: settings and level history',
    required: false,
    currentVersion: BATTERY_FILE_VERSION,
    describe(v, raw) {
      // An older file is upgraded by the app at its next start (with its own copy), so it is valid here too.
      let upgraded: unknown = raw
      for (let at = v; at < BATTERY_FILE_VERSION; at++) {
        const step = BATTERY_MIGRATIONS[at]
        if (!step) throw new Error(`there is no upgrade from file version ${at}`)
        upgraded = step(upgraded)
      }
      const d = batteryFileSchema.parse(upgraded)
      const points = Object.values(d.devices).reduce((n, dev) => n + dev.history.length, 0)
      return [plural(Object.keys(d.devices).length, 'device'), plural(points, 'history point')]
    }
  },
  // battery: end
  {
    name: TOOLS_FILE,
    label: 'Tools page (cleaning log)',
    required: false,
    currentVersion: TOOLS_DATA_VERSION,
    describe(_v, raw) {
      const d = toolsDataSchema.parse(raw)
      return [plural(d.cleanLog.length, 'cleaning log entry', 'cleaning log entries')]
    }
  },
  {
    name: BYPASS_EXTRA_FILE,
    label: 'Zapret in the app (import record and hostlist undo)',
    required: false,
    currentVersion: BYPASS_EXTRA_VERSION,
    describe(_v, raw) {
      const d = bypassExtraSchema.parse(raw)
      return [d.bundle ? `Zapret imported (${plural(d.bundle.files.length, 'file')})` : 'nothing imported', plural(d.hostlistHistory.length, 'undo step')]
    }
  },
  {
    name: SESSIONS_FILE,
    label: 'Play-session history',
    required: false,
    currentVersion: SESSIONS_FILE_VERSION,
    describe(v, raw) {
      // An older file is upgraded by the app at its next start (with its own copy), so it is valid here too.
      let upgraded: unknown = raw
      for (let at = v; at < SESSIONS_FILE_VERSION; at++) {
        const step = SESSIONS_MIGRATIONS[at]
        if (!step) throw new Error(`there is no upgrade from file version ${at}`)
        upgraded = step(upgraded)
      }
      const d = sessionsFileSchema.parse(upgraded)
      return [plural(d.sessions.length, 'recorded session')]
    }
  },
  {
    name: QUICK_FILE,
    label: 'Quick actions (hotkeys)',
    required: false,
    currentVersion: QUICK_FILE_VERSION,
    describe(_v, raw) {
      const d = quickFileSchema.parse(raw)
      return [plural(Object.values(d.hotkeys).filter((h) => h !== null).length, 'hotkey')]
    }
  },
  // voice: begin
  {
    name: VOICE_FILE,
    label: 'Voice commands (settings)',
    required: false,
    currentVersion: VOICE_FILE_VERSION,
    describe(_v, raw) {
      const d = voiceFileSchema.parse(raw)
      return [d.enabled ? 'voice commands on' : 'voice commands off']
    }
  },
  // voice: end
  {
    name: NETQ_FILE,
    label: 'Network quality (targets and game servers)',
    required: false,
    currentVersion: NETQ_FILE_VERSION,
    describe(_v, raw) {
      const d = netqFileSchema.parse(raw)
      return [plural(d.targets.length, 'target'), plural(Object.keys(d.gameServers).length, 'game with servers', 'games with servers')]
    }
  },
  // isp: begin
  {
    name: ISP_FILE,
    label: 'Network quality: ISP evidence log',
    required: false,
    currentVersion: ISP_FILE_VERSION,
    describe(_v, raw) {
      const d = ispFileSchema.parse(raw)
      return [plural(d.windows.length, 'problem minute'), plural(Object.keys(d.coverage).length, 'day with measurements', 'days with measurements')]
    }
  },
  // isp: end
  {
    name: BOOST2_CONFIG_FILE,
    label: 'Advanced boost (per-game choices)',
    required: false,
    currentVersion: BOOST2_CONFIG_VERSION,
    describe(_v, raw) {
      const d = boost2ConfigFileSchema.parse(raw)
      return [plural(Object.keys(d.games).length, 'game with advanced choices', 'games with advanced choices')]
    }
  },
  {
    name: BOOST_COMPARE_FILE,
    label: 'Advanced boost comparisons',
    required: false,
    currentVersion: BOOST_COMPARE_VERSION,
    describe(_v, raw) {
      const d = compareFileSchema.parse(raw)
      return [plural(d.runs.length, 'comparison run')]
    }
  },
  // tune: begin
  {
    name: AUTOTUNE_FILE,
    label: 'Auto-tune (what it learned per game)',
    required: false,
    currentVersion: AUTOTUNE_VERSION,
    describe(_v, raw) {
      const d = autotuneFileSchema.parse(raw)
      const games = Object.values(d.games)
      const kept = games.reduce((n, g) => n + Object.values(g.units).filter((u) => u.status === 'kept' || u.override === 'keep').length, 0)
      return [plural(games.filter((g) => g.enabled).length, 'game being tuned', 'games being tuned'), plural(kept, 'tweak kept', 'tweaks kept'), d.paused ? 'paused' : 'not paused']
    }
  },
  // tune: end
  // extras: begin
  {
    name: STARTUP_FILE,
    label: 'Startup manager (change history)',
    required: false,
    currentVersion: STARTUP_FILE_VERSION,
    describe(_v, raw) {
      const d = startupFileSchema.parse(raw)
      return [plural(d.changes.length, 'recorded change')]
    }
  },
  {
    name: DISPLAY_FILE,
    label: 'Display refresh rate per game',
    required: false,
    currentVersion: DISPLAY_FILE_VERSION,
    describe(_v, raw) {
      const d = displayFileSchema.parse(raw)
      return [plural(Object.keys(d.perGame).length, 'game with a refresh rate', 'games with a refresh rate'), d.active ? 'a refresh rate is changed right now' : 'nothing changed right now']
    }
  },
  {
    name: NOTIFICATIONS_FILE,
    label: 'Notification centre',
    required: false,
    currentVersion: NOTIFICATIONS_FILE_VERSION,
    describe(_v, raw) {
      const d = notificationsFileSchema.parse(raw)
      return [plural(d.items.length, 'notice')]
    }
  },
  // extras: end
  // diary: begin
  {
    name: DIARY_FILE,
    label: 'Play diary (notes and what changed)',
    required: false,
    currentVersion: DIARY_FILE_VERSION,
    describe(_v, raw) {
      const d = diaryFileSchema.parse(raw)
      return [plural(d.entries.filter((e) => e.note !== '').length, 'note'), plural(d.entries.length, 'diary entry', 'diary entries')]
    }
  },
  // diary: end
  // saferun: begin
  {
    name: SAFERUN_FILE,
    label: 'Safe Run (runs of files tried in Windows Sandbox)',
    required: false,
    currentVersion: SAFERUN_FILE_VERSION,
    describe(_v, raw) {
      const d = saferunFileSchema.parse(raw)
      return [plural(d.runs.length, 'kept run')]
    }
  },
  // saferun: end
  // runcard: begin
  {
    name: RUNCARDS_FILE,
    label: 'Run Cards (cards you imported)',
    required: false,
    currentVersion: RUNCARDS_FILE_VERSION,
    describe(_v, raw) {
      const d = runcardsFileSchema.parse(raw)
      return [plural(d.cards.length, 'imported card')]
    }
  },
  // runcard: end
  // coach: begin
  {
    name: COACH_FILE,
    label: 'Local AI coach (the model you chose)',
    required: false,
    currentVersion: COACH_FILE_VERSION,
    describe(_v, raw) {
      const d = coachFileSchema.parse(raw)
      return [d.model === null ? 'coach off' : `model ${d.model}`]
    }
  },
  // coach: end
  // storagechat: begin
  {
    name: STORAGE_HISTORY_FILE,
    label: 'Storage chat (compact totals of earlier scans)',
    required: false,
    currentVersion: STORAGE_HISTORY_VERSION,
    describe(_v, raw) {
      const d = storageHistorySchema.parse(raw)
      return [plural(d.scans.length, 'remembered scan') + ' (at most ' + MAX_HISTORY + ')']
    }
  },
  // storagechat: end
  // scenes: begin
  {
    name: SCENES_FILE,
    label: 'Scenes (named bundles of settings)',
    required: false,
    currentVersion: SCENES_FILE_VERSION,
    describe(_v, raw) {
      const d = scenesFileSchema.parse(raw)
      const lines = [plural(d.scenes.length, 'scene') + ` (at most ${MAX_SCENES})`]
      if (d.active) lines.push(`"${d.active.sceneName}" is on`)
      return lines
    }
  },
  // scenes: end
  // restore: begin
  {
    name: JOURNAL_FILE,
    label: 'Change history (restore points)',
    required: false,
    currentVersion: JOURNAL_FILE_VERSION,
    describe(_v, raw) {
      const d = journalFileSchema.parse(raw)
      const on = d.entries.filter((e) => e.status === 'applied' || e.status === 'persistent').length
      return [plural(d.entries.length, 'recorded change'), `${on} still applied`]
    }
  },
  // restore: end
  // blackbox: begin (settings only; the events are in the shared PCBlackBox folder and are never part of a backup)
  {
    name: BLACKBOX_FILE,
    label: 'PC Black Box (on/off and how long events are kept)',
    required: false,
    currentVersion: BLACKBOX_FILE_VERSION,
    describe(_v, raw) {
      const d = blackBoxFileSchema.parse(raw)
      return [d.enabled ? 'on' : 'off', `kept ${d.retentionDays} days or ${d.maxMegabytes} MB`]
    }
  },
  // blackbox: end
  // health: begin
  {
    name: HEALTH_FILE,
    label: 'Hardware health (one reading per day)',
    required: false,
    currentVersion: HEALTH_FILE_VERSION,
    describe(_v, raw) {
      const d = healthFileSchema.parse(raw)
      return [plural(d.days.length, 'daily reading'), plural(d.latest.length, 'item')]
    }
  },
  // health: end
  // conductor: begin
  {
    name: CONDUCTOR_FILE,
    label: 'Game run sheets (steps switched off, step order, last run)',
    required: false,
    currentVersion: CONDUCTOR_FILE_VERSION,
    describe(_v, raw) {
      const d = conductorFileSchema.parse(raw)
      const games = Object.values(d.games)
      return [plural(games.length, 'game'), plural(games.filter((g) => g.off.length > 0 || g.order.length > 0).length, 'customised sheet')]
    }
  },
  // conductor: end
  {
    name: GUIDE_FILE,
    label: 'Getting-started help (checklist and tour)',
    required: false,
    currentVersion: GUIDE_FILE_VERSION,
    describe(_v, raw) {
      const d = guideFileSchema.parse(raw)
      return [d.tourSeenVersion > 0 ? `tour seen (version ${d.tourSeenVersion})` : 'tour not seen yet']
    }
  }
]

export const DATA_FILE_NAMES: readonly string[] = DATA_FILES.map((f) => f.name)

export function dataFileSpec(name: string): DataFileSpec | null {
  return DATA_FILES.find((f) => f.name === name) ?? null
}

function firstIssue(err: unknown): string {
  if (err instanceof z.ZodError) {
    const issue = err.issues[0]
    return issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : 'does not match the expected shape'
  }
  return (err as Error).message
}

/** Read the text of one data file against its spec. Never throws: the answer says what is wrong. */
export function inspectDataFile(spec: DataFileSpec, text: string): DataFileInspection {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    return { state: 'invalid', reason: `not JSON (${(err as Error).message})` }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { state: 'invalid', reason: 'the file is not a JSON object' }
  const version = (raw as { version?: unknown }).version
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return { state: 'invalid', reason: 'version: missing or not a whole number' }
  if (version > spec.currentVersion) return { state: 'newer', version, known: spec.currentVersion }
  try {
    return { state: 'ok', version, summary: spec.describe(version, raw) }
  } catch (err) {
    return { state: 'invalid', reason: firstIssue(err) }
  }
}
