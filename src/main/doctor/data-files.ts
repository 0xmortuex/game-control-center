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
import { t } from '../i18n'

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

export const DATA_FILES: readonly DataFileSpec[] = [
  // nlcontrol: begin
  {
    name: NL_FILE,
    get label(): string {
      return t('doctor.files.label.quickFindSentenceRuns')
    },
    required: false,
    currentVersion: NL_FILE_VERSION,
    describe(_v, raw) {
      const d = nlFileSchema.parse(raw)
      return [t('doctor.files.n.rememberedRun', { count: d.runs.length }), d.model === null ? t('doctor.files.rulesOnly') : t('doctor.files.helperModel', { model: d.model })]
    }
  },
  // nlcontrol: end
  {
    name: DATA_FILE,
    get label(): string {
      return t('doctor.files.label.settingsProfilesGamesAndCrosshairs')
    },
    required: true,
    currentVersion: APP_DATA_VERSION,
    describe(version, raw) {
      // Older versions are upgraded by the app at its next start (with its own backup), so they are valid here too.
      const schema = version === 1 ? appDataV1Schema : version === 2 ? appDataV2Schema : appDataSchema
      const d = schema.parse(raw) as { games: unknown[]; bypassProfiles: unknown[]; crosshairs?: unknown[] }
      return [t('doctor.files.n.game', { count: d.games.length }), t('doctor.files.n.bypassProfile', { count: d.bypassProfiles.length }), t('doctor.files.n.savedCrosshair', { count: d.crosshairs?.length ?? 0 })]
    }
  },
  {
    name: MIC_FILE,
    get label(): string {
      return t('doctor.files.label.audioPageMicrophone')
    },
    required: false,
    currentVersion: MIC_DATA_VERSION,
    describe(_v, raw) {
      const d = micFileSchema.parse(raw)
      return [t('doctor.files.preset', { preset: d.settings.preset })]
    }
  },
  {
    name: SOUNDS_FILE,
    get label(): string {
      return t('doctor.files.label.audioPageSoundboard')
    },
    required: false,
    currentVersion: SOUNDS_FILE_VERSION,
    describe(_v, raw) {
      const d = soundsFileSchema.parse(raw)
      return [t('doctor.files.n.sound', { count: d.sounds.length }), t('doctor.files.n.category', { count: d.categories.length })]
    }
  },
  // mixer: begin
  {
    name: MIXER_FILE,
    get label(): string {
      return t('doctor.files.label.audioPageAppVolumesMixer')
    },
    required: false,
    currentVersion: MIXER_FILE_VERSION,
    describe(_v, raw) {
      const d = mixerFileSchema.parse(raw)
      return [t('doctor.files.n.gameRule', { count: Object.keys(d.rules).length }), t('doctor.files.n.appStillChanged', { count: d.held.length })]
    }
  },
  // mixer: end
  // battery: begin
  {
    name: BATTERY_FILE,
    get label(): string {
      return t('doctor.files.label.batteryPageSettingsAndLevelHistory')
    },
    required: false,
    currentVersion: BATTERY_FILE_VERSION,
    describe(v, raw) {
      // An older file is upgraded by the app at its next start (with its own copy), so it is valid here too.
      let upgraded: unknown = raw
      for (let at = v; at < BATTERY_FILE_VERSION; at++) {
        const step = BATTERY_MIGRATIONS[at]
        if (!step) throw new Error(t('doctor.files.noUpgrade', { version: at }))
        upgraded = step(upgraded)
      }
      const d = batteryFileSchema.parse(upgraded)
      const points = Object.values(d.devices).reduce((n, dev) => n + dev.history.length, 0)
      return [t('doctor.files.n.device', { count: Object.keys(d.devices).length }), t('doctor.files.n.historyPoint', { count: points })]
    }
  },
  // battery: end
  {
    name: TOOLS_FILE,
    get label(): string {
      return t('doctor.files.label.toolsPageCleaningLog')
    },
    required: false,
    currentVersion: TOOLS_DATA_VERSION,
    describe(_v, raw) {
      const d = toolsDataSchema.parse(raw)
      return [t('doctor.files.n.cleaningLogEntry', { count: d.cleanLog.length })]
    }
  },
  {
    name: BYPASS_EXTRA_FILE,
    get label(): string {
      return t('doctor.files.label.zapretInTheAppImportRecordAndHostlistUnd')
    },
    required: false,
    currentVersion: BYPASS_EXTRA_VERSION,
    describe(_v, raw) {
      const d = bypassExtraSchema.parse(raw)
      return [d.bundle ? t('doctor.files.zapretImported', { files: t('doctor.files.n.file', { count: d.bundle.files.length }) }) : t('doctor.files.nothingImported'), t('doctor.files.n.undoStep', { count: d.hostlistHistory.length })]
    }
  },
  {
    name: SESSIONS_FILE,
    get label(): string {
      return t('doctor.files.label.playSessionHistory')
    },
    required: false,
    currentVersion: SESSIONS_FILE_VERSION,
    describe(v, raw) {
      // An older file is upgraded by the app at its next start (with its own copy), so it is valid here too.
      let upgraded: unknown = raw
      for (let at = v; at < SESSIONS_FILE_VERSION; at++) {
        const step = SESSIONS_MIGRATIONS[at]
        if (!step) throw new Error(t('doctor.files.noUpgrade', { version: at }))
        upgraded = step(upgraded)
      }
      const d = sessionsFileSchema.parse(upgraded)
      return [t('doctor.files.n.recordedSession', { count: d.sessions.length })]
    }
  },
  {
    name: QUICK_FILE,
    get label(): string {
      return t('doctor.files.label.quickActionsHotkeys')
    },
    required: false,
    currentVersion: QUICK_FILE_VERSION,
    describe(_v, raw) {
      const d = quickFileSchema.parse(raw)
      return [t('doctor.files.n.hotkey', { count: Object.values(d.hotkeys).filter((h) => h !== null).length })]
    }
  },
  // voice: begin
  {
    name: VOICE_FILE,
    get label(): string {
      return t('doctor.files.label.voiceCommandsSettings')
    },
    required: false,
    currentVersion: VOICE_FILE_VERSION,
    describe(_v, raw) {
      const d = voiceFileSchema.parse(raw)
      return [d.enabled ? t('doctor.files.voiceOn') : t('doctor.files.voiceOff')]
    }
  },
  // voice: end
  {
    name: NETQ_FILE,
    get label(): string {
      return t('doctor.files.label.networkQualityTargetsAndGameServers')
    },
    required: false,
    currentVersion: NETQ_FILE_VERSION,
    describe(_v, raw) {
      const d = netqFileSchema.parse(raw)
      return [t('doctor.files.n.target', { count: d.targets.length }), t('doctor.files.n.gameWithServers', { count: Object.keys(d.gameServers).length })]
    }
  },
  // isp: begin
  {
    name: ISP_FILE,
    get label(): string {
      return t('doctor.files.label.networkQualityISPEvidenceLog')
    },
    required: false,
    currentVersion: ISP_FILE_VERSION,
    describe(_v, raw) {
      const d = ispFileSchema.parse(raw)
      return [t('doctor.files.n.problemMinute', { count: d.windows.length }), t('doctor.files.n.dayWithMeasurements', { count: Object.keys(d.coverage).length })]
    }
  },
  // isp: end
  {
    name: BOOST2_CONFIG_FILE,
    get label(): string {
      return t('doctor.files.label.advancedBoostPerGameChoices')
    },
    required: false,
    currentVersion: BOOST2_CONFIG_VERSION,
    describe(_v, raw) {
      const d = boost2ConfigFileSchema.parse(raw)
      return [t('doctor.files.n.gameWithAdvancedChoices', { count: Object.keys(d.games).length })]
    }
  },
  {
    name: BOOST_COMPARE_FILE,
    get label(): string {
      return t('doctor.files.label.advancedBoostComparisons')
    },
    required: false,
    currentVersion: BOOST_COMPARE_VERSION,
    describe(_v, raw) {
      const d = compareFileSchema.parse(raw)
      return [t('doctor.files.n.comparisonRun', { count: d.runs.length })]
    }
  },
  // tune: begin
  {
    name: AUTOTUNE_FILE,
    get label(): string {
      return t('doctor.files.label.autoTuneWhatItLearnedPerGame')
    },
    required: false,
    currentVersion: AUTOTUNE_VERSION,
    describe(_v, raw) {
      const d = autotuneFileSchema.parse(raw)
      const games = Object.values(d.games)
      const kept = games.reduce((n, g) => n + Object.values(g.units).filter((u) => u.status === 'kept' || u.override === 'keep').length, 0)
      return [t('doctor.files.n.gameBeingTuned', { count: games.filter((g) => g.enabled).length }), t('doctor.files.n.tweakKept', { count: kept }), d.paused ? t('doctor.files.paused') : t('doctor.files.notPaused')]
    }
  },
  // tune: end
  // extras: begin
  {
    name: STARTUP_FILE,
    get label(): string {
      return t('doctor.files.label.startupManagerChangeHistory')
    },
    required: false,
    currentVersion: STARTUP_FILE_VERSION,
    describe(_v, raw) {
      const d = startupFileSchema.parse(raw)
      return [t('doctor.files.n.recordedChange', { count: d.changes.length })]
    }
  },
  {
    name: DISPLAY_FILE,
    get label(): string {
      return t('doctor.files.label.displayRefreshRatePerGame')
    },
    required: false,
    currentVersion: DISPLAY_FILE_VERSION,
    describe(_v, raw) {
      const d = displayFileSchema.parse(raw)
      return [t('doctor.files.n.gameWithARefreshRate', { count: Object.keys(d.perGame).length }), d.active ? t('doctor.files.refreshChanged') : t('doctor.files.nothingChanged')]
    }
  },
  {
    name: NOTIFICATIONS_FILE,
    get label(): string {
      return t('doctor.files.label.notificationCentre')
    },
    required: false,
    currentVersion: NOTIFICATIONS_FILE_VERSION,
    describe(_v, raw) {
      const d = notificationsFileSchema.parse(raw)
      return [t('doctor.files.n.notice', { count: d.items.length })]
    }
  },
  // extras: end
  // diary: begin
  {
    name: DIARY_FILE,
    get label(): string {
      return t('doctor.files.label.playDiaryNotesAndWhatChanged')
    },
    required: false,
    currentVersion: DIARY_FILE_VERSION,
    describe(_v, raw) {
      const d = diaryFileSchema.parse(raw)
      return [t('doctor.files.n.note', { count: d.entries.filter((e) => e.note !== '').length }), t('doctor.files.n.diaryEntry', { count: d.entries.length })]
    }
  },
  // diary: end
  // saferun: begin
  {
    name: SAFERUN_FILE,
    get label(): string {
      return t('doctor.files.label.safeRunRunsOfFilesTriedInWindowsSandbox')
    },
    required: false,
    currentVersion: SAFERUN_FILE_VERSION,
    describe(_v, raw) {
      const d = saferunFileSchema.parse(raw)
      return [t('doctor.files.n.keptRun', { count: d.runs.length })]
    }
  },
  // saferun: end
  // runcard: begin
  {
    name: RUNCARDS_FILE,
    get label(): string {
      return t('doctor.files.label.runCardsCardsYouImported')
    },
    required: false,
    currentVersion: RUNCARDS_FILE_VERSION,
    describe(_v, raw) {
      const d = runcardsFileSchema.parse(raw)
      return [t('doctor.files.n.importedCard', { count: d.cards.length })]
    }
  },
  // runcard: end
  // coach: begin
  {
    name: COACH_FILE,
    get label(): string {
      return t('doctor.files.label.localAICoachTheModelYouChose')
    },
    required: false,
    currentVersion: COACH_FILE_VERSION,
    describe(_v, raw) {
      const d = coachFileSchema.parse(raw)
      return [d.model === null ? t('doctor.files.coachOff') : t('doctor.files.model', { model: d.model })]
    }
  },
  // coach: end
  // storagechat: begin
  {
    name: STORAGE_HISTORY_FILE,
    get label(): string {
      return t('doctor.files.label.storageChatCompactTotalsOfEarlierScans')
    },
    required: false,
    currentVersion: STORAGE_HISTORY_VERSION,
    describe(_v, raw) {
      const d = storageHistorySchema.parse(raw)
      return [t('doctor.files.atMost', { what: t('doctor.files.n.rememberedScan', { count: d.scans.length }), max: MAX_HISTORY })]
    }
  },
  // storagechat: end
  // scenes: begin
  {
    name: SCENES_FILE,
    get label(): string {
      return t('doctor.files.label.scenesNamedBundlesOfSettings')
    },
    required: false,
    currentVersion: SCENES_FILE_VERSION,
    describe(_v, raw) {
      const d = scenesFileSchema.parse(raw)
      const lines = [t('doctor.files.atMost', { what: t('doctor.files.n.scene', { count: d.scenes.length }), max: MAX_SCENES })]
      if (d.active) lines.push(t('doctor.files.sceneOn', { name: d.active.sceneName }))
      return lines
    }
  },
  // scenes: end
  // restore: begin
  {
    name: JOURNAL_FILE,
    get label(): string {
      return t('doctor.files.label.changeHistoryRestorePoints')
    },
    required: false,
    currentVersion: JOURNAL_FILE_VERSION,
    describe(_v, raw) {
      const d = journalFileSchema.parse(raw)
      const on = d.entries.filter((e) => e.status === 'applied' || e.status === 'persistent').length
      return [t('doctor.files.n.recordedChange', { count: d.entries.length }), t('doctor.files.stillApplied', { count: on })]
    }
  },
  // restore: end
  // blackbox: begin (settings only; the events are in the shared PCBlackBox folder and are never part of a backup)
  {
    name: BLACKBOX_FILE,
    get label(): string {
      return t('doctor.files.label.pcBlackBoxOnOffAndHowLongEventsAreKept')
    },
    required: false,
    currentVersion: BLACKBOX_FILE_VERSION,
    describe(_v, raw) {
      const d = blackBoxFileSchema.parse(raw)
      return [d.enabled ? t('doctor.files.on') : t('doctor.files.off'), t('doctor.files.kept', { days: d.retentionDays, mb: d.maxMegabytes })]
    }
  },
  // blackbox: end
  // health: begin
  {
    name: HEALTH_FILE,
    get label(): string {
      return t('doctor.files.label.hardwareHealthOneReadingPerDay')
    },
    required: false,
    currentVersion: HEALTH_FILE_VERSION,
    describe(_v, raw) {
      const d = healthFileSchema.parse(raw)
      return [t('doctor.files.n.dailyReading', { count: d.days.length }), t('doctor.files.n.item', { count: d.latest.length })]
    }
  },
  // health: end
  // conductor: begin
  {
    name: CONDUCTOR_FILE,
    get label(): string {
      return t('doctor.files.label.gameRunSheetsStepsSwitchedOffStepOrderLa')
    },
    required: false,
    currentVersion: CONDUCTOR_FILE_VERSION,
    describe(_v, raw) {
      const d = conductorFileSchema.parse(raw)
      const games = Object.values(d.games)
      return [t('doctor.files.n.game', { count: games.length }), t('doctor.files.n.customisedSheet', { count: games.filter((g) => g.off.length > 0 || g.order.length > 0).length })]
    }
  },
  // conductor: end
  {
    name: GUIDE_FILE,
    get label(): string {
      return t('doctor.files.label.gettingStartedHelpChecklistAndTour')
    },
    required: false,
    currentVersion: GUIDE_FILE_VERSION,
    describe(_v, raw) {
      const d = guideFileSchema.parse(raw)
      return [d.tourSeenVersion > 0 ? t('doctor.files.tourSeen', { version: d.tourSeenVersion }) : t('doctor.files.tourNotSeen')]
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
    return issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : t('doctor.files.wrongShape')
  }
  return (err as Error).message
}

/** Read the text of one data file against its spec. Never throws: the answer says what is wrong. */
export function inspectDataFile(spec: DataFileSpec, text: string): DataFileInspection {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    return { state: 'invalid', reason: t('doctor.files.notJson', { error: (err as Error).message }) }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { state: 'invalid', reason: t('doctor.files.notObject') }
  const version = (raw as { version?: unknown }).version
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return { state: 'invalid', reason: t('doctor.files.badVersion') }
  if (version > spec.currentVersion) return { state: 'newer', version, known: spec.currentVersion }
  try {
    return { state: 'ok', version, summary: spec.describe(version, raw) }
  } catch (err) {
    return { state: 'invalid', reason: firstIssue(err) }
  }
}
