/**
 * Normal (non-elevated) app: windows, tray, hotkeys, IPC, and the controller.
 *
 * Environment switches:
 *   GCC_SAFE_MODE=1  every system change is replaced by a log line (gamma,
 *                    boost, helper, hotkeys). Used for screenshots/demos.
 *   GCC_DATA_DIR=..  use another data folder instead of %APPDATA%\game-control-center.
 *   GCC_LIBRARY_FIXTURE=<folder>  (only together with GCC_SAFE_MODE=1) installed-game detection
 *                    reads that folder instead of this PC; see src/main/library/fixture.ts.
 */
import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, clipboard, dialog, globalShortcut, net, Notification, powerMonitor, screen, session, shell, type Tray } from 'electron'
import { APP_ID, APP_NAME, DATA_FILE, GAMMA_RESTORE_FILE, HELPER_LOG_FILE, HELPER_SESSION_FILE } from '../shared/app'
import type { EventChannel, EventMap } from '../shared/ipc'
import { APP_DATA_VERSION, type AppData } from '../shared/schemas'
import { identityRamp } from '../shared/gamma-curve'
import { crosshairToFileText, encodeShareCode, parseCrosshairFileText, parseCrosshairText } from '../shared/crosshair-codes'
import type { Rect } from '../shared/crosshair-geometry'
import type { CrosshairSpec, DisplayInfo } from '../shared/schemas'
import { BypassManager } from './bypass/manager'
import { parseBatPreset, validateWinwsArgs } from './bypass/winws-args'
import { createRealBoostOps, createSafeModeBoostOps } from './boost/real-ops'
// boost2: begin
import { AdvancedBoostService } from './boost2/service'
import { createRealAdvancedOps, createRealReader, createSafeModeAdvancedOps } from './boost2/real-ops'
// boost2: end
// tune: begin
import { AutoTuneService } from './boost2/tune-service'
// tune: end
import { QuickTestService } from './boost2/quick-service' // quick
import { AppController } from './controller'
import { CrosshairService, type CrosshairDriver, type DisplayProvider } from './crosshair/service'
import { runEditCommand } from './edit'
import { GammaController, gammaRestoreSchema, type GammaDevice } from './gamma/controller'
import { listenForHelper } from './helper/host'
import { HelperLog } from './helper/log'
import { HelperConnection } from './helper/connection'
import { installHelper, uninstallHelper, type InstallContext } from './helper/install'
import { writeSession } from './helper/session'
import { isHelperTaskInstalled, runHelperTask } from './helper/setup'
import { readDiskIndex } from './tools/mft/client'
import { registerHotkeys } from './hotkeys'
import { registerIpc, type IpcHandlers } from './ipc'
import { installUnhandledRejectionReporter } from './unhandled'
import { InvalidDataFileError, readJsonFile, removeFile, writeJsonFile } from './json-file'
import { realDetectFs } from './library/detect'
import { fixtureDetectContext } from './library/fixture'
import { LibraryService } from './library/service'
import { readSteamPathFromRegistry } from './library/steam-registry'
import { pidsWithVisibleWindow, processCreationTime, readForegroundWindow, readGammaRamp, snapshotProcesses, writeGammaRamp } from './native/win32'
import { OverlayKeeper, type KeeperDisplay } from './overlay/overlay-keeper'
import { readUserNotificationState } from './native/notification-state'
import type { TargetProbe } from './overlay/fps-target'
import { DNS_PRESETS, readDns } from './network/dns'
import { PingMonitor } from './network/monitor'
import { pingOnce } from './network/ping'
import { realSensorDeps, SensorReader } from './overlay/sensors'
import { throttleFixtureReading } from './overlay/throttle-fixture' // throttle
import { localCounterPath } from './native/pdh'
import type { OverlayMetrics } from '../shared/types'
import { listPowerPlans } from './power/powercfg'
import { getProcessPaths, groupByName, listProcesses } from './processes/list'
import { realScheduler } from './processes/watcher'
import { addRobloxPreset, applySettingsPatch, createDefaultData, DataStore, removeBypassProfile, removeCrosshair, removeGame, upsertBypassProfile, upsertCrosshair, upsertGame } from './store'
import { createCrosshairWindow, createMainWindow, createOverlayWindow, createTaskbarBarWindow, overlayBounds, pageUrl, type RendererLocation } from './windows'
import { createTray, updateTray } from './tray'
import { fmt, mainLanguage, setMainLanguage, t, t as mainT, t as tMain } from './i18n'
import { i18nFor } from '../shared/i18n'
import { languageFromLocales, type Language } from '../shared/i18n'
import { desiredShortcut, ensureStartShortcut } from './start-shortcut'
// mic: begin
import os from 'node:os'
import { MIC_FILE, micFileSchema } from '../shared/mic'
import { MicService } from './mic/service'
// mic: end
// zapret: begin
import { BYPASS_EXTRA_FILE, ZAPRET_DIR_NAME } from '../shared/zapret'
import { runFile } from './exec'
import { powershellFileVersion } from './zapret/bundle'
import { ExtraStore } from './zapret/extra-store'
import { fixtureProbe, fixtureRunner, loadZapretFixture } from './zapret/fixture'
import { realLegacyProbe } from './zapret/legacy'
import { ZapretService } from './zapret/service'
import { randomNonce } from './helper/setup'
// zapret: end
// tools: begin (imports)
import { spawn } from 'node:child_process'
import { createToolsHandlers } from './tools/handlers'
import { ToolsService } from './tools/service'
import { emptyWorkingSet, readMemoryInfo, readProcesses } from './tools/win32-tools'
import { readUninstallEntries } from './tools/uninstall'
// tools: end (imports)
// sounds: begin
import { startSounds, type SoundsRuntime } from './sounds'
// sounds: end
import { AudioHub } from './audio/hub' // audio: the microphone and the soundboard together
// mixer: begin
import { FileMixerBackend, PowerShellMixerBackend, type MixerBackend } from './mixer/backend'
import { MixerService } from './mixer/service'
import { MixerStore } from './mixer/store'
import { MIXER_FILE } from '../shared/mixer'
// mixer: end
// doctor: begin (imports)
import { REQUIRED_BUNDLE_FILES } from '../shared/zapret'
import { winwsBinDir } from './bypass/winws-args'
import { applyStagedRestore, STAGED_DIR } from './doctor/backup'
import { parseActiveScheme, parseGameMode } from './doctor/checks'
import { createDoctorHandlers } from './doctor/handlers'
import { HealthService } from './health/service' // health
import { fixtureReaders, realReaders } from './health/readers' // health
import { DoctorService } from './doctor/service'
// runcard: begin
import { createRedactor } from './doctor/redact'
import { PRESETS, TWEAKS, matchingPreset } from '../shared/boost2'
import { RUNCARDS_FILE } from '../shared/runcard'
import { RunCardService } from './runcard/service'
// runcard: end
// diary: begin
import { DIARY_FILE, type DiaryFacts } from '../shared/diary'
import { DiaryService } from './diary/service'
// diary: end
// coach: begin
import { COACH_FILE } from '../shared/coach'
import { CoachService } from './coach/service'
// coach: end
// storagechat: begin
import { STORAGE_HISTORY_FILE } from '../shared/storage-chat'
import { StorageChatService } from './storage/service'
// storagechat: end
// scenes: begin
import { SCENES_FILE } from '../shared/scenes'
import { createSceneBackend } from './scenes/backend'
import { SceneEngine } from './scenes/engine'
// scenes: end
import { ExecError, runPowerShell } from './exec'
import { hashFileSha256 } from './mic/discovery'
import { PRESENTMON_SHIPPED_NAME, signatureNote } from './overlay/presentmon-gate'
import { readAuthenticodeSignature } from './overlay/signature-read'
// doctor: end (imports)
// netq: begin (imports)
import dns from 'node:dns'
import { realBenchDeps } from './netq/dns-bench'
import { DOCTOR_HTTPS_URL, httpsHead, readDefaultGateway } from './netq/doctor'
import { fixtureRouteRunner, loadNetqFixture } from './netq/fixture'
import { createNetqHandlers } from './netq/handlers'
import { icmpProbe, probeTarget, tcpProbe } from './netq/probes'
import { NetqService } from './netq/service'
import { fixtureWifiReaders, readWlanInterfaces, readWlanNetworks, readWlanPowerSaving } from './netq/wifi-read' // wifi
import { WifiShield } from './netq/wifi-service' // wifi
// netq: end (imports)
// isp: begin (imports)
import { createIspHandlers } from './netq/isp-handlers'
import { IspService } from './netq/isp-service'
import { realRouteRunner } from './netq/route'
// isp: end (imports)
// sessions: begin (play-session history and the quick actions)
import { collectBindings, ownerLabel } from '../shared/sound-hotkeys'
import { SESSIONS_FILE } from '../shared/sessions'
import { QUICK_FILE } from '../shared/quick-actions'
import { QuickService } from './quick/service'
import { GUIDE_FILE } from '../shared/guide' // guide: import
// voice: begin
import { otherHotkeys } from '../shared/quick-actions'
import { VOICE_FILE } from '../shared/voice'
import { VoiceService } from './voice/service'
import { FakeRecogniser } from './voice/fake'
import { WindowsRecogniser } from './voice/recogniser'
// voice: end
import { GuideService } from './guide/service' // guide: import
import { HEARTBEAT_MS, SessionsService } from './sessions/service'
import { readSessionContext } from './sessions/context' // regress
import { buildRegression } from './sessions/regression' // regress
import { ForecastService } from './forecast/service' // forecast
import { blackBoxFacts } from '../shared/regression-facts' // forecast
// lag: begin (imports)
import { LagCounterSource } from './lag/counters'
import { FixtureLagInputs } from './lag/fixture'
import { RealLagInputs } from './lag/inputs'
import { LagRecorder, OverheadMeter, type LagInputs } from './lag/recorder'
// flight: begin (imports)
import { exportFileName, incidentMarkdown, sessionIncidentsMarkdown } from '../shared/lag-export'
import { buildLeaderboard, leaderboardMarkdown } from '../shared/culprits' // leaderboard
import { NEIGHBOURHOOD_SECONDS, type LagIncident, type LagNeighbourLine } from '../shared/lag'
import { tabCulpritFor } from '../shared/lag-engine' // culprit
import { eventsAround } from '../shared/pcbb'
import { maskText } from '../shared/pcbb/registry'
import { describeEvent as describeBlackBoxEvent } from '../shared/blackbox-logic'
// flight: end (imports)
// lag: end (imports)
// extras: begin (imports)
import { DISPLAY_FILE, NOTIFICATIONS_FILE, STARTUP_FILE, type NoticeKind } from '../shared/extras'
import { DisplayService, MemoryDisplayBackend } from './extras/display'
import { createRealDisplayBackend } from './extras/display-real'
import { FRAMES_FIXTURE_EXE, FrameCollector, syntheticFrames } from './extras/frames'
import { readGameReadyFacts } from './extras/game-ready'
// acgate: begin (imports)
import { gameGateRow } from '../shared/acgate'
import { createAcgateHandlers } from './acgate/handlers'
import { readDriverFacts } from './acgate/driver-scan'
import { AcGateService, loadAcTable } from './acgate/service'
// acgate: end
// setup: begin (imports)
import { createSetupHandlers } from './setup/handlers'
import { realSetupReaders } from './setup/readers'
import { SetupChecksService } from './setup/service'
// setup: end
// conductor: begin (imports)
import { createConductorHandlers } from './conductor/handlers'
import { ConductorService } from './conductor/service'
import { CONDUCTOR_FILE } from '../shared/conductor'
// conductor: end
import { createExtrasHandlers } from './extras/handlers'
import { NotificationsService } from './extras/notifications'
import { StartupService } from './extras/startup'
import { createRealStartupRegistry, sampleStartupRegistry } from './extras/startup-real'
// extras: end
// restore: begin (restore points)
import { JOURNAL_FILE } from '../shared/restore'
import { ChangeJournal } from './restore/journal'
// nlcontrol: begin (imports)
import { buildQuickActions } from '../shared/quick-actions'
import { NL_FILE } from '../shared/nlcontrol'
import { isUndoable } from '../shared/restore'
import { isEmptyPlan as isEmptyBoostPlan } from './boost/plan'
import { createRealActions } from './nlcontrol/actions'
import { createFakePc } from './nlcontrol/fake'
import { createNlHandlers } from './nlcontrol/handlers'
import { createOllamaAssist } from './nlcontrol/ollama'
import { NlControlService } from './nlcontrol/service'
import type { GateDecision, GateFeature } from '../shared/acgate'
// nlcontrol: end
import { createRestoreHandlers } from './restore/handlers'
import { fixtureJournalFile, fixtureOwners } from './restore/fixture'
import { boost2Owner, boostOwner, displayOwner, dnsOwner, gammaOwner, micOwner, mixerOwner, startupOwner } from './restore/owners'
import { RestoreService } from './restore/service'
// restore: end
// battery: begin (the wireless headset's and mouse's battery: read-only HID queries, history in battery.json)
import { BATTERY_FILE, taskbarItems, trayLines } from '../shared/battery'
import { TaskbarBar } from './battery/taskbar-bar'
import { createTaskbarNative } from './battery/taskbar-win'
import { createBatteryDrivers, presenceMark, readAllDevices } from './battery/drivers'
import { fixtureBatteryReader } from './battery/fixture'
import { createBatteryHandlers } from './battery/handlers'
import { createWinHidBus } from './battery/hid-win'
import { BatteryService } from './battery/service'
// battery: end
// deps: begin (getting what a feature needs: pinned + verified downloads, official pages)
import { DepsService } from './deps/service'
import { createDepsHandlers } from './deps/handlers'
import { extractWithTar, runInstallerElevated, windowsBootTime } from './deps/platform'
import { analyseCable } from './doctor/checks'
// deps: end
// sessions: end
// blackbox: begin (PC Black Box: one local event timeline in the shared PCBlackBox folder)
import { BLACKBOX_FILE } from '../shared/blackbox'
import { queryEvents, resolveDir } from '../shared/pcbb'
import { benchVerdictEvent, doctorVerdictEvent, journalObserver, noticeEvent, sessionHooksWithBlackBox } from './blackbox/adapter'
import { blackBoxDiagnosticsLines } from './blackbox/doctor'
import { createBlackboxHandlers } from './blackbox/handlers'
import { BlackBoxService } from './blackbox/service'
// blackbox: end
// saferun: begin
import { SAFERUN_DIR, SAFERUN_FILE } from '../shared/saferun'
import { createSaferunHandlers } from './saferun/handlers'
import { fakeLauncher, realFeatureReader, realLauncher, type FakeMode } from './saferun/platform'
import { SafeRunService } from './saferun/service'
// saferun: end

function openStore(dataDir: string, language: Language, onMigrated: (from: number, backup: string) => void): DataStore | null {
  const file = path.join(dataDir, DATA_FILE)
  // A new install points the Zapret folder at the app's own copy (filled by a Zapret import).
  const defaults = (): ReturnType<typeof createDefaultData> => createDefaultData(path.join(dataDir, ZAPRET_DIR_NAME), language)
  try {
    return DataStore.open(file, defaults, onMigrated)
  } catch (err) {
    if (!(err instanceof InvalidDataFileError)) throw err
    const choice = dialog.showMessageBoxSync({
      type: 'error',
      title: APP_NAME,
      message: t('main.settingsUnreadable.message'),
      detail: t('main.settingsUnreadable.detail', { error: err.message }),
      buttons: [t('main.settingsUnreadable.quit'), t('main.settingsUnreadable.keepCopy')],
      defaultId: 0,
      cancelId: 0
    })
    if (choice !== 1) return null
    fs.renameSync(file, `${file}.broken-${Date.now()}`)
    return DataStore.open(file, defaults, onMigrated)
  }
}

/** In safe mode the "screen" is an in-memory ramp: nothing touches the real display. */
function memoryGammaDevice(): GammaDevice {
  let ramp = identityRamp()
  return { read: () => Uint16Array.from(ramp), write: (r) => void (ramp = Uint16Array.from(r)) }
}

export async function startApp(): Promise<void> {
  const safeMode = process.env['GCC_SAFE_MODE'] === '1'
  const dataDir = process.env['GCC_DATA_DIR'] ?? path.join(app.getPath('appData'), APP_ID)
  fs.mkdirSync(dataDir, { recursive: true })
  app.setPath('userData', path.join(dataDir, 'electron'))
  app.setAppUserModelId('com.fadiraad.gamecontrolcenter')
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }
  await app.whenReady()
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  session.defaultSession.setPermissionCheckHandler(() => false)

  // doctor: begin (a staged restore is applied here, before any data file is opened)
  let restoreNote: string | null = null
  try {
    const applied = applyStagedRestore(dataDir)
    if (applied) {
      restoreNote = `restore: replaced ${applied.replaced.map((r) => (r.backup ? `${r.name} (old file kept as ${path.basename(r.backup)})` : `${r.name} (new)`)).join(', ')} from a backup made ${applied.backupCreatedAt} by app ${applied.backupAppVersion}`
    }
  } catch (err) {
    // Nothing was restored. The staged folder is kept under another name so the next start is normal and the files can be looked at.
    const kept = path.join(dataDir, `${STAGED_DIR}.failed-${Date.now()}`)
    fs.renameSync(path.join(dataDir, STAGED_DIR), kept)
    dialog.showErrorBox(t('main.restoreFailed.title', { app: APP_NAME }), t('main.restoreFailed.body', { error: (err as Error).message, kept }))
  }
  // doctor: end

  let migrated: { from: number; backup: string } | null = null
  // The first entry is the Windows display language; a settings file without a language follows it at each start.
  const systemLanguage = languageFromLocales([...app.getPreferredSystemLanguages(), app.getLocale()])
  const store = openStore(dataDir, systemLanguage, (from, backup) => {
    migrated = { from, backup }
  })
  if (!store) {
    app.exit(0)
    return
  }
  setMainLanguage(store.get().settings.language ?? systemLanguage)

  // restore: begin (the change journal; every feature below writes to it BEFORE it changes anything)
  // GCC_RESTORE_FIXTURE=1 (safe mode only) starts from a made-up history so the page can be shown without changing anything.
  const restoreFixture = safeMode && process.env['GCC_RESTORE_FIXTURE'] === '1'
  const journalFile = path.join(dataDir, JOURNAL_FILE)
  if (restoreFixture) writeJsonFile(journalFile, fixtureJournalFile(new Date()))
  const restoreProblems: string[] = []
  let restoreLog: (line: string) => void = (line) => void restoreProblems.push(line)
  // blackbox: begin (the folder is PCBB_DIR, else %LOCALAPPDATA%\PCBlackBox; safe mode NEVER touches the real one)
  const blackboxDir = safeMode && !process.env['PCBB_DIR'] ? path.join(dataDir, 'pcbb-safe') : resolveDir()
  const blackbox = new BlackBoxService({
    settingsFile: path.join(dataDir, BLACKBOX_FILE),
    dir: blackboxDir,
    safeMode,
    onProblem: (m) => restoreLog(m),
    openFolder: (dir) => shell.openPath(dir)
  })
  let blackboxSessions: SessionsService | null = null // set below, once the history exists
  let flightGpuClockPct: number | null = null // flight: the card clock as a percent of its maximum, set by the overlay's own reading each second
  const blackboxJournalObserver = journalObserver(
    blackbox,
    (gameName) => blackboxSessions?.activeSessions().find((s) => s.gameName === gameName)?.id ?? null,
    (m) => restoreLog(m)
  )
  // blackbox: end
  let journalSeq = 0
  const journal = new ChangeJournal({
    filePath: journalFile,
    now: () => new Date(),
    newId: () => `j-${Date.now().toString(36)}-${(journalSeq++).toString(36)}`,
    context: () => restoreService.context(),
    onProblem: (line) => restoreLog(line),
    observe: blackboxJournalObserver // blackbox
  })
  const restoreService: RestoreService = new RestoreService({ journal, now: () => new Date(), safeMode, log: (line) => restoreLog(line) })
  // restore: end

  // ---- system pieces (real or safe-mode) -----------------------------------
  const gammaFile = path.join(dataDir, GAMMA_RESTORE_FILE)
  const gamma = new GammaController(safeMode ? memoryGammaDevice() : { read: readGammaRamp, write: writeGammaRamp }, {
    load: () => readJsonFile(gammaFile, gammaRestoreSchema),
    save: (d) => writeJsonFile(gammaFile, d),
    clear: () => removeFile(gammaFile)
  }, undefined, journal) // restore: the change journal

  // Last line of defence: put the screen back even if the app crashes.
  process.on('uncaughtException', (err) => {
    const problems: string[] = []
    try {
      gamma.restore()
    } catch (restoreErr) {
      problems.push(t('main.crashed.gammaFailed', { error: (restoreErr as Error).message }))
    }
    dialog.showErrorBox(t('main.crashed.title', { app: APP_NAME }), [err.stack ?? String(err), ...problems].join('\n\n'))
    app.exit(1)
  })

  const helperLog = new HelperLog(path.join(dataDir, HELPER_LOG_FILE), 'app')
  // restore: begin (what the journal could not write before the log existed, then everything after)
  restoreLog = (line) => helperLog.error(line)
  for (const line of restoreProblems.splice(0)) helperLog.error(line)
  // restore: end
  // The packaged app keeps one Start menu shortcut with its app identity, so a taskbar pin is this app and not "Electron".
  if (app.isPackaged && !safeMode && process.platform === 'win32') {
    try {
      const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${APP_NAME}.lnk`)
      const outcome = ensureStartShortcut(shell, fs.existsSync, lnk, desiredShortcut(process.execPath, 'com.fadiraad.gamecontrolcenter', APP_NAME))
      if (outcome !== 'unchanged') helperLog.info(`Start menu shortcut ${outcome}: ${lnk}`)
    } catch (err) {
      helperLog.error(`Start menu shortcut: ${(err as Error).message}`)
    }
  }
  if (restoreNote) helperLog.info(restoreNote) // doctor: restore result
  if (migrated) {
    const m: { from: number; backup: string } = migrated
    helperLog.info(`data.json was upgraded from version ${m.from} to ${APP_DATA_VERSION}; the old file is kept as ${m.backup}`)
  }
  const helper = new HelperConnection({
    safeMode,
    isInstalled: isHelperTaskInstalled,
    listen: (pipe, token) => listenForHelper({ pipePath: pipe, token, log: (line) => helperLog.info(line) }),
    writeSession: (s) => writeSession(dataDir, s),
    removeSession: () => removeFile(path.join(dataDir, HELPER_SESSION_FILE)),
    runTask: runHelperTask,
    logPath: helperLog.file,
    log: (line) => helperLog.info(line)
  })
  const bypass = new BypassManager({
    request: (cmd) => helper.request(cmd),
    profiles: () => ({ profiles: store.get().bypassProfiles, zapretDir: store.get().settings.zapretDir }),
    // protected games: no start/stop of the bypass (WinDivert) while an anti-cheat game that did not ask for it runs
    blockedBy: (action) => controller.protectedBypassBlock(action)
  })
  const boostOps = safeMode
    ? createSafeModeBoostOps((line) => console.log(line))
    : createRealBoostOps({
        setPriority: async (pid, level) => {
          await helper.request({ type: 'process.setPriority', pid, level })
        },
        setPowerPlan: async (guid) => {
          await helper.request({ type: 'power.setActive', guid })
        }
      })
  const ping = new PingMonitor({ ping: (host) => pingOnce(host), scheduler: realScheduler })

  // ---- windows -------------------------------------------------------------
  const devServerUrl = !app.isPackaged ? (process.env['ELECTRON_RENDERER_URL'] ?? null) : null
  const loc: RendererLocation = { devServerUrl, rendererDir: path.join(__dirname, '../renderer') }
  const preload = path.join(__dirname, '../preload/index.js')
  const iconPath = path.join(app.getAppPath(), 'resources', 'icon.png')
  const trayIconPath = path.join(app.getAppPath(), 'resources', 'tray.png')
  const settings = store.get().settings
  // mic: begin (the page's own "start minimised"; the global option above still works)
  let micStartMinimised = false
  try {
    micStartMinimised = readJsonFile(path.join(dataDir, MIC_FILE), micFileSchema)?.app.startMinimised ?? false
  } catch (err) {
    // A broken mic.json is dealt with (kept as a copy, logged) when the service opens it below.
    console.error(`mic.json could not be read at startup: ${(err as Error).message}`)
  }
  // mic: end
  let mainWindow: BrowserWindow | null = createMainWindow({ preload, loc, icon: iconPath, show: !settings.startMinimized && !micStartMinimised && !process.argv.includes('--minimised'), dark: settings.theme === 'dark' })
  let overlayWindow: BrowserWindow | null = null
  let overlayKeeper: OverlayKeeper | null = null // keeps the overlay window on top and on the game's display
  let quitting = false
  let cleanedUp = false

  const send = <E extends EventChannel>(win: BrowserWindow | null, channel: E, payload: EventMap[E]): void => {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
  }
  const showMain = (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      mainWindow = createMainWindow({ preload, loc, icon: iconPath, show: true, dark: store.get().settings.theme === 'dark' })
      hookMainWindow(mainWindow)
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
  const hookMainWindow = (win: BrowserWindow): void => {
    win.on('close', (e) => {
      if (!quitting) {
        e.preventDefault()
        win.hide()
      }
    })
    // Windows logoff or shutdown: close the running games' sessions as an ordinary quit (the next start does the restore).
    win.on('session-end', () => controller.endSessionsForWindowsExit())
    // The overlay is raised again when the app's own window takes or gives up the focus (it may have gone behind the game).
    win.on('focus', () => overlayKeeper?.nudge('app window focus'))
    win.on('blur', () => overlayKeeper?.nudge('app window blur'))
    win.on('show', () => overlayKeeper?.nudge('app window show'))
    win.on('hide', () => overlayKeeper?.nudge('app window hide'))
    win.on('restore', () => overlayKeeper?.nudge('app window restore'))
    win.on('minimize', () => overlayKeeper?.nudge('app window minimize'))
  }
  hookMainWindow(mainWindow)

  // ---- overlay -------------------------------------------------------------
  const sensors = new SensorReader(
    realSensorDeps(localCounterPath, (message) => controller.reportError(t('main.err.overlay', { error: message })), () => powerMonitor.isOnBatteryPower()) // throttle: AC/battery
  )
  let metricsTimer: NodeJS.Timeout | null = null
  let reading = false
  const pushMetrics = async (): Promise<void> => {
    if (reading || !overlayWindow) return
    reading = true
    try {
      let sensorsNow = await sensors.read()
      if (throttleFixture) sensorsNow = throttleFixtureReading(throttleTick++, sensorsNow) // throttle: safe-mode demo only
      const first = ping.data()[0]
      const fps = controller.currentFps()
      // extras: begin (the frame-time graph and the session summary's load averages)
      const runningExes = controller.runningGames().map((g) => g.exe)
      if (framesFixture) frames.onFrames(FRAMES_FIXTURE_EXE, [{ pid: 1, swapChain: 'fixture', frametimesMs: syntheticFrames(fixtureTick++) }])
      frames.onSensors(runningExes, sensorsNow.cpuLoad.value, sensorsNow.gpuLoad.value)
      const recentFrames = frames.drainRecent(framesFixture ? [FRAMES_FIXTURE_EXE] : runningExes)
      // bottleneck: begin (one second of system readings for the Bottleneck coach; unread values stay null)
      {
        let ramFreePct: number | null = null
        let commitPct: number | null = null
        try {
          const mem = readMemoryInfo()
          ramFreePct = mem.totalBytes > 0 ? (mem.availableBytes / mem.totalBytes) * 100 : null
          commitPct = mem.commitLimitBytes > 0 ? (mem.committedBytes / mem.commitLimitBytes) * 100 : null
        } catch {
          // memory not readable this second: the sample says so with nulls, the verdict lists "ram" as missing
        }
        const m = sensorsNow
        // flight: begin (the same reading the Bottleneck coach gets; no extra read)
        {
          const clk = m.gpuClock?.value ?? null
          const clkMax = m.gpuClockMax?.value ?? null
          flightGpuClockPct = clk !== null && clkMax !== null && clkMax > 0 ? Math.min(100, (clk / clkMax) * 100) : null
        }
        // flight: end
        frames.onSystem(framesFixture ? [FRAMES_FIXTURE_EXE] : runningExes, {
          cpu: m.cpuLoad.value,
          maxCore: m.cpuMaxCore?.value ?? null,
          gpu: m.gpuLoad.value,
          ramFreePct,
          commitPct,
          disk: m.diskBusy?.value ?? null,
          gpuTemp: m.gpuTemp.value,
          cpuTemp: m.cpuTemp.value,
          clockMhz: m.gpuClock?.value ?? null,
          clockMaxMhz: m.gpuClockMax?.value ?? null,
          ping: first?.stats.last ?? null,
          thr: m.throttle?.reading ?? null // throttle
        }, recentFrames)
      }
      // bottleneck: end
      // extras: end
      const metrics: OverlayMetrics = {
        at: Date.now(),
        fps: fps.fps,
        fpsLow1: fps.low1,
        fpsLow01: fps.low01,
        fpsSource: fps.source,
        ping: first ? { label: first.label, ms: first.stats.last } : null,
        sensors: sensorsNow,
        ...(recentFrames.length > 0 ? { frametimesMs: recentFrames } : {}) // extras
      }
      send(overlayWindow, 'overlay:metrics', metrics)
      send(mainWindow, 'overlay:metrics', metrics) // the Overlay page shows the same numbers and reasons
      advanced.onMetrics(metrics) // boost2: the A/B measurement reads the same readings the overlay shows
      tune.onMetrics(metrics) // tune: Auto-tune's steady-state blocks read the same readings
      quickTest.onMetrics(metrics) // quick: the Quick test's parts read them too (after the compare recorder above)
    } catch (err) {
      controller.reportError(t('main.err.overlaySensors', { error: (err as Error).message }))
    } finally {
      reading = false
    }
  }
  const displayLabel = (d: Electron.Display): string => {
    const all = screen.getAllDisplays()
    const primary = screen.getPrimaryDisplay().id
    return `Display ${all.findIndex((x) => x.id === d.id) + 1}${d.id === primary ? ' (main)' : ''}, ${d.size.width}x${d.size.height} DIP at ${d.bounds.x},${d.bounds.y}`
  }
  const keeperDisplay = (d: Electron.Display): KeeperDisplay => ({ label: displayLabel(d), workArea: d.workArea })
  overlayKeeper = new OverlayKeeper({
    window: () => (overlayWindow && !overlayWindow.isDestroyed() ? overlayWindow : null),
    wanted: () => controller.isOverlayVisible(),
    scheduler: realScheduler,
    foreground: () => readForegroundWindow(),
    isGameProcess: (pid) => controller.isGameProcess(pid),
    notificationState: () => readUserNotificationState(),
    programName: (pid) => snapshotProcesses().find((p) => p.pid === pid)?.name ?? null,
    displayFor: (r) => keeperDisplay(screen.getDisplayMatching(screen.screenToDipRect(null, { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top }))),
    displays: () => screen.getAllDisplays().map(keeperDisplay),
    place: (wa) => overlayBounds(store.get().settings.overlay.position, wa),
    ownPid: process.pid,
    now: () => Date.now(),
    log: (line) => controller.noteOverlay(line),
    problem: (m) => controller.reportError(m)
  })
  screen.on('display-metrics-changed', () => overlayKeeper?.nudge('display change'))
  screen.on('display-added', () => overlayKeeper?.nudge('display added'))
  screen.on('display-removed', () => overlayKeeper?.nudge('display removed'))
  const setOverlayVisible = (visible: boolean): void => {
    const o = store.get().settings.overlay
    if (visible) {
      if (!overlayWindow || overlayWindow.isDestroyed()) {
        const placedOn = overlayKeeper?.workArea() ?? null
        overlayWindow = createOverlayWindow({ preload, loc, position: o.position, opacity: o.opacity, ...(placedOn ? { workArea: placedOn } : {}) })
        const w = overlayWindow
        w.webContents.once('did-finish-load', () => {
          send(w, 'i18n:language', mainLanguage())
          send(w, 'overlay:settings', store.get().settings.overlay)
        })
      }
      overlayWindow.showInactive()
      overlayKeeper?.start()
      overlayKeeper?.nudge('overlay shown')
      if (!metricsTimer) metricsTimer = setInterval(() => void pushMetrics(), 1000)
      void pushMetrics()
    } else {
      if (metricsTimer) clearInterval(metricsTimer)
      metricsTimer = null
      sensors.stop() // ends the typeperf processes; they start again when the overlay is shown
      overlayKeeper?.stop()
      overlayWindow?.hide()
    }
  }

  // ---- crosshair -----------------------------------------------------------
  // A separate transparent, click-through, non-focusable window (not the stats overlay). It is
  // only a window on the desktop: nothing is injected into a game, and it ends with the process.
  let crosshairWindow: BrowserWindow | null = null
  let crosshairSpec: CrosshairSpec | null = null
  const setCrosshairBounds = (win: BrowserWindow, bounds: Rect): void => {
    win.setBounds(bounds)
    // Moving to a display with another scale factor can resize a window once; applying it again settles it.
    const got = win.getBounds()
    if (got.x !== bounds.x || got.y !== bounds.y || got.width !== bounds.width || got.height !== bounds.height) win.setBounds(bounds)
  }
  const crosshairDriver: CrosshairDriver = {
    show(spec, bounds) {
      crosshairSpec = spec
      if (!crosshairWindow || crosshairWindow.isDestroyed()) {
        const win = createCrosshairWindow({ preload, loc, bounds })
        crosshairWindow = win
        win.webContents.on('did-finish-load', () => send(win, 'crosshair:spec', { spec: crosshairSpec }))
        win.on('closed', () => {
          if (crosshairWindow === win) {
            crosshairWindow = null
            crosshairService.windowLost()
          }
        })
      } else {
        setCrosshairBounds(crosshairWindow, bounds)
        send(crosshairWindow, 'crosshair:spec', { spec })
      }
      if (!crosshairWindow.isVisible()) crosshairWindow.showInactive()
    },
    hide() {
      crosshairWindow?.hide()
    },
    destroy() {
      const win = crosshairWindow
      crosshairWindow = null
      if (win && !win.isDestroyed()) win.destroy()
    }
  }
  let lastForegroundProblem: string | null = null
  const displayProvider: DisplayProvider = {
    list: (): DisplayInfo[] => {
      const primary = screen.getPrimaryDisplay().id
      return screen.getAllDisplays().map((d, i) => ({
        id: d.id,
        label: t(d.id === primary ? 'main.display.labelMain' : 'main.display.label', { n: i + 1, width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor), scale: fmt().percent(Math.round(d.scaleFactor * 100)) }),
        primary: d.id === primary,
        bounds: d.bounds,
        scaleFactor: d.scaleFactor
      }))
    },
    gameWindowDip: (pids): Rect | null => {
      try {
        const fg = readForegroundWindow()
        lastForegroundProblem = null
        if (!fg || fg.pid === process.pid) return null
        if (pids.length > 0 && !pids.includes(fg.pid)) return null
        const r = fg.rect
        if (r.right <= r.left || r.bottom <= r.top) return null
        return screen.screenToDipRect(null, { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top })
      } catch (err) {
        // Reading the window in front is optional (the main display is used without it), but the reason is not hidden.
        const text = t('main.err.foreground', { error: (err as Error).message })
        if (lastForegroundProblem !== text) {
          lastForegroundProblem = text
          controller.reportError(text)
        }
        return null
      }
    }
  }
  const crosshairService: CrosshairService = new CrosshairService({
    data: () => store.get(),
    driver: crosshairDriver,
    displays: displayProvider,
    scheduler: realScheduler,
    reportError: (m) => controller.reportError(m),
    changed: () => controller.notifyChanged(),
    runningPids: () => controller.runningGames().flatMap((g) => g.pids)
  })

  // sessions: begin (play-session history: own file sessions.json; nothing leaves this PC)
  let lagRecorder: LagRecorder | null = null // lag: set below, once the controller exists
  let sessionSeq = 0
  let knownGpuDriver: string | null = null // regress: set by the Black Box start-up read below; the session context reuses it
  const sessionsService = new SessionsService({
    filePath: path.join(dataDir, SESSIONS_FILE),
    safeMode,
    now: () => Date.now(),
    newId: () => `s-${Date.now().toString(36)}-${(sessionSeq++).toString(36)}`,
    emit: (snapshot) => send(mainWindow, 'sessions:snapshot', snapshot),
    incidentsFor: (gameId) => lagRecorder?.incidentsFor(gameId) ?? [], // lag: the lag events of this run
    // regress: begin (one read of the PC's facts when a game starts; a failed field is reported, then left out)
    reportProblem: (m) => controller.reportError(m),
    readContext: (game) =>
      readSessionContext(
        {
          osBuild: () => os.release(),
          gpuDriver: () => knownGpuDriver,
          refreshHz: () => display.state().current.refreshHz,
          // Safe mode never reads this PC's power plans or processes.
          powerPlan: async () => (safeMode ? null : ((await listPowerPlans()).find((p) => p.active)?.name ?? null)),
          exePath: async () => {
            if (safeMode) return null
            const pids = controller.runningGames().find((g) => g.gameId === game.id)?.pids ?? []
            if (pids.length === 0) return null
            for (const p of (await getProcessPaths(pids)).values()) if (p) return p
            return null
          },
          statFile: (p) => fs.statSync(p)
        },
        (m) => controller.reportError(m)
      ),
    // regress: end
    chooseExportPath: async (defaultName) => {
      // Safe mode shows no dialog; a probe may name the file with GCC_SESSIONS_EXPORT_FILE.
      if (safeMode) {
        const forced = process.env['GCC_SESSIONS_EXPORT_FILE']
        if (forced) return forced
        throw new Error(t('main.safe.fileDialogs'))
      }
      const options = { title: t('main.pick.exportSessions'), defaultPath: defaultName, filters: [{ name: t('main.pick.csvFile'), extensions: ['csv'] }] }
      const r = mainWindow && !mainWindow.isDestroyed() ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
      return r.canceled || !r.filePath ? null : r.filePath
    }
  })
  // sessions: end
  blackboxSessions = sessionsService // blackbox
  // blackbox: begin (OS build, GPU driver and app version are compared once with the last start; one read, no timer)
  let diaryGpuDriver: string | null = null // diary: the driver read once at start (the Black Box read), reused as a session's start fact
  void (async () => {
    let gpuDriver: string | null = null
    if (!safeMode) {
      try {
        const { stdout } = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_VideoController | Select-Object -First 1).DriverVersion'], 8000)
        gpuDriver = stdout.trim() === '' ? null : stdout.trim().slice(0, 40)
        knownGpuDriver = gpuDriver // regress
      } catch (err) {
        restoreLog(`PC Black Box: the GPU driver version could not be read: ${(err as Error).message}`)
      }
    }
    diaryGpuDriver = gpuDriver // diary
    blackbox.startup({ osBuild: os.release(), gpuDriver, appVersion: app.getVersion() })
  })()
  // blackbox: end

  // extras: begin (notification centre, frame summary, per-game refresh rate, startup manager; each has its own file)
  let noticeSeq = 0
  const notifications = new NotificationsService({
    filePath: path.join(dataDir, NOTIFICATIONS_FILE),
    now: () => Date.now(),
    newId: () => `n-${Date.now().toString(36)}-${(noticeSeq++).toString(36)}`,
    emit: (snapshot) => send(mainWindow, 'notifications:snapshot', snapshot),
    onAdded: (n) => blackbox.emit(noticeEvent(n.id, n.kind, n.title)) // blackbox
  })
  const recordNotice = (kind: NoticeKind, title: string, body: string): void => {
    const problem = notifications.add(kind, title, body)
    // Logged, not reported again: a report would itself become a notice.
    if (problem) helperLog.error(`Notification centre: ${problem}`)
  }
  const frames = new FrameCollector(os.cpus().length) // bottleneck: logical processors
  // GCC_FRAMES_FIXTURE=1 (safe mode only): synthetic frames so the Overlay page's graph can be shown without a game.
  const framesFixture = safeMode && process.env['GCC_FRAMES_FIXTURE'] === '1'
  let fixtureTick = 0
  // throttle: begin (GCC_THROTTLE_FIXTURE=1, safe mode only: made-up throttle readings for screenshots)
  const throttleFixture = safeMode && process.env['GCC_THROTTLE_FIXTURE'] === '1'
  let throttleTick = 0
  // throttle: end
  // Safe mode never asks Windows to change the display: the mode lives in memory.
  const display = new DisplayService({
    filePath: path.join(dataDir, DISPLAY_FILE),
    safeMode,
    backend: safeMode ? new MemoryDisplayBackend() : createRealDisplayBackend(),
    recorder: journal, // restore
    log: (line) => helperLog.info(line)
  })
  let startupSeq = 0
  const startup = new StartupService({
    filePath: path.join(dataDir, STARTUP_FILE),
    safeMode,
    // Safe mode lists a made-up set and keeps every change in memory; it does not read or write this PC's registry.
    registry: safeMode
      ? sampleStartupRegistry()
      : createRealStartupRegistry({
          env: process.env,
          readShortcut: (lnk) => {
            try {
              return shell.readShortcutLink(lnk).target || null
            } catch (err) {
              helperLog.info(`startup: could not read the shortcut ${lnk}: ${(err as Error).message}`)
              return null
            }
          }
        }),
    now: () => new Date(),
    newId: () => `c-${Date.now().toString(36)}-${(startupSeq++).toString(36)}`,
    self: { names: [APP_NAME, 'GameControlCenter', 'game-control-center'], exePath: process.execPath },
    recorder: journal, // restore
    log: (line) => helperLog.info(line)
  })
  // extras: end
  // boost2: begin (advanced boost: its own files boost2.json, boost2-session.json and boost-compare.json)
  const advancedOps = safeMode
    ? createSafeModeAdvancedOps((line) => console.log(line))
    : createRealAdvancedOps({
        setThrottle: async (pid, controlMask, stateMask) => {
          await helper.request({ type: 'process.setThrottling', pid, controlMask, stateMask })
        },
        setCpuSets: async (pid, ids) => {
          await helper.request({ type: 'process.setCpuSets', pid, ids })
        },
        setPowerSetting: async (scheme, setting, value) => {
          await helper.request({ type: 'power.setSetting', scheme, setting, value })
        },
        setPriority: async (pid, level) => {
          await helper.request({ type: 'process.setPriority', pid, level })
        }
      })
  const advanced = new AdvancedBoostService({
    dataDir,
    ops: advancedOps,
    reader: createRealReader(),
    games: () => store.get().games,
    ownPids: new Set([process.pid]),
    runningPids: (gameId) => controller.runningGames().find((g) => g.gameId === gameId)?.pids ?? [],
    gameChildren: (gameId) => controller.gameChildren(gameId),
    helperConnected: () => helper.isConnected(),
    changed: () => controller.notifyChanged(),
    recorder: journal // restore
  })
  // boost2: end

  // acgate: begin (the bundled anti-cheat table and the gate; the table must load or the app says so at start)
  const acgate = new AcGateService({
    table: loadAcTable(path.join(app.getAppPath(), 'resources')),
    // `library` is created further down; the gate only asks for presets when a game starts or a page opens.
    presets: () => library.snapshot().presets,
    readFacts: () => readDriverFacts()
  })
  // acgate: end
  // tune: begin (Auto-tune: its own file autotune.json; every change still goes through the advanced boost above)
  const tune = new AutoTuneService({
    dataDir,
    advanced,
    games: () => store.get().games,
    runningPids: (gameId) => controller.runningGames().find((g) => g.gameId === gameId)?.pids ?? [],
    helperConnected: () => helper.isConnected(),
    overlayOn: () => overlayWindow !== null && !overlayWindow.isDestroyed(),
    changed: () => controller.notifyChanged(),
    reportError: (m) => controller.reportError(m)
  })
  // tune: end
  // quick: begin (Quick test: switches the boost through the advanced boost above; no file of its own)
  const quickTest = new QuickTestService({
    advanced,
    games: () => store.get().games,
    runningPids: (gameId) => controller.runningGames().find((g) => g.gameId === gameId)?.pids ?? [],
    trialRunning: (gameId) => tune.trialRunning(gameId),
    changed: () => controller.notifyChanged(),
    reportError: (m) => controller.reportError(m),
    every: (ms, fn) => {
      const timer = setInterval(fn, ms)
      return () => clearInterval(timer)
    }
  })
  // quick: end

  // diary: begin (Play Diary: own file diary.json; one cheap read per session start; nothing leaves this PC)
  const diaryRedactor = createRedactor({ userName: os.userInfo().username, homeDir: os.homedir(), computerName: os.hostname() })
  const diary = new DiaryService({
    filePath: path.join(dataDir, DIARY_FILE),
    now: () => Date.now(),
    sessions: () => sessionsService.snapshot().sessions,
    activeIds: () => sessionsService.activeSessions().map((s) => s.id),
    redact: diaryRedactor,
    chooseExportPath: async (defaultName) => {
      // Safe mode shows no dialog; a probe may name the file with GCC_DIARY_EXPORT_FILE.
      if (safeMode) {
        const forced = process.env['GCC_DIARY_EXPORT_FILE']
        if (forced) return forced
        throw new Error(t('main.safe.fileDialogs'))
      }
      const options = { title: t('main.pick.saveDiary'), defaultPath: defaultName, filters: [{ name: t('main.pick.markdownFile'), extensions: ['md'] }] }
      const r = mainWindow && !mainWindow.isDestroyed() ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
      return r.canceled || !r.filePath ? null : r.filePath
    }
  })
  /** The facts of a session start: the display mode and boost config are in memory; the power plan is one small powercfg call. Each is null when it cannot be read. */
  const readDiaryFacts = async (gameId: string): Promise<DiaryFacts> => {
    let refreshHz: number | null = null
    const hz = display.state().current.refreshHz
    if (hz > 0) refreshHz = Math.round(hz)
    let powerPlan: string | null = null
    if (!safeMode) {
      try {
        const { stdout } = await runFile('powercfg.exe', ['/getactivescheme'])
        powerPlan = parseActiveScheme(stdout)?.name.slice(0, 60) ?? null
      } catch (err) {
        restoreLog(`Play Diary: the power plan could not be read: ${(err as Error).message}`)
      }
    }
    let boostPreset: string | null = null
    let tweaks: string[] = []
    if (store.get().games.some((g) => g.id === gameId)) {
      const cfg = advanced.config(gameId)
      const matched = matchingPreset(cfg.tweaks)
      boostPreset = matched ? (PRESETS.find((p) => p.id === matched)?.title ?? null) : null
      tweaks = cfg.tweaks.map((id) => (TWEAKS.find((t) => t.id === id)?.title ?? id).slice(0, 80)).slice(0, 40)
    }
    return { driver: diaryGpuDriver, refreshHz, powerPlan, boostPreset, tweaks }
  }
  const sessionHooks = sessionHooksWithBlackBox(sessionsService, blackbox, (m) => restoreLog(m))
  const diarySessionHooks: typeof sessionHooks = {
    ...sessionHooks,
    gameStarted(game, applied) {
      sessionHooks.gameStarted(game, applied)
      // Errors are logged in the app log, not shown as a game problem: the diary is an extra.
      void (async () => {
        const s = sessionsService.activeSessions().find((a) => a.gameId === game.id)
        if (!s) return
        if (diary.snapshot().entries.some((e) => e.sessionId === s.id && e.facts !== null)) return
        const started = sessionsService.snapshot().active.find((a) => a.id === s.id)
        if (!started) return
        diary.recordFacts({ sessionId: s.id, gameId: s.gameId, gameName: s.gameName, startedAt: started.startedAt }, await readDiaryFacts(game.id))
      })().catch((err: unknown) => restoreLog(`Play Diary: could not record the start facts: ${(err as Error).message}`))
    }
  }
  // diary: end
  // conductor: begin (what a person switched off or moved per game, and the last run)
  const conductorService = new ConductorService(path.join(dataDir, CONDUCTOR_FILE), () => new Set(store.get().games.map((g) => g.id)))
  // conductor: end

  // ---- controller ----------------------------------------------------------
  let tray: Tray | null = null
  let statusTimer: NodeJS.Timeout | null = null
  // Read only: which window is in front, parent PIDs and which PIDs own a visible window. A failed read is
  // reported once per distinct message and the choice falls back to the list order; it is never silent.
  let lastTargetProblem: string | null = null
  const targetRead = <T,>(what: 'foreground' | 'tree' | 'windows', read: () => T): T | undefined => {
    try {
      lastTargetProblem = null
      return read()
    } catch (err) {
      const text = t(`main.err.target.${what}`, { error: (err as Error).message })
      if (lastTargetProblem !== text) {
        lastTargetProblem = text
        controller.reportError(text)
      }
      return undefined
    }
  }
  const fpsTargetProbe: TargetProbe = {
    foregroundPid: () => targetRead('foreground', () => readForegroundWindow()?.pid ?? null) ?? null,
    parentMap: () => targetRead('tree', () => new Map(snapshotProcesses().map((p) => [p.pid, p.ppid] as const))),
    visibleWindowPids: () => targetRead('windows', () => pidsWithVisibleWindow()),
    processes: () => targetRead('tree', () => snapshotProcesses()),
    createdAt: (pid) => processCreationTime(pid)
  }
  const controller: AppController = new AppController({
    store,
    dataDir,
    safeMode,
    helper,
    bypass,
    gamma,
    boostOps,
    ping,
    listProcesses,
    listPowerPlans,
    readDns,
    fpsTarget: fpsTargetProbe,
    crosshair: crosshairService,
    sessions: diarySessionHooks, // sessions: history (blackbox: listening; diary: start facts)
    advanced: quickTest.wrapHooks(tune.wrapHooks(advanced, () => store.get().games)), // boost2: advanced boost (tune: Auto-tune decides the start of the games it tunes; quick: a game exit ends a Quick test first)
    frames, // extras: frame summary
    display, // extras: display refresh rate
    restore: { recorder: journal, gameStarted: (g) => restoreService.gameStarted(g), gameExited: (g) => restoreService.gameExited(g) }, // restore: restore points
    notices: recordNotice, // extras: notification centre
    acgate, // acgate: anti-cheat gate
    conductor: conductorService, // conductor: run sheet choice and last run
    // audio: begin (a microphone preset per game; the hub exists once the microphone and the sounds are up)
    audio: {
      hasPreset: (game) => audioHub?.hasPreset(game.id) ?? false, // acgate
      gameStarted: async (game) => {
        await audioHub?.gameStarted(game.id, game.name) // mixer: the name goes on the history line
      },
      gameExited: async (game) => (await audioHub?.gameExited(game.id)) ?? [],
      // Part of the controller's init, before the watcher can see a game that is still running.
      recoverOnStartup: async () => (await audioHub?.recoverOnStartup()) ?? null
    },
    // audio: end
    // scenes: begin (offered or applied when a bound game starts; left when it exits)
    scenes: {
      gameStarted: async (game) => {
        const engine = sceneEngine
        const b = engine?.bindingFor(game.id)
        if (!engine || !b) return null
        if (!b.auto) return { title: t('main.scene.ready.title', { game: game.name }), body: t('main.scene.ready.body', { scene: b.scene.name }) }
        const on = engine.state().active
        if (on) return { title: t('main.scene.ready.title', { game: game.name }), body: t('main.scene.busy.body', { scene: b.scene.name, other: on.sceneName }) }
        const r = await engine.apply(b.scene.id, { forGameId: game.id })
        if (!r.ok) {
          const why = r.failedStep ? t('main.scene.failed.step', { step: r.failedStep.label, error: r.failedStep.error }) : ''
          const body = r.stuck.length > 0 ? t('main.scene.failed.bodyStuck', { why, stuck: r.stuck.join(', ') }) : t('main.scene.failed.body', { why })
          return { title: t('main.scene.failed.title', { scene: b.scene.name }), body }
        }
        const done = r.outcomes.filter((o) => o.result === 'applied').length
        const left = r.outcomes.filter((o) => o.result === 'skipped').length
        const body = left > 0 ? t('main.scene.on.bodyLeft', { count: done, left, game: game.name }) : t('main.scene.on.body', { count: done, game: game.name })
        return { title: t('main.scene.on.title', { scene: b.scene.name }), body }
      },
      gameExited: async (game) => {
        const engine = sceneEngine
        if (!engine || !engine.activeFor(game.id)) return []
        const r = await engine.leave()
        return r.ok ? [] : r.outcomes.filter((o) => o.result === 'rollback-failed').map((o) => t('main.scene.rollbackFailed', { scene: r.sceneName, label: o.label, reason: o.reason ?? t('main.scene.unknownReason') }))
      },
      shutdown: async () => {
        const engine = sceneEngine
        if (!engine || !engine.state().active) return []
        const r = await engine.leave()
        return r.ok ? [] : r.outcomes.filter((o) => o.result === 'rollback-failed').map((o) => t('main.scene.rollbackFailed', { scene: r.sceneName, label: o.label, reason: o.reason ?? t('main.scene.unknownReason') }))
      }
    },
    // scenes: end
    weakGuard: {
      weakReason: (game) => library.weakReasonFor(game),
      insideOwnFolder: (game, pids) => library.runsInsideOwnFolder(game, pids)
    },
    scheduler: realScheduler,
    ownPids: new Set([process.pid]),
    ui: {
      notify: (title, body, onClick) => {
        recordNotice('info', title, body) // extras: every toast is also kept in the notification centre
        if (safeMode) {
          // Safe mode shows nothing outside the app window.
          console.log(`[safe mode] notification: ${title} - ${body}`)
          return
        }
        const n = new Notification({ title, body, icon: iconPath })
        if (onClick) n.on('click', onClick)
        n.show()
      },
      setOverlayVisible,
      statusChanged: () => {
        if (statusTimer) return
        statusTimer = setTimeout(() => {
          statusTimer = null
          const status = controller.getStatus()
          send(mainWindow, 'status', status)
          if (tray) updateTray(tray, status, store.get(), trayActions, mic.trayItems()) // mic: arg
        }, 80)
      },
      navigate: (page, gameId) => {
        showMain()
        send(mainWindow, 'navigate', gameId ? { page, gameId } : { page })
      }
    }
  })
  bypass.on('log', (line) => send(mainWindow, 'bypass:log', line))

  /** A failed tray or hotkey action: the key's text is "<what>: {error}". */
  const showError = (key: 'main.err.startBypass' | 'main.err.stopBypass' | 'main.err.gamma' | 'main.err.restoreBoost' | 'main.err.soundHotkeys' | 'main.err.stopSounds' | 'main.err.crosshair', err: unknown): void => {
    controller.reportError(t(key, { error: (err as Error).message }))
  }
  // A promise nobody awaited that rejects is shown as the dashboard's last problem (and kept in the log), not lost.
  installUnhandledRejectionReporter(process, (message) => {
    helperLog.error(message)
    controller.reportError(message)
  })
  // sounds: begin
  let sounds: SoundsRuntime | null = null // set below; the tray and hotkey code runs before and after it
  // sounds: end
  let audioHub: AudioHub | null = null // audio: set once the microphone and the sounds exist
  let sceneEngine: SceneEngine | null = null // scenes: set once the microphone exists (its steps need it)
  let mixerService: MixerService | null = null // mixer: set with the audio hub
  // sessions: begin
  let quick: QuickService | null = null // set below, like `sounds`
  let voice: VoiceService | null = null // voice: set below; its push key must not clash with a sound or quick key
  /** The strip also shows Sounds and Microphone state, which change on their own. */
  const pushQuick = (): void => {
    if (quick) send(mainWindow, 'quick:state', quick.state())
  }
  // sessions: end
  let battery: BatteryService | null = null // battery: set below, like `quick`
  const trayActions = {
    show: showMain,
    batteryLines: () => battery?.trayLines() ?? [], // battery
    // audio: the tray opens the Audio page (and a tab of it) through the same navigate event the page ids use
    openPage: (page: string) => {
      showMain()
      send(mainWindow, 'navigate', { page })
    },
    startBypass: (id: string) => void bypass.start(id).catch((e: unknown) => showError('main.err.startBypass', e)),
    stopBypass: () => void bypass.stop().catch((e: unknown) => showError('main.err.stopBypass', e)),
    toggleOverlay: () => controller.toggleOverlay(),
    toggleCrosshair: () => toggleCrosshair(),
    toggleGamma: () => {
      try {
        controller.toggleGamma()
      } catch (e) {
        showError('main.err.gamma', e)
      }
    },
    restoreBoost: () => void controller.restoreBoostNow().catch((e: unknown) => showError('main.err.restoreBoost', e)),
    // sounds: begin
    get sounds() {
      const s = sounds
      if (!s) return undefined
      return {
        hotkeysEnabled: s.service.snapshot().file.settings.hotkeysEnabled,
        toggleHotkeys: () => {
          try {
            s.service.updateSettings({ hotkeysEnabled: !s.service.snapshot().file.settings.hotkeysEnabled })
          } catch (e) {
            showError('main.err.soundHotkeys', e)
          }
        },
        stopAll: () => void s.service.stop(null).catch((e: unknown) => showError('main.err.stopSounds', e))
      }
    },
    // sounds: end
    // quick: begin (the keys are shown beside the items; the app registers them, not the menu)
    get hotkeys() {
      const s = store.get().settings
      const q = quick?.state().file.hotkeys
      return {
        overlay: s.overlay.hotkey,
        crosshair: s.crosshair.hotkey,
        gamma: s.gamma.hotkey,
        bypass: q?.bypass ?? null,
        restoreBoost: q?.['boost-restore'] ?? null,
        stopSounds: sounds?.service.snapshot().file.settings.stopAllHotkey ?? null
      }
    },
    // quick: end
    quit: () => app.quit()
  }
  const toggleCrosshair = (): void => {
    try {
      crosshairService.toggle()
    } catch (e) {
      showError('main.err.crosshair', e)
      if (!safeMode) new Notification({ title: t('main.crosshairNotShown'), body: (e as Error).message, icon: iconPath }).show()
    }
  }
  tray = createTray(trayIconPath, showMain)

  const applyHotkeys = (): void => {
    const s = store.get().settings
    controller.hotkeyProblems = registerHotkeys(
      { overlay: s.overlay.hotkey, gamma: s.gamma.hotkey, crosshair: s.crosshair.hotkey },
      { overlay: () => controller.toggleOverlay(), gamma: trayActions.toggleGamma, crosshair: toggleCrosshair },
      safeMode ? t('main.safe.hotkeys') : null
    )
    // sounds: begin
    sounds?.service.applyHotkeys() // registerHotkeys clears every global shortcut; put the sound hotkeys back
    // sounds: end
    // quick: begin
    quick?.applyHotkeys() // ... and the quick-action hotkeys
    // quick: end
    voice?.applyKey() // voice: ... and the voice push-to-listen key
  }

  const commit = (next: AppData): AppData => {
    controller.dataChanged()
    send(mainWindow, 'data', next)
    send(overlayWindow, 'overlay:settings', next.settings.overlay)
    crosshairService.refresh()
    return next
  }

  // ---- IPC -----------------------------------------------------------------
  let networkSubscribed = false
  ping.on('samples', (data) => {
    if (networkSubscribed) send(mainWindow, 'network:samples', data)
  })

  // ---- game library --------------------------------------------------------
  const libraryFixture = safeMode ? (process.env['GCC_LIBRARY_FIXTURE'] ?? null) : null
  const library = new LibraryService({
    presetsDir: path.join(app.getAppPath(), 'resources', 'game-presets'),
    log: (line) => helperLog.info(line),
    detectContext: async () =>
      libraryFixture ? fixtureDetectContext(libraryFixture) : { fs: realDetectFs, env: process.env, steamPathFromRegistry: await readSteamPathFromRegistry() },
    listProcesses,
    processPaths: getProcessPaths,
    data: () => store.get(),
    update: (change) => store.update(change)
  })
  library.snapshot() // validate the shipped presets now; a bad file is skipped and logged, never fatal

  // mic: begin
  const micFile = path.join(dataDir, MIC_FILE)
  const makeMic = (): MicService =>
    new MicService({
      dataDir,
      safeMode,
      resourcesDir: app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources'),
      homeDir: os.homedir(),
      execPath: process.execPath,
      ownPids: new Set([process.pid]),
      log: (line) => helperLog.info(line),
      listProcesses,
      processPaths: getProcessPaths,
      pushState: (s) => {
        send(mainWindow, 'mic:state', s)
        pushQuick() // sessions: the quick strip shows the microphone state too
      },
      pushMeters: (m) => send(mainWindow, 'mic:meters', m),
      trayChanged: () => {
        if (tray) updateTray(tray, controller.getStatus(), store.get(), trayActions, mic.trayItems())
      },
      browse: async (kind) => {
        if (safeMode) throw new Error(t('main.safe.typePath'))
        const opts: Electron.OpenDialogOptions = {
          title: kind === 'import' ? t('main.pick.micSettings') : t('main.pick.micEngine'),
          properties: ['openFile'],
          filters: kind === 'import' ? [{ name: 'JSON', extensions: ['json'] }] : [{ name: t('main.pick.program'), extensions: ['exe'] }]
        }
        const r = mainWindow && !mainWindow.isDestroyed() ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts)
        return r.canceled ? null : (r.filePaths[0] ?? null)
      }
    })
  let mic: MicService
  try {
    mic = makeMic()
  } catch (err) {
    if (!(err instanceof InvalidDataFileError)) throw err
    // Keep the broken file as a copy and start the page fresh; the owner's other data is untouched.
    const copy = `${micFile}.broken-${Date.now()}`
    fs.renameSync(micFile, copy)
    helperLog.error(`mic.json was not valid (${err.message}); it is kept as ${copy}`)
    mic = makeMic()
  }
  // mic: end
  // zapret: begin
  // The app's own Zapret copy, hostlist editor, logon autostart and the read-only "other starters" scan.
  // Own data file (bypass-extra.json); GCC_ZAPRET_FIXTURE (safe mode only) replaces this PC's tasks/startup items for screenshots.
  const zapretFixtureFile = safeMode ? (process.env['GCC_ZAPRET_FIXTURE'] ?? null) : null
  const zapretFixture = zapretFixtureFile ? loadZapretFixture(zapretFixtureFile) : null
  const zapretExtra = new ExtraStore(path.join(dataDir, BYPASS_EXTRA_FILE)) // deps: also read by the download card
  const zapret = new ZapretService({
    dataDir,
    extra: zapretExtra,
    settingsZapretDir: () => store.get().settings.zapretDir,
    setSettingsZapretDir: (dir) => void commit(store.update((d) => applySettingsPatch(d, { zapretDir: dir }))),
    profiles: () => store.get().bypassProfiles,
    bypassBusy: () => ['running', 'starting', 'stopping'].includes(bypass.status.state),
    defaultSourceDir: '',
    run: zapretFixture ? fixtureRunner(zapretFixture) : (file, args) => runFile(file, args),
    probe: zapretFixture ? fixtureProbe(zapretFixture) : realLegacyProbe(),
    helperRequest: (cmd) => helper.request(cmd),
    helperTask: {
      installed: async () => !safeMode && (await isHelperTaskInstalled()),
      repin: async () => {
        await installHelper(helperInstallContext())
        // A running helper keeps the arguments it was started with; the next request starts one with the new pin.
        helper.disconnect()
        await helper.refresh()
      }
    },
    goodbyeDpiPids: async () =>
      zapretFixture
        ? zapretFixture.goodbyeDpiPids
        : (await listProcesses()).filter((p) => p.name.toLowerCase() === 'goodbyedpi.exe').map((p) => p.pid),
    clipboard: { readText: () => clipboard.readText(), writeText: (t) => clipboard.writeText(t) },
    browse: async () => {
      const win = mainWindow
      const options = { title: t('main.pick.zapretFolder'), properties: ['openDirectory' as const] }
      const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
      return r.canceled || r.filePaths.length === 0 ? null : (r.filePaths[0] as string)
    },
    bundle: { fileVersion: powershellFileVersion, now: () => new Date(), nonce: randomNonce },
    now: () => new Date(),
    id: randomNonce,
    log: (line) => helperLog.info(line)
  })
  // zapret: end
  // deps: begin
  // Windows' own list of audio endpoints; read only (the Doctor's cable check and the VB-Cable card).
  const audioEndpointNames = async (): Promise<string[]> =>
    (await runPowerShell('Get-PnpDevice -Class AudioEndpoint -PresentOnly | Select-Object -ExpandProperty FriendlyName'))
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s !== '')
  const depsService = new DepsService({
    safeMode,
    rootDir: path.join(dataDir, 'downloads'),
    fetch: (url, init) => net.fetch(url, { signal: init.signal }),
    extract: extractWithTar,
    runElevated: runInstallerElevated,
    detectCable: async () => {
      const c = analyseCable(await audioEndpointNames())
      return c.input !== null && c.output !== null
    },
    openExternal: (url) => shell.openExternal(url),
    zapretImportedFrom: () => zapretExtra.get().bundle?.sourceDir ?? null,
    bootTime: windowsBootTime,
    now: () => new Date(),
    nonce: randomNonce,
    emit: (s) => send(mainWindow, 'deps:state', s),
    log: (line) => helperLog.info(line)
  })
  // deps: end
  /** What the helper task pins: the Zapret folder from Settings and, for the app's own copy, the winws hash confirmed at import. */
  const helperInstallContext = (): InstallContext => ({
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    appPath: app.getAppPath(),
    dataDir,
    zapretDir: store.get().settings.zapretDir,
    importedWinwsSha256: zapret.importedWinwsSha256()
  })
  // tools: begin (service)
  const tools = new ToolsService({
    safeMode,
    dataDir,
    fixtureDir: process.env['GCC_TOOLS_FIXTURE'] ?? null,
    env: process.env,
    tempDir: os.tmpdir(),
    ownFolders: [dataDir],
    ownPids: () => [process.pid],
    ownExePath: process.execPath,
    gameExes: () => store.get().games.map((g) => g.exe),
    gamePids: () => controller.getStatus().runningGames.flatMap((g) => g.pids),
    send: (progress) => send(mainWindow, 'tools:progress', progress),
    trashItem: (p) => shell.trashItem(p),
    showInFolder: (p) => shell.showItemInFolder(p),
    pickFolder: async () => {
      const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
      const opts = { title: t('main.pick.scanFolder'), properties: ['openDirectory' as const] }
      const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
      return r.canceled || r.filePaths.length === 0 ? null : (r.filePaths[0] ?? null)
    },
    spawn,
    readShortcut: (lnk) => {
      try {
        return shell.readShortcutLink(lnk).target || null
      } catch (err) {
        // A shortcut Windows cannot read is not a candidate; it is logged and the other detection sources still run.
        helperLog.info(`tools: could not read the shortcut ${lnk}: ${(err as Error).message}`)
        return null
      }
    },
    detect: { readUninstallEntries },
    memory: { readProcesses, readMemoryInfo, emptyWorkingSet },
    // The space viewer reads a whole NTFS drive from its file table through the admin helper when it can (tools/mft/client.ts).
    diskIndex: (drive, opts) => readDiskIndex(helper, drive, opts),
    log: (line) => helperLog.info(line)
  })
  // tools: end (service)
  // sounds: begin
  const soundsRuntime = startSounds({
    dataDir,
    safeMode,
    preloadDir: path.join(__dirname, '../preload'),
    loc,
    session: session.defaultSession,
    mainWindow: () => mainWindow,
    sendSnapshot: (snapshot) => {
      send(mainWindow, 'sounds:snapshot', snapshot)
      pushQuick() // sessions: the quick strip shows what plays
      if (tray) updateTray(tray, controller.getStatus(), store.get(), trayActions, mic.trayItems())
    },
    sendError: (message) => send(mainWindow, 'sounds:error', { message }),
    reportError: (message) => controller.reportError(message),
    appHotkeys: () => [
      { name: t('main.hotkeyName.overlay'), accelerator: store.get().settings.overlay.hotkey },
      { name: t('main.hotkeyName.gamma'), accelerator: store.get().settings.gamma.hotkey },
      // sessions: begin (a sound must not take a key the crosshair or a quick action holds)
      { name: t('main.hotkeyName.crosshair'), accelerator: store.get().settings.crosshair.hotkey },
      ...(quick?.ownHotkeysNamed() ?? []),
      ...(voice?.ownHotkeysNamed() ?? []) // voice
      // sessions: end
    ],
    isGameActive: () => controller.runningGames().length > 0,
    isProcessRunning: async (exe) => (await listProcesses()).some((p) => p.name.toLowerCase() === exe.toLowerCase())
  })
  sounds = soundsRuntime
  // "Only while a configured game runs" follows the process watcher, which has no hook for this.
  setInterval(() => soundsRuntime.service.syncGate(), 2000).unref()
  app.once('will-quit', () => soundsRuntime.shutdown())
  // sounds: end
  // audio: begin
  // "Duck the microphone while a sound plays", a microphone preset per game and "Test my mic".
  // mixer: begin (per-app volumes: rules per game, put back exactly; GCC_MIXER_FAKE=<json file> in safe mode replaces Windows for probes)
  const mixerFake = safeMode ? (process.env['GCC_MIXER_FAKE'] ?? null) : null
  const mixerBackend: MixerBackend = mixerFake
    ? new FileMixerBackend(mixerFake)
    : safeMode
      ? (() => {
          // Safe mode with Windows itself: the list is a read, a change is refused.
          const real = new PowerShellMixerBackend()
          return {
            check: () => real.check(),
            list: () => real.list(),
            set: () => Promise.reject(new Error(t('main.safe.mixer')))
          }
        })()
      : new PowerShellMixerBackend()
  mixerService = new MixerService({
    backend: mixerBackend,
    store: MixerStore.open(path.join(dataDir, MIXER_FILE)),
    recorder: journal, // restore
    ownExe: path.basename(process.execPath).toLowerCase(),
    safeMode,
    log: (line) => helperLog.info(line),
    reportError: (message) => controller.reportError(message),
    ...(safeMode && process.env['GCC_MIXER_POLL_MS'] ? { pollMs: Number(process.env['GCC_MIXER_POLL_MS']) } : {})
  })
  // mixer: end
  audioHub = new AudioHub({
    mic,
    sounds: soundsRuntime.service,
    mixer: mixerService, // mixer
    reportError: (message) => controller.reportError(message),
    log: (line) => helperLog.info(line),
    recorder: journal // restore
  })
  audioHub.start()
  // audio: end
  // scenes: begin (own file scenes.json; every step goes through the feature that owns the setting)
  let sceneSeq = 0
  sceneEngine = new SceneEngine({
    filePath: path.join(dataDir, SCENES_FILE),
    backend: createSceneBackend({
      safeMode,
      display: {
        current: () => display.state().current,
        supportedHz: () => display.state().supportedHz,
        held: () => display.state().active?.gameName ?? null,
        switchForScene: (who, hz) => display.switchForScene(who, hz),
        restoreNow: () => display.restoreNow()
      },
      power: {
        list: () => listPowerPlans(),
        setActive: async (guid) => {
          await helper.request({ type: 'power.setActive', guid })
        }
      },
      gamma: { active: () => gamma.getStatus().active, apply: (p) => controller.applyGamma(p) },
      bypass: {
        status: () => bypass.status,
        hasProfile: (id) => store.get().bypassProfiles.some((p) => p.id === id),
        start: (id) => bypass.start(id),
        stop: () => bypass.stop()
      },
      overlay: { visible: () => controller.isOverlayVisible(), set: (v) => controller.setOverlay(v) },
      mic: {
        settings: () => mic.store.get().settings,
        engineFound: () => mic.status().engine.path !== null,
        setPreset: (name) => mic.setPreset(name),
        restoreSettings: (saved) => mic.restoreSettings(saved)
      }
    }),
    recorder: journal,
    now: () => new Date(),
    newId: () => `sc-${Date.now().toString(36)}-${(sceneSeq++).toString(36)}`,
    safeMode,
    log: (line) => helperLog.info(line),
    runningGames: () => controller.runningGames().map((g) => ({ gameId: g.gameId, name: g.name })),
    gameName: (gameId) => store.get().games.find((g) => g.id === gameId)?.name ?? null,
    blockedFor: (gameId, features) => {
      const game = store.get().games.find((g) => g.id === gameId)
      if (!game) return []
      const wanted = new Set(features)
      return acgate.decide(game, features).decision.risky.filter((f) => wanted.has(f))
    }
  })
  // scenes: end
  // doctor: begin
  // Read-only checks, backup/restore of the app's own data files and a masked diagnostics report.
  // GCC_DOCTOR_DIR (safe mode only) replaces the file dialogs: reports and backups are written to / read from that folder.
  const doctorDir = safeMode ? (process.env['GCC_DOCTOR_DIR'] ?? null) : null
  const saveDialog = async (o: { title: string; defaultName: string; filterName: string; extensions: string[] }): Promise<string | null> => {
    if (safeMode) {
      if (!doctorDir) throw new Error(t('main.safe.fileDialogs'))
      return path.join(doctorDir, o.defaultName)
    }
    const options = { title: o.title, defaultPath: o.defaultName, filters: [{ name: o.filterName, extensions: o.extensions }] }
    const r = mainWindow && !mainWindow.isDestroyed() ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
    return r.canceled || !r.filePath ? null : r.filePath
  }
  const openDialog = async (o: { title: string; filterName: string; extensions: string[] }): Promise<string | null> => {
    if (safeMode) {
      if (!doctorDir) throw new Error(t('main.safe.fileDialogs'))
      return path.join(doctorDir, 'restore.gcc-backup.json')
    }
    const options = { title: o.title, properties: ['openFile' as const], filters: [{ name: o.filterName, extensions: o.extensions }] }
    const r = mainWindow && !mainWindow.isDestroyed() ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
  }
  const doctor = new DoctorService({
    safeMode,
    dataDir,
    appVersion: app.getVersion(),
    now: () => new Date(),
    readers: {
      status: () => {
        const s = controller.getStatus()
        return { helper: s.helper, hotkeys: s.hotkeys }
      },
      // Windows' own list of audio endpoints; read only.
      cableDevices: audioEndpointNames,
      micEngine: async () => {
        const e = mic.status().engine
        return { path: e.path, source: e.source, tried: e.tried.map((t) => t.path), sha256: e.path ? await hashFileSha256(e.path) : null }
      },
      zapret: async () => {
        const o = await zapret.overview()
        const dir = o.bundle.settingsZapretDir
        const bin = winwsBinDir(dir)
        const imported = o.bundle.record !== null
        return {
          settingsDir: dir,
          pointsAtAppCopy: o.bundle.settingsPointsHere,
          imported,
          missingFiles: REQUIRED_BUNDLE_FILES.filter((f) => !fs.existsSync(path.join(bin, f))),
          verify: imported ? zapret.verify() : null,
          goodbyeDpiPids: o.goodbyeDpiPids
        }
      },
      legacy: () => zapret.legacyScan(),
      fpsDiag: () => {
        const state = controller.fpsDiagState()
        return overlayKeeper ? { ...state, overlayWindow: overlayKeeper.state() } : state
      },
      fpsTest: () => controller.testFpsCapture(),
      fpsCapture: async () => {
        const sourceFile = path.join(app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources'), 'presentmon', PRESENTMON_SHIPPED_NAME)
        if (!fs.existsSync(sourceFile)) return { sourceFile, exists: false, sha256: null, signatureProblem: null }
        const sha256 = await hashFileSha256(sourceFile)
        let signatureProblem: string | null = null
        let signatureNoteText: string | null = null
        try {
          // The hash was read above; a signature tool that cannot run is a note, a bad signature is a problem.
          signatureNoteText = await signatureNote(() => readAuthenticodeSignature(sourceFile))
        } catch (err) {
          signatureProblem = (err as Error).message
        }
        return { sourceFile, exists: true, sha256, signatureProblem, signatureNote: signatureNoteText }
      },
      powerPlan: async () => {
        const { stdout } = await runFile('powercfg.exe', ['/getactivescheme'])
        const plan = parseActiveScheme(stdout)
        if (!plan) throw new Error(t('main.err.powercfgUnreadable'))
        return plan
      },
      gameMode: async () => {
        try {
          const { stdout } = await runFile('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\GameBar', '/v', 'AutoGameModeEnabled'])
          return parseGameMode(stdout)
        } catch (err) {
          // reg.exe exits 1 when the value is not set; Windows then uses its default.
          if (err instanceof ExecError && err.exitCode === 1) return null
          throw err
        }
      },
      // extras: begin (read-only game-readiness rows)
      gameReady: () =>
        readGameReadyFacts(() => {
          const real = createRealDisplayBackend()
          return { current: real.current(), supportedHz: real.supportedHz() }
        }),
      gameExes: () => store.get().games.map((g) => g.exe),
      // extras: end
      // acgate: begin (read-only risky-driver scan and the per-game anti-cheat summary)
      acDrivers: () => acgate.scan(),
      acGames: () =>
        store.get().games.map((g) => gameGateRow(g.name, acgate.profileForGame(g), g, controller.configuredFeatures(g), mainT)),
      // acgate: end
      blackbox: () => blackbox.facts(), // blackbox
      freeSpace: () => {
        const drive = process.env['SystemDrive']
        if (!drive) throw new Error(t('main.err.noSystemDrive'))
        const s = fs.statfsSync(`${drive}\\`)
        return Promise.resolve({ drive, freeBytes: Number(s.bavail) * Number(s.bsize), totalBytes: Number(s.blocks) * Number(s.bsize) })
      }
    },
    env: { appName: APP_NAME, electron: process.versions.electron, node: process.versions.node, os: `${os.type()} ${os.release()}`, arch: process.arch },
    identity: { userName: os.userInfo().username, homeDir: os.homedir(), computerName: os.hostname() },
    logFiles: [helperLog.file, `${helperLog.file}.1`],
    restoreLines: () => restoreService.reportLines(), // restore
    // blackbox: begin (state and the latest kinds/times; never the event payloads)
    blackboxLines: () => blackBoxDiagnosticsLines(blackbox.facts(), queryEvents(blackbox.dir, { limit: 20, newestFirst: true }).events),
    // blackbox: end
    pickSavePath: saveDialog,
    pickOpenPath: openDialog,
    restart: () => {
      app.relaunch()
      app.quit()
    },
    log: (line) => helperLog.info(line)
  })
  // doctor: end

  // health: begin (hardware health watchdog: read-only, at most once a day, own file health.json)
  const healthFixture = safeMode ? (process.env['GCC_HEALTH_FIXTURE'] ?? null) : null
  const health = new HealthService({
    dataDir,
    now: () => new Date(),
    readers: healthFixture ? fixtureReaders(healthFixture) : realReaders(),
    gameFolders: () => library.allGameFolders(),
    systemDrive: process.env['SystemDrive'] ?? null,
    sink: blackbox,
    log: (line) => helperLog.info(line)
  })
  // A little after start, so the start is not slowed; only when the last read is a day old.
  if (!process.env['GCC_HEALTH_NO_AUTO']) setTimeout(() => void health.autoIfDue(), 45_000).unref()
  // health: end

  // setup: begin (Boost page setup checks: read-only, also in safe mode; the fix buttons only open a Settings page through library:openSettingsPage)
  const setupChecks = new SetupChecksService({
    readers: realSetupReaders(() =>
      Promise.all(store.get().games.map(async (g) => ({ id: g.id, name: g.name, folders: g.presetId ? await library.installDirsFor(g.presetId) : [] })))
    ),
    now: () => new Date(),
    log: (line) => helperLog.info(line)
  })
  // setup: end

  // runcard: begin (Run Card: own file runcards.json; a card leaves this PC only as a file or text the person copies)
  let runcardSeq = 0
  const runcardRedactor = createRedactor({ userName: os.userInfo().username, homeDir: os.homedir(), computerName: os.hostname() })
  const runcards = new RunCardService({
    filePath: path.join(dataDir, RUNCARDS_FILE),
    appVersion: app.getVersion(),
    now: () => new Date(),
    newId: () => `rc-${Date.now().toString(36)}-${(runcardSeq++).toString(36)}`,
    sessions: () => sessionsService.snapshot().sessions,
    gameLabel: (gameId) => {
      const presetId = store.get().games.find((g) => g.id === gameId)?.presetId
      return presetId ? (library.snapshot().presets.find((p) => p.id === presetId)?.name ?? null) : null
    },
    boostFor: (gameId) => {
      if (!store.get().games.some((g) => g.id === gameId)) return { preset: null, tweaks: [] }
      const cfg = advanced.config(gameId)
      const matched = matchingPreset(cfg.tweaks)
      return {
        preset: matched ? (PRESETS.find((p) => p.id === matched)?.title ?? null) : null,
        tweaks: cfg.tweaks.map((id) => TWEAKS.find((t) => t.id === id)?.title ?? id)
      }
    },
    hardware: async () => {
      const problems: string[] = []
      const cpus = os.cpus()
      let gpu: string | null = null
      try {
        // Read-only. The display reader is not needed here, so it is stubbed (the facts record that it was not read).
        const facts = await readGameReadyFacts(() => {
          throw new Error('display not needed for a Run Card')
        })
        const names = [...new Set(facts.gpus.map((g) => g.name).filter((n) => n !== '' && !/basic render|remote display|virtual/i.test(n)))]
        gpu = names.length > 0 ? names.join(' + ').slice(0, 120) : null
        if (gpu === null) problems.push(t('main.err.gpuUnknown'))
      } catch (err) {
        problems.push(t('main.err.gpuUnreadable', { error: (err as Error).message }))
      }
      return {
        hardware: {
          gpu,
          cpu: cpus[0]?.model.replace(/\s+/g, ' ').trim() || null,
          ramGb: Math.max(1, Math.round(os.totalmem() / 1024 ** 3)),
          osBuild: `Windows ${os.release()}`
        },
        problems
      }
    },
    redact: runcardRedactor,
    chooseSavePath: async (defaultName) => {
      // Safe mode shows no dialog; a probe names the file with GCC_RUNCARD_SAVE_FILE.
      if (safeMode) {
        const forced = process.env['GCC_RUNCARD_SAVE_FILE']
        if (forced) return forced
        throw new Error(t('main.safe.fileDialogs'))
      }
      const options = { title: t('main.pick.saveRunCard'), defaultPath: defaultName, filters: [{ name: t('main.pick.runCard'), extensions: ['json'] }] }
      const r = mainWindow && !mainWindow.isDestroyed() ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
      return r.canceled || !r.filePath ? null : r.filePath
    },
    chooseOpenPath: async () => {
      if (safeMode) {
        const forced = process.env['GCC_RUNCARD_OPEN_FILE']
        if (forced) return forced
        throw new Error(t('main.safe.fileDialogs'))
      }
      const options = { title: t('main.pick.openRunCard'), properties: ['openFile' as const], filters: [{ name: t('main.pick.runCard'), extensions: ['json'] }] }
      const r = mainWindow && !mainWindow.isDestroyed() ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
      return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
    },
    copyText: (text) => {
      // Safe mode only: a probe names a file to receive the text, so the person's real clipboard is not touched.
      const sink = safeMode ? process.env['GCC_RUNCARD_CLIPBOARD_FILE'] : undefined
      if (sink) fs.writeFileSync(sink, text, 'utf8')
      else clipboard.writeText(text)
    }
  })
  // runcard: end

  // coach: begin (local AI coach: its own file coach.json holds only the chosen model's name; talks only to Ollama on this PC)
  // GCC_COACH_OLLAMA_URL is read in safe mode only (probes); the service refuses anything but a loopback address.
  const coach = new CoachService({
    filePath: path.join(dataDir, COACH_FILE),
    ollamaUrl: safeMode ? process.env['GCC_COACH_OLLAMA_URL'] : undefined,
    redact: createRedactor({ userName: os.userInfo().username, homeDir: os.homedir(), computerName: os.hostname() })
  })
  // coach: end
  // storagechat: begin (storage chat: reads the Space viewer's scan and the cleaner's last scan; own file storage-history.json holds only compact totals)
  // In a safe-mode fixture run the folders it looks for are the fixture's, like the cleaner's; GCC_STORAGE_GAMES names extra game folders (probes only).
  const storageFx = safeMode ? (process.env['GCC_TOOLS_FIXTURE'] ?? null) : null
  const storageEnv = storageFx
    ? {
        userProfile: path.join(storageFx, 'User'),
        systemRoot: path.join(storageFx, 'Windows'),
        programFiles: path.join(storageFx, 'Program Files'),
        programFilesX86: path.join(storageFx, 'Program Files (x86)'),
        programData: path.join(storageFx, 'ProgramData'),
        localAppData: path.join(storageFx, 'Local'),
        appData: path.join(storageFx, 'Roaming')
      }
    : {
        userProfile: os.homedir(),
        systemRoot: process.env['SystemRoot'] ?? null,
        programFiles: process.env['ProgramFiles'] ?? null,
        programFilesX86: process.env['ProgramFiles(x86)'] ?? null,
        programData: process.env['ProgramData'] ?? null,
        localAppData: process.env['LOCALAPPDATA'] ?? null,
        appData: process.env['APPDATA'] ?? null
      }
  const storageChat = new StorageChatService({
    historyPath: path.join(dataDir, STORAGE_HISTORY_FILE),
    tree: () => tools.currentSpaceTree(),
    env: storageEnv,
    drives: () => tools.spaceDrives(),
    gameFolders: async () => {
      const extra = safeMode ? (process.env['GCC_STORAGE_GAMES'] ?? '').split(';').filter((x) => x !== '') : []
      return [...(await library.allGameFolders()), ...extra]
    },
    cleaner: () => tools.lastCleanScanResult(),
    coach,
    redact: createRedactor({ userName: os.userInfo().username, homeDir: os.homedir(), computerName: os.hostname() }),
    log: (line) => helperLog.info(line)
  })
  tools.onSpaceScanned = (tree) => {
    void storageChat.onScanned(tree)
  }
  // storagechat: end
  // saferun: begin (Safe Run: a file is tried inside Windows Sandbox; own file saferun.json; results under <data dir>\saferun\<id>)
  let saferunSeq = 0
  const saferunRedactor = createRedactor({ userName: os.userInfo().username, homeDir: os.homedir(), computerName: os.hostname() })
  const saferunFeature = realFeatureReader()
  const saferunFakeDir = safeMode ? process.env['GCC_SAFERUN_FAKE'] : undefined
  const saferunFeatureEnv = safeMode ? process.env['GCC_SAFERUN_FEATURE'] : undefined
  let saferunExe: string | null = null
  const saferun = new SafeRunService({
    rootDir: path.join(dataDir, SAFERUN_DIR),
    filePath: path.join(dataDir, SAFERUN_FILE),
    safeMode,
    now: () => new Date(),
    newId: () => `sr-${Date.now().toString(36)}-${(saferunSeq++).toString(36)}`,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    bootGraceSec: safeMode && process.env['GCC_SAFERUN_GRACE_SEC'] ? Number(process.env['GCC_SAFERUN_GRACE_SEC']) : undefined,
    detect: async () => {
      const real = await saferunFeature()
      saferunExe = real.exePath
      // Safe mode may pretend the feature is on (with a stand-in launcher) or off, so the page can be shown both ways.
      if (saferunFeatureEnv === 'ready' && saferunFakeDir) return { ...real, state: 'ready' as const, message: t('main.safe.sandboxStandIn'), steps: [] }
      if (saferunFeatureEnv === 'not-enabled') return { ...real, state: 'not-enabled' as const, exePath: null }
      return real
    },
    choosePath: async () => {
      if (safeMode) {
        const forced = process.env['GCC_SAFERUN_FILE']
        if (forced) return forced
        throw new Error(t('main.safe.fileDialogs'))
      }
      const options = { title: t('main.pick.saferunFile'), properties: ['openFile' as const], filters: [{ name: t('main.pick.programsAndScripts'), extensions: ['exe', 'msi', 'bat', 'cmd', 'ps1', 'vbs', 'js', 'jar', 'scr'] }] }
      const r = mainWindow && !mainWindow.isDestroyed() ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
      return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
    },
    hashFile: (file) => hashFileSha256(file),
    readSignature: (file) => readAuthenticodeSignature(file),
    launch: (wsbPath) => {
      if (saferunFakeDir) {
        const mode = (process.env['GCC_SAFERUN_FAKE_MODE'] ?? 'normal') as FakeMode
        return fakeLauncher(saferunFakeDir, mode)(wsbPath)
      }
      if (safeMode) throw new Error(t('main.safe.sandbox'))
      return realLauncher(() => saferunExe)(wsbPath)
    },
    redact: saferunRedactor,
    chooseSavePath: async (defaultName) => {
      if (safeMode) {
        const forced = process.env['GCC_SAFERUN_SAVE_FILE']
        if (forced) return forced
        throw new Error(t('main.safe.fileDialogs'))
      }
      const options = { title: t('main.pick.saveSaferun'), defaultPath: defaultName, filters: [{ name: t('main.pick.text'), extensions: ['txt'] }] }
      const r = mainWindow && !mainWindow.isDestroyed() ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
      return r.canceled || !r.filePath ? null : r.filePath
    }
  })
  // saferun: end

  // netq: begin (service)
  // Nothing here measures until the Network page asks or "monitor while a game runs" is on and a game runs.
  const netqFixture = loadNetqFixture(process.env, safeMode)
  const netq = new NetqService({
    dataDir,
    scheduler: realScheduler,
    probe: (t) => probeTarget(t),
    games: () => store.get().games.map((g) => ({ id: g.id, name: g.name })),
    runningGames: () => controller.runningGames().map((g) => ({ gameId: g.gameId, name: g.name })),
    readAdapters: () => readDns(),
    bench: realBenchDeps(),
    systemDnsServers: () => netqFixture?.systemDns ?? dns.getServers(),
    readGateway: async () => (netqFixture && netqFixture.gateway !== undefined ? netqFixture.gateway : readDefaultGateway()),
    icmp: (host) => icmpProbe(host),
    tcp: (host, port) => tcpProbe(host, port),
    https: () => httpsHead(netqFixture?.httpsUrl ?? DOCTOR_HTTPS_URL),
    presetServers: netqFixture?.presetServers ?? {
      cloudflare: DNS_PRESETS.cloudflare.servers,
      google: DNS_PRESETS.google.servers,
      quad9: DNS_PRESETS.quad9.servers
    },
    ispServers: netqFixture?.ispServers,
    internetHost: netqFixture?.internet,
    dnsNames: netqFixture?.dnsNames,
    send: (snapshot) => send(mainWindow, 'netq:snapshot', snapshot),
    reportError: (message) => controller.reportError(message),
    onDoctor: (r) => blackbox.emit(doctorVerdictEvent(r)), // blackbox
    onBench: (r) => blackbox.emit(benchVerdictEvent(r)) // blackbox
  })
  // "Monitor while a game runs" follows the process watcher, which has no hook for this.
  setInterval(() => netq.syncGate(), 2000).unref()
  app.once('will-quit', () => netq.monitor.dispose())
  // netq: end (service)
  // isp: begin (evidence log, route doctor and the report; it listens to the monitor above, no second ping loop)
  const isp = new IspService({
    dataDir,
    targets: () => netq.monitor.data(),
    runChecks: () => netq.runDoctor(),
    runRoute: netqFixture?.route ? fixtureRouteRunner(netqFixture.route) : realRouteRunner,
    pickSavePath: saveDialog,
    identity: { userName: os.userInfo().username, homeDir: os.homedir(), computerName: os.hostname() },
    gameNames: () => store.get().games.map((g) => g.name),
    appName: APP_NAME,
    appVersion: app.getVersion(),
    reportError: (message) => controller.reportError(message),
    log: (line) => helperLog.info(line)
  })
  netq.monitor.on('update', () => isp.observe())
  // isp: end (evidence log)
  // wifi: begin (Wi-Fi shield; read-only, driven by the same monitor loop, no second poller)
  const wifiReaders = netqFixture?.wifi
    ? fixtureWifiReaders(netqFixture.wifi)
    : { readInterfaces: readWlanInterfaces, readNetworks: readWlanNetworks, readPowerSaving: readWlanPowerSaving }
  const wifiShield = new WifiShield({
    ...wifiReaders,
    targets: () => netq.monitor.data(),
    measuring: () => netq.monitor.isRunning(),
    reportError: (message) => controller.reportError(message)
  })
  netq.monitor.on('update', () => wifiShield.observe())
  // wifi: end
  // forecast: begin (pre-game forecast: composes results the app already keeps; read only, cached for a minute)
  interface ForecastFixture {
    runningPrograms?: string[] | null
    memory?: { freeBytes: number; totalBytes: number } | null
    currentDriver?: string | null
    currentOsBuild?: string | null
  }
  const forecastFixture: ForecastFixture | null =
    safeMode && process.env['GCC_FORECAST_FIXTURE'] ? (JSON.parse(fs.readFileSync(process.env['GCC_FORECAST_FIXTURE'], 'utf8')) as ForecastFixture) : null
  const driveOf = (dir: string): string | null => {
    const m = /^([A-Za-z]):[\\/]/.exec(dir.trim())
    return m && m[1] ? m[1].toUpperCase() : null
  }
  const forecastService = new ForecastService({
    now: () => new Date(),
    game: (gameId) => store.get().games.find((g) => g.id === gameId),
    stored: (gameId) => {
      const game = store.get().games.find((g) => g.id === gameId)
      if (!game) throw new Error(t('main.err.gameGone'))
      const dirs = game.presetId ? library.knownInstallDirsFor(game.presetId) : []
      const drives = [...new Set(dirs.map(driveOf).filter((d): d is string => d !== null))]
      const blackBoxOn = blackbox.snapshot().settings.enabled
      const events = blackBoxOn ? queryEvents(blackbox.dir, { kinds: ['system.update'], limit: 200 }).events : []
      const sessions = sessionsService.snapshot().sessions
      let regression: ReturnType<typeof buildRegression> | null = null
      try {
        regression = buildRegression({ sessions: () => sessions, blackBoxEvents: () => events, journal: () => journal.entries(), autotune: () => tune.file() }, gameId)
      } catch (err) {
        helperLog.info(`forecast: the "What changed?" analysis failed: ${(err as Error).message}`)
      }
      return {
        sessions,
        currentDriver: forecastFixture ? (forecastFixture.currentDriver ?? null) : knownGpuDriver,
        currentOsBuild: forecastFixture ? (forecastFixture.currentOsBuild ?? null) : os.release(),
        health: health.latest(),
        gameDrive: drives.length === 1 ? (drives[0] as string) : null,
        gameDrives: [...new Set(library.knownGameFolders().map(driveOf).filter((d): d is string => d !== null))],
        journal: journal.entries(),
        gameRunning: controller.runningGames().some((g) => g.gameId === gameId),
        regression,
        changes: regression ? blackBoxFacts(events).filter((f) => f.kind === 'driver' || f.kind === 'windows') : [],
        wifi: wifiShield.snapshot(),
        anticheat: { row: gameGateRow(game.name, acgate.profileForGame(game), game, controller.configuredFeatures(game), mainT) }
      }
    },
    live: async () => {
      if (forecastFixture) return { runningPrograms: forecastFixture.runningPrograms ?? null, memory: forecastFixture.memory ?? null }
      // Safe mode never reads this PC's processes.
      let runningPrograms: string[] | null = null
      if (!safeMode) {
        try {
          runningPrograms = (await listProcesses()).map((p) => p.name)
        } catch (err) {
          helperLog.info(`forecast: the process list could not be read: ${(err as Error).message}`)
        }
      }
      return { runningPrograms, memory: { freeBytes: os.freemem(), totalBytes: os.totalmem() } }
    },
    scan: async () => (await acgate.scan()).rows,
    log: (line) => helperLog.info(line)
  })
  // forecast: end
  // sessions: begin
  // Quick actions: the strip's buttons and the hotkeys call what the app already had.
  const quickService = new QuickService({
    filePath: path.join(dataDir, QUICK_FILE),
    hotkeysOff: safeMode ? t('main.safe.hotkeys') : null,
    registrar: {
      register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
      unregister: (accelerator) => globalShortcut.unregister(accelerator)
    },
    data: () => store.get(),
    status: () => controller.getStatus(),
    sounds: () => {
      const snap = soundsRuntime.service.snapshot()
      return { stopAllHotkey: snap.file.settings.stopAllHotkey, stopAllProblem: snap.hotkeyProblems['stop-all'] ?? null, playing: snap.playing.length }
    },
    soundHotkeys: () => {
      const file = soundsRuntime.service.snapshot().file
      return [...collectBindings(file).map((b) => ({ name: ownerLabel(file, b.owner, t), accelerator: b.accelerator })), ...(voice?.ownHotkeysNamed() ?? [])] // voice
    },
    mic: () => {
      const st = mic.status()
      return { phase: st.phase, running: st.running, engineFound: st.engine.path !== null, blocked: (st.conflict?.processes.length ?? 0) > 0 && !st.safeMode }
    },
    startBypass: (id) => bypass.start(id),
    stopBypass: () => bypass.stop(),
    restoreBoost: async () => (await controller.restoreBoostNow()).errors,
    toggleGamma: () => controller.toggleGamma(),
    toggleCrosshair: () => crosshairService.toggle(),
    toggleOverlay: () => controller.toggleOverlay(),
    stopSounds: () => soundsRuntime.service.stop(null),
    startMic: () => mic.start(),
    stopMic: () => mic.stop(),
    reportError: (message) => controller.reportError(message),
    changed: (state) => {
      send(mainWindow, 'quick:state', state)
      if (tray) updateTray(tray, controller.getStatus(), store.get(), trayActions, mic.trayItems())
    }
  })
  quick = quickService
  // voice: begin (opt-in voice commands; a closed grammar, the Windows recogniser, every action through an existing path)
  const voiceFake = safeMode && process.env['GCC_VOICE_FAKE'] === '1' ? new FakeRecogniser() : null
  const voiceService = new VoiceService({
    filePath: path.join(dataDir, VOICE_FILE),
    safeMode,
    hotkeysOff: safeMode ? t('main.safe.hotkeys') : null,
    recogniser: voiceFake ?? new WindowsRecogniser(),
    simulated: voiceFake !== null,
    simulate: voiceFake ? (text, confidence) => voiceFake.say(text, confidence) : undefined,
    registrar: {
      register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
      unregister: (accelerator) => globalShortcut.unregister(accelerator)
    },
    sounds: () => soundsRuntime.service.snapshot().file.sounds.map((s) => ({ id: s.id, name: s.name })),
    others: () => [
      ...otherHotkeys(store.get(), collectBindings(soundsRuntime.service.snapshot().file).map((b) => ({ name: ownerLabel(soundsRuntime.service.snapshot().file, b.owner, t), accelerator: b.accelerator })), tMain),
      ...quickService.ownHotkeysNamed()
    ],
    execute: async (action) => {
      switch (action.kind) {
        case 'mic-off':
          if (!mic.status().running) return t('main.voice.micAlreadyStopped')
          await quickService.run('mic') // the same validated path as the Dashboard button
          return t('main.voice.micStopped')
        case 'mic-on':
          if (mic.status().running) return t('main.voice.micAlreadyRunning')
          await quickService.run('mic')
          return t('main.voice.micStarting')
        case 'sound-play': {
          const r = await soundsRuntime.service.play(action.soundId)
          return r.warnings.length > 0 ? t('main.voice.playingWarnings', { warnings: r.warnings.join('; ') }) : t('main.voice.playing')
        }
        case 'sound-stop':
          await quickService.run('sounds-stop')
          return t('main.voice.soundsStopped')
        case 'boost-on': {
          // The boost itself runs the anti-cheat gate and writes the change journal, exactly like the Boost page.
          const games = controller.runningGames().filter((g) => g.weak !== true)
          if (games.length === 0) throw new Error(t('main.voice.noGame'))
          if (games.length > 1) throw new Error(t('main.voice.severalGames'))
          const game = games[0]
          if (!game) throw new Error(t('main.voice.noGame'))
          await controller.applyBoost(game.gameId)
          return t('main.voice.boostApplied', { game: game.name })
        }
        case 'boost-off': {
          const r = await controller.restoreBoostNow()
          if (r.errors.length > 0) throw new Error(t('main.voice.restoreProblems', { errors: r.errors.join('; ') }))
          return r.notes.length > 0 ? r.notes.join(' ') : t('main.voice.boostRestored')
        }
        case 'ping': {
          const targets = netq.monitor.data().filter((t) => t.stats.last !== null)
          const p = targets.find((x) => x.source === 'game') ?? targets[0]
          if (!p || p.stats.last === null) throw new Error(t('main.voice.noPing'))
          const ms = fmt().number(Math.round(p.stats.last))
          const loss = fmt().percent(p.stats.lossPercent)
          return p.stats.avg === null
            ? t('main.voice.ping', { target: p.label, ms, loss })
            : t('main.voice.pingAvg', { target: p.label, ms, avg: fmt().number(Math.round(p.stats.avg)), loss })
        }
      }
    },
    changed: (state) => send(mainWindow, 'voice:state', state)
  })
  voice = voiceService
  voiceService.start().catch((err: unknown) => controller.reportError(t('main.err.voice', { error: (err as Error).message })))
  app.once('will-quit', () => voiceService.shutdown())
  // voice: end
  // nlcontrol: begin (plain sentences -> a plan to confirm; every step is an action the app already has)
  const nlFake = safeMode && process.env['GCC_NLCONTROL_FAKE'] === '1'
  const nlGate = (gameId: string, features: readonly GateFeature[]): { decision: GateDecision; name: string | null } => {
    const game = store.get().games.find((g) => g.id === gameId)
    if (!game) return { decision: { active: false, mode: 'off', risky: [], skip: [], unknown: [] }, name: null }
    const r = acgate.decide(game, features)
    return { decision: r.decision, name: r.profile.name }
  }
  const nlRedact = createRedactor({ userName: os.userInfo().username, homeDir: os.homedir(), computerName: os.hostname() })
  const nlFakePc = nlFake ? createFakePc({ journal, games: () => store.get().games.map((g) => ({ id: g.id, name: g.name, exe: g.exe })), gate: nlGate }) : null
  const nlActions = nlFakePc
    ? nlFakePc.actions
    : createRealActions({
        games: () => store.get().games,
        status: () => controller.getStatus(),
        quickViews: () => buildQuickActions({ status: controller.getStatus(), data: store.get(), state: quickService.state() }, tMain),
        quickRun: (id) => quickService.run(id),
        gate: nlGate,
        applyGamma: (preset) => controller.applyGamma(preset),
        previewBoost: (id) => controller.previewBoost(id),
        isEmptyBoostPlan,
        applyBoost: (id) => controller.applyBoost(id),
        restoreBoost: () => controller.restoreBoostNow(),
        applyAdvanced: (id) => advanced.apply(id),
        restoreAdvanced: () => advanced.restoreNow(),
        displayState: () => display.state(),
        setGameHz: (id, hz) => display.setGameHz(id, hz),
        startupList: () => startup.list(),
        setStartup: (id, on) => startup.setEnabled(id, on),
        runDoctor: () => doctor.run()
      })
  const nlControl = new NlControlService({
    filePath: path.join(dataDir, NL_FILE),
    actions: nlActions,
    journalIds: () => journal.entries().map((e) => e.id),
    undoable: (ids) => ids.filter((id) => {
      const e = journal.find(id)
      return e !== undefined && isUndoable(e)
    }),
    undoEntries: (ids) => restoreService.undoMany(ids),
    assist: nlFake ? null : createOllamaAssist(),
    mask: nlRedact,
    now: () => new Date(),
    newId: () => `nl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  })
  // nlcontrol: end
  // guide: begin (what the getting-started help remembers)
  const guideService = new GuideService({ filePath: path.join(dataDir, GUIDE_FILE), safeMode, forceTour: process.env['GCC_SHOW_TOUR'] === '1' })
  // guide: end
  app.once('will-quit', () => quickService.shutdown())
  // The history's heartbeat: what a crash can cost is at most this much of the last session.
  setInterval(() => {
    try {
      sessionsService.tick()
    } catch (err) {
      controller.reportError(t('main.err.sessionHistory', { error: (err as Error).message }))
    }
  }, HEARTBEAT_MS).unref()
  // sessions: end

  // lag: begin (the lag detective: reads existing counters once a second while a game runs; its incidents go into the session record)
  {
    const lagFixture = safeMode && process.env['GCC_LAG_FIXTURE'] === '1'
    let lagIncidentSeq = 0
    const lagMeter = new OverheadMeter()
    const selfName = path.basename(process.execPath, '.exe').toLowerCase()
    const lagInputs: LagInputs = lagFixture
      ? new FixtureLagInputs()
      : new RealLagInputs({
          source: new LagCounterSource({
            localPath: localCounterPath,
            now: () => Date.now(),
            cores: Math.max(1, os.cpus().length),
            // The game itself and this app are never blamed; neither are the readers.
            exclude: () => {
              const games = new Set(controller.runningGames().map((g) => g.exe.toLowerCase().replace(/.exe$/, '')))
              for (const child of controller.gameChildNames()) games.add(child) // the program a launcher entry started is the game too
              return (name) => games.has(name) || name === selfName || name === 'typeperf' || name.startsWith('presentmon')
            },
            onProblem: (message) => controller.reportError(message),
            onCost: (ms) => lagMeter.add(ms)
          }),
          fps: () => controller.currentFps().fps.value,
          frames: (exe) => frames.lagTake(exe),
          ping: () => ping.data()[0]?.stats.last ?? null,
          pingSubscribe: () => ping.subscribe(),
          pingUnsubscribe: () => ping.unsubscribe(),
          gpuClockPct: () => flightGpuClockPct // flight
        })
    const recorder = new LagRecorder({
      now: () => Date.now(),
      perf: () => performance.now(),
      newId: () => `l-${Date.now().toString(36)}-${(lagIncidentSeq++).toString(36)}`,
      running: () => controller.runningGames().filter((g) => g.pids.length > 0).map((g) => ({ gameId: g.gameId, name: g.name, exe: g.exe })),
      settings: () => sessionsService.lagSettings(),
      inputs: lagInputs,
      meter: lagMeter,
      onLive: (live) => send(mainWindow, 'lag:live', live),
      report: (message) => controller.reportError(message)
    })
    lagRecorder = recorder
    setInterval(() => recorder.tick(), 1000).unref()
    // After the sessions were closed (shutdown runs before will-quit), so their incidents were taken first.
    app.once('will-quit', () => recorder.stop())
  }
  // lag: end

  // battery: begin (the headset's and the mouse's battery. Safe mode asks no device; GCC_BATTERY_FIXTURE=<json file>,
  // safe mode only, shows made-up devices for screenshots and probes.)
  const batteryFixture = safeMode ? (process.env['GCC_BATTERY_FIXTURE'] ?? null) : null
  const batteryBus = safeMode ? null : createWinHidBus()
  // The mouse is listened to all the time: a change it reports between two rounds starts a round at once.
  const batteryDrivers = createBatteryDrivers(() => battery?.poke())
  const batteryCtx = batteryBus ? { bus: batteryBus, now: () => Date.now(), sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) } : null
  let batteryTray = ''
  // The levels on the Windows taskbar, left of the clock's icons: a small click-through window of the app's own.
  // Not in safe mode, which shows nothing outside the app window.
  const batteryBar = safeMode
    ? null
    : new TaskbarBar({
        native: createTaskbarNative(),
        createWindow: (onReady) => {
          const win = createTaskbarBarWindow({ preload, loc })
          win.webContents.once('did-finish-load', () => {
            send(win, 'i18n:language', mainLanguage())
            onReady()
          })
          return {
            isDestroyed: () => win.isDestroyed(),
            isVisible: () => win.isVisible(),
            getBounds: () => win.getBounds(),
            setBounds: (b) => win.setBounds(b),
            showInactive: () => win.showInactive(),
            hide: () => win.hide(),
            handle: () => win.getNativeWindowHandle().readBigUInt64LE(0),
            send: (payload) => send(win, 'battery:taskbar', payload),
            destroy: () => win.destroy()
          }
        },
        toDip: (r) => screen.screenToDipRect(null, { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top }),
        scheduler: realScheduler,
        report: (message) => controller.reportError(message)
      })
  const batteryService = new BatteryService({
    filePath: path.join(dataDir, BATTERY_FILE),
    mode: batteryFixture ? 'fixture' : safeMode ? 'safe-mode' : 'live',
    read: batteryFixture
      ? fixtureBatteryReader(batteryFixture)
      : () => {
          if (!batteryCtx) throw new Error(t('main.safe.battery'))
          return readAllDevices(batteryCtx, batteryDrivers)
        },
    // A receiver or a charging cable that is plugged in or pulled out is noticed within two seconds.
    ...(batteryBus ? { presence: () => presenceMark(batteryBus, batteryDrivers) } : {}),
    now: () => Date.now(),
    emit: (snapshot) => {
      send(mainWindow, 'battery:snapshot', snapshot)
      batteryBar?.update(taskbarItems(snapshot.devices), snapshot.settings.enabled && snapshot.settings.taskbar)
      // The tray shows the levels: it is rebuilt when a line changed, not at every reading.
      const lines = trayLines(snapshot.devices, { t, fmt: fmt() }).join('\n')
      if (lines === batteryTray) return
      batteryTray = lines
      if (tray) updateTray(tray, controller.getStatus(), store.get(), trayActions, mic.trayItems())
    },
    notify: (title, body) => {
      recordNotice('info', title, body)
      if (safeMode) {
        // Safe mode shows nothing outside the app window.
        console.log(`[safe mode] notification: ${title} - ${body}`)
        return
      }
      const n = new Notification({ title, body, icon: iconPath })
      n.on('click', () => trayActions.openPage('battery'))
      n.show()
    },
    report: (message) => controller.reportError(message),
    ...(safeMode && process.env['GCC_BATTERY_POLL_MS'] ? { pollMs: Number(process.env['GCC_BATTERY_POLL_MS']) } : {})
  })
  battery = batteryService
  batteryService.start()
  app.once('will-quit', () => {
    batteryService.stop()
    batteryBar?.stop()
    for (const d of batteryDrivers) d.stop?.()
  })
  // battery: end

  const toolsHandlers = createToolsHandlers(tools) // tools: handlers (wrapped below to tell the notification centre)
  const handlers: IpcHandlers = {
    ...toolsHandlers, // tools: handlers
    // extras: begin
    ...createExtrasHandlers({ startup, display, notifications, gameIds: () => store.get().games.map((g) => g.id) }),
    'tools:cleanRun': async (...args) => {
      const r = await toolsHandlers['tools:cleanRun'](...args)
      recordNotice(
        'cleaner',
        r.cancelled ? t('main.clean.stopped') : t('main.clean.finished'),
        r.skippedCount > 0
          ? t('main.clean.bodySkipped', { files: fmt().number(r.removedCount), mb: fmt().number(Math.round(r.removedBytes / 1048576)), skipped: fmt().number(r.skippedCount) })
          : t('main.clean.body', { files: fmt().number(r.removedCount), mb: fmt().number(Math.round(r.removedBytes / 1048576)) })
      )
      return r
    },
    // extras: end
    ...createAcgateHandlers({ gate: acgate, skipSession: (gameId) => controller.skipRiskyThisSession(gameId) }), // acgate: handlers
    ...createConductorHandlers({ service: conductorService, sheet: (id) => controller.runSheet(id) }), // conductor: handlers
    ...createDoctorHandlers(doctor, health), // doctor: handlers
    ...createSetupHandlers(setupChecks), // setup: handlers
    ...createRestoreHandlers(restoreService, journal, doctor), // restore: handlers
    ...createNlHandlers(nlControl), // nlcontrol: handlers
    ...createBlackboxHandlers(blackbox), // blackbox: handlers
    ...createNetqHandlers(netq, wifiShield), // netq: handlers
    ...createSaferunHandlers(saferun), // saferun: handlers
    ...createIspHandlers(isp), // isp: handlers
    ...createBatteryHandlers(batteryService), // battery: handlers
    ...createDepsHandlers(depsService), // deps: handlers
    'i18n:get': () => mainLanguage(),
    'app:info': () => ({ appName: APP_NAME, version: app.getVersion(), safeMode, dataDir, isDev: !app.isPackaged }),
    'window:minimize': () => mainWindow?.minimize(),
    'window:toggleMaximize': () => {
      if (!mainWindow) return
      if (mainWindow.isMaximized()) mainWindow.unmaximize()
      else mainWindow.maximize()
    },
    'window:hide': () => mainWindow?.hide(),
    'data:get': () => store.get(),
    'status:get': () => controller.getStatus(),
    'settings:update': (patch) => {
      const before = store.get().settings
      const next = store.update((d) => applySettingsPatch(d, patch))
      const s = next.settings
      if (before.overlay.hotkey !== s.overlay.hotkey || before.gamma.hotkey !== s.gamma.hotkey || before.crosshair.hotkey !== s.crosshair.hotkey) applyHotkeys()
      if (overlayWindow && !overlayWindow.isDestroyed()) {
        const { x, y } = overlayBounds(s.overlay.position, overlayKeeper?.workArea() ?? undefined)
        overlayWindow.setPosition(x, y)
        overlayWindow.setOpacity(s.overlay.opacity)
      }
      if (before.theme !== s.theme) mainWindow?.setBackgroundColor(s.theme === 'dark' ? '#0a0c12' : '#eef1f7')
      const language = s.language ?? systemLanguage
      if (language !== mainLanguage()) {
        // Every window (main, overlay, taskbar bar, ...) switches at once; the tray is rebuilt in the new language.
        setMainLanguage(language)
        for (const win of BrowserWindow.getAllWindows()) send(win, 'i18n:language', language)
        if (tray) updateTray(tray, controller.getStatus(), next, trayActions, mic.trayItems())
      }
      return commit(next)
    },
    'games:save': (game) => commit(store.update((d) => upsertGame(d, game))),
    'games:delete': (id) => commit(store.update((d) => removeGame(d, id))),
    'bypass:saveProfile': (p) => {
      validateWinwsArgs(p.args, store.get().settings.zapretDir) // same allow-list the helper enforces
      return commit(store.update((d) => upsertBypassProfile(d, p)))
    },
    'bypass:deleteProfile': (id) => commit(store.update((d) => removeBypassProfile(d, id))),
    'bypass:addRobloxPreset': () => commit(store.update((d) => addRobloxPreset(d))),
    'bypass:readBat': (name) => parseBatPreset(fs.readFileSync(path.join(store.get().settings.zapretDir, name), 'utf8')),
    'bypass:start': (id) => bypass.start(id),
    'bypass:stop': () => bypass.stop(),
    'bypass:logs': () => bypass.logs(),
    'helper:install': async () => {
      if (safeMode) throw new Error(t('main.safe.helperSetup'))
      await installHelper(helperInstallContext())
      await helper.refresh()
    },
    'helper:uninstall': async () => {
      if (safeMode) throw new Error(t('main.safe.helperRemoval'))
      if (bypass.status.state === 'running') await bypass.stop()
      helper.disconnect()
      await uninstallHelper()
      await helper.refresh()
    },
    'helper:connect': async () => {
      // A real round trip, so "Test connection" proves the helper answers, not just that it connected.
      const client = await helper.ensure()
      await client.request({ type: 'hello' })
    },
    'edit:run': async (command) => {
      if (mainWindow && !mainWindow.isDestroyed()) await runEditCommand(mainWindow.webContents, command)
    },
    'helper:openLog': async () => {
      if (safeMode) throw new Error(t('main.safe.nothingOpened'))
      helperLog.ensureExists()
      const problem = await shell.openPath(helperLog.file) // only this one fixed path
      if (problem !== '') throw new Error(t('main.err.openFailed', { file: helperLog.file, problem }))
    },
    'processes:list': async () => groupByName((await listProcesses()).filter((p) => p.pid > 4 && p.pid !== process.pid)),
    'boost:preview': (id) => controller.previewBoost(id),
    'boost:apply': (id) => controller.applyBoost(id),
    'boost:restore': () => controller.restoreBoostNow(),
    'boost:dismiss': () => controller.dismissBoostPrompt(),
    'network:subscribe': (on) => {
      if (on && !networkSubscribed) ping.subscribe()
      if (!on && networkSubscribed) ping.unsubscribe()
      networkSubscribed = on
      return ping.data()
    },
    'network:dns': () => readDns(),
    'network:setDns': (idx, preset) => controller.setDns(idx, preset),
    'network:restoreDns': () => controller.restoreDns(),
    'power:plans': () => listPowerPlans(),
    'gamma:apply': (preset) => controller.applyGamma(preset),
    'gamma:saveCustom': (custom) => {
      const next = store.update((d) => applySettingsPatch(d, { gamma: { ...d.settings.gamma, custom } }))
      if (gamma.getStatus().active === 'custom') controller.applyGamma('custom')
      return commit(next)
    },
    'overlay:toggle': () => controller.toggleOverlay(),
    'crosshair:toggle': () => crosshairService.toggle(),
    'crosshair:show': (id) => crosshairService.showPreset(id, 'manual'),
    'crosshair:preview': (spec) => crosshairService.preview(spec),
    'crosshair:hide': () => crosshairService.hide(),
    'crosshair:save': (c) => commit(store.update((d) => upsertCrosshair(d, c))),
    'crosshair:delete': (id) => commit(store.update((d) => removeCrosshair(d, id))),
    'crosshair:displays': () => displayProvider.list(),
    'crosshair:encode': (spec) => encodeShareCode(spec),
    'crosshair:decode': (text) => parseCrosshairText(text, t),
    'crosshair:copy': (text) => clipboard.writeText(text),
    'crosshair:exportFile': async (name, spec) => {
      if (safeMode) throw new Error(t('main.safe.fileDialogs'))
      const options = {
        title: t('main.pick.saveCrosshair'),
        defaultPath: `${name.replace(/[\\/:*?"<>|]+/g, '-')}.gcc-crosshair.json`,
        filters: [{ name: t('main.pick.crosshairFile'), extensions: ['json'] }]
      }
      const r = mainWindow && !mainWindow.isDestroyed() ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
      if (r.canceled || !r.filePath) return null
      fs.writeFileSync(r.filePath, crosshairToFileText(name, spec), 'utf8')
      return r.filePath
    },
    'crosshair:importFile': async () => {
      if (safeMode) throw new Error(t('main.safe.fileDialogs'))
      const options = { title: t('main.pick.openCrosshair'), properties: ['openFile' as const], filters: [{ name: t('main.pick.crosshairFile'), extensions: ['json'] }] }
      const r = mainWindow && !mainWindow.isDestroyed() ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
      const file = r.filePaths[0]
      if (r.canceled || !file) return null
      if (fs.statSync(file).size > 20000) throw new Error(t('main.err.crosshairTooBig'))
      const parsed = parseCrosshairFileText(fs.readFileSync(file, 'utf8'), t)
      return { name: parsed.name, spec: parsed.spec }
    },
    'library:get': () => library.snapshot(),
    'library:detect': () => library.detect(),
    'library:candidates': (presetId) => library.candidates(presetId),
    'library:unmatchedCandidates': (appId) => library.unmatchedCandidates(appId),
    'library:createBasicProfile': async (appId, exe, name) => commit(await library.createBasicProfile(appId, exe, name)),
    'library:confirmExe': async (presetId, exe) => commit(await library.confirmExe(presetId, exe)),
    'library:clearExe': (presetId) => commit(library.clearExe(presetId)),
    'library:createProfile': async (sel) => commit(await library.createProfile(sel)),
    'library:addPingTargets': (presetId, hosts) => {
      const r = library.addPingTargets(presetId, hosts)
      commit(r.data)
      return r
    },
    'library:openSettingsPage': async (uri) => {
      if (safeMode) throw new Error(t('main.safe.nothingOpened'))
      library.assertSettingsUri(uri)
      await shell.openExternal(uri)
    },
    // mic: begin
    'mic:subscribe': (on) => mic.subscribe(on),
    'mic:start': () => mic.start(),
    'mic:stop': () => mic.stop(),
    'mic:preset': (name) => mic.setPreset(name),
    'mic:set': (patch) => mic.set(patch),
    'mic:monitor': (on) => mic.monitor(on),
    'mic:refreshDevices': () => mic.refreshDevices(),
    'mic:checkConflict': () => mic.checkConflict(),
    'mic:saveApp': (patch) => mic.saveApp(patch),
    'mic:import': (file) => mic.importFrom(file),
    'mic:browse': (kind) => mic.browse(kind),
    // mic: end
    'audio:testMic': () => (audioHub as AudioHub).testMic(), // audio: Test my mic
    // mixer: begin
    'mixer:snapshot': () => (mixerService as MixerService).snapshot(),
    'mixer:setApp': ({ exe, volume, muted }) => (mixerService as MixerService).setApp(exe, { volume, muted }),
    'mixer:saveRule': async ({ gameId, entries }) => {
      const svc = mixerService as MixerService
      svc.saveRule(gameId, entries)
      return svc.snapshot()
    },
    'mixer:restoreAll': async () => {
      const svc = mixerService as MixerService
      const r = await svc.restoreAll()
      return { ...r, snapshot: await svc.snapshot() }
    },
    // mixer: end
    'library:openSource': async (url) => {
      if (safeMode) throw new Error(t('main.safe.nothingOpened'))
      library.assertKnownSource(url)
      await shell.openExternal(url)
    },
    // zapret: begin
    'zapret:overview': () => zapret.overview(),
    'zapret:browseFolder': () => zapret.browseFolder(),
    'zapret:planImport': (dir) => zapret.planImport(dir),
    'zapret:import': (dir, confirmed) => zapret.import(dir, confirmed),
    'zapret:verify': () => zapret.verify(),
    'zapret:hostlists': () => zapret.hostlistOverview(),
    'zapret:hostlistView': (file) => zapret.hostlistView(file),
    'zapret:hostlistEdit': (file, op) => zapret.hostlistEdit(file, op),
    'zapret:hostlistUndo': () => zapret.hostlistUndo(),
    'zapret:autostartSet': (enable, profileId) => zapret.setAutostart(enable, profileId),
    'zapret:legacyScan': () => zapret.legacyScan(),
    'zapret:readClipboard': () => zapret.readClipboard(),
    'zapret:copyText': (text) => zapret.copyText(text),
    // zapret: end
    // sounds: begin
    ...soundsRuntime.handlers,
    // sounds: end
    // boost2: begin
    'boost2:state': (id) => advanced.snapshot(id),
    'boost2:setConfig': async (id, patch) => {
      advanced.setConfig(id, patch)
      return advanced.snapshot(id)
    },
    'boost2:preview': (id) => advanced.preview(id),
    'boost2:apply': async (id) => {
      await advanced.apply(id)
      return advanced.snapshot(id)
    },
    'boost2:restore': () => advanced.restoreNow(),
    'boost2:compare': (id) => advanced.compareSnapshot(id),
    'boost2:compareStart': (id, seconds) => {
      advanced.startCompare(id, seconds)
      return advanced.compareSnapshot(id)
    },
    'boost2:compareStop': (id) => {
      advanced.stopCompare()
      return advanced.compareSnapshot(id)
    },
    'boost2:compareDelete': (id, runId) => {
      advanced.deleteRun(runId)
      return advanced.compareSnapshot(id)
    },
    'boost2:compareClear': (id) => {
      advanced.clearRuns(id)
      return advanced.compareSnapshot(id)
    },
    // quick: begin
    'boost2:quick': (id) => quickTest.snapshot(id),
    'boost2:quickStart': async (id) => {
      await quickTest.start(id)
      return quickTest.snapshot(id)
    },
    'boost2:quickStop': async (id) => {
      await quickTest.stop(id)
      return quickTest.snapshot(id)
    },
    'boost2:quickTurnOff': async (id) => {
      await quickTest.turnOff(id)
      return quickTest.snapshot(id)
    },
    'boost2:quickUndo': async (id) => {
      await quickTest.undo(id)
      return quickTest.snapshot(id)
    },
    // quick: end
    // boost2: end
    // tune: begin
    'tune:state': (id) => tune.snapshot(id),
    'tune:setGame': (id, patch) => tune.setGame(id, patch),
    'tune:pause': (paused) => {
      tune.setPaused(paused)
      return null
    },
    'tune:reset': (id) => tune.reset(id),
    'tune:override': (id, unit, mode) => tune.override(id, unit, mode),
    'tune:applyLearned': (id) => tune.applyLearned(id),
    // tune: end
    // sessions: begin
    'sessions:get': () => sessionsService.snapshot(),
    'sessions:clear': () => sessionsService.clear(),
    'sessions:export': () => sessionsService.exportCsv(),
    'sessions:resetBroken': () => sessionsService.resetBroken(),
    // diary: begin
    'diary:get': () => diary.snapshot(),
    'diary:set': (edit) => diary.set(edit),
    'diary:export': (req) => diary.exportMarkdown(req.gameId),
    'diary:resetBroken': () => diary.resetBroken(),
    // diary: end
    // runcard: begin
    'runcard:prepare': (id, user) => runcards.prepare(id, user),
    'runcard:make': (id, user, include) => runcards.make(id, user, include),
    'runcard:saveFile': (id, user, include) => runcards.saveFile(id, user, include),
    'runcard:copyCode': (id, user, include) => runcards.copyCode(id, user, include),
    'runcard:list': () => runcards.list(),
    'runcard:importText': (text) => runcards.importText(text),
    'runcard:importFile': () => runcards.importFile(),
    'runcard:remove': (id) => runcards.remove(id),
    // runcard: end
    // coach: begin
    'coach:status': () => coach.status(),
    'coach:setModel': (model) => coach.setModel(model),
    'coach:preview': (subject) => coach.preview(subject),
    'coach:explain': (subject) => coach.explain(subject),
    'coach:cancel': () => coach.cancel(),
    // coach: end
    // storagechat: begin
    'storage:status': () => storageChat.status(),
    'storage:preview': () => storageChat.preview(),
    'storage:rule': (id) => storageChat.rule(id),
    'storage:ask': (q) => storageChat.ask(q),
    'storage:cancel': () => storageChat.cancel(),
    'storage:clear': () => storageChat.clear(),
    // storagechat: end
    // scenes: begin
    'scenes:get': () => (sceneEngine as SceneEngine).state(),
    'scenes:save': (id, input) => (sceneEngine as SceneEngine).save(id, input),
    'scenes:remove': (id) => (sceneEngine as SceneEngine).remove(id),
    'scenes:bind': (gameId, binding) => (sceneEngine as SceneEngine).bind(gameId, binding),
    'scenes:preview': (id, gameId) => (sceneEngine as SceneEngine).preview(id, gameId),
    'scenes:apply': async (id, gameId) => {
      const r = await (sceneEngine as SceneEngine).apply(id, { forGameId: gameId })
      controller.notifyChanged()
      return r
    },
    'scenes:leave': async () => {
      const r = await (sceneEngine as SceneEngine).leave()
      controller.notifyChanged()
      return r
    },
    'scenes:resetBroken': () => (sceneEngine as SceneEngine).resetBroken(),
    // scenes: end
    // lag: begin
    'lag:get': () => (lagRecorder as LagRecorder).live(),
    'lag:setSettings': (settings) => {
      const snapshot = sessionsService.setLagSettings(settings)
      lagRecorder?.emitIfChanged()
      return snapshot
    },
    'lag:clear': () => sessionsService.clearIncidents().snapshot,
    // regress: begin (read only: what changed between this game's sessions)
    'regression:get': (gameId) =>
      buildRegression(
        {
          sessions: () => sessionsService.snapshot().sessions,
          blackBoxEvents: () => (blackbox.snapshot().settings.enabled ? queryEvents(blackbox.dir, { kinds: ['system.update'], limit: 200 }).events : []),
          journal: () => journal.entries(),
          autotune: () => tune.file()
        },
        gameId
      ),
    // regress: end
    // forecast: begin
    'forecast:get': (gameId) => forecastService.get(gameId),
    // forecast: end
    // flight: begin (export one incident or a session's incidents; the Black Box neighbourhood of an incident)
    'lag:export': async (req) => {
      const rec = sessionsService.finished(req.sessionId)
      if (!rec) throw new Error(t('main.err.sessionGone'))
      const all: readonly LagIncident[] = rec.incidents ?? []
      const chosen = req.incidentId === undefined ? all : all.filter((i) => i.id === req.incidentId)
      const first = chosen[0]
      if (req.incidentId !== undefined && !first) throw new Error(t('main.err.lagGone'))
      const header = { gameName: rec.gameName, startedAt: rec.startedAt, appVersion: app.getVersion() }
      const plain = req.incidentId === undefined || !first ? sessionIncidentsMarkdown(i18nFor(mainLanguage()), chosen, header) : incidentMarkdown(i18nFor(mainLanguage()), first, header)
      const redact = createRedactor({ userName: os.userInfo().username, homeDir: os.homedir(), computerName: os.hostname() })
      const target = await saveDialog({
        title: req.incidentId === undefined ? t('main.pick.exportSessionLag') : t('main.pick.exportLag'),
        defaultName: exportFileName(rec.gameName, first ? first.at : rec.startedAt, req.incidentId !== undefined),
        filterName: 'Markdown',
        extensions: ['md']
      })
      if (target === null) return { saved: false, path: null, incidents: chosen.length }
      fs.writeFileSync(target, redact(plain), 'utf8')
      return { saved: true, path: target, incidents: chosen.length }
    },
    // leaderboard: begin (the culprit leaderboard as masked Markdown; read-only over the stored incidents)
    'culprits:export': async () => {
      const board = buildLeaderboard(t, sessionsService.snapshot().sessions)
      const plain = leaderboardMarkdown(t, fmt().percent, board, app.getVersion())
      const redact = createRedactor({ userName: os.userInfo().username, homeDir: os.homedir(), computerName: os.hostname() })
      const target = await saveDialog({ title: t('main.pick.saveCulprits'), defaultName: 'lag-culprits.md', filterName: 'Markdown', extensions: ['md'] })
      if (target === null) return null
      fs.writeFileSync(target, redact(plain), 'utf8')
      return target
    },
    // leaderboard: end
    'lag:neighbourhood': (req) => {
      const rec = sessionsService.finished(req.sessionId)
      const inc = rec?.incidents?.find((i) => i.id === req.incidentId)
      if (!rec || !inc) throw new Error(t('main.err.lagGone'))
      const on = blackbox.snapshot().settings.enabled
      const events = on ? eventsAround(blackbox.dir, inc.at, NEIGHBOURHOOD_SECONDS * 1000, { limit: 60 }) : []
      const lines: LagNeighbourLine[] = []
      for (const e of events) {
        if (e.kind === 'perf.hitch' && e.ref?.id === inc.id) continue // the incident itself
        const d = describeBlackBoxEvent(i18nFor(mainLanguage()), e)
        lines.push({ t: e.t, kind: e.kind, title: maskText(d.title), detail: d.detail === null ? null : maskText(d.detail) })
      }
      lines.sort((a, b) => Date.parse(a.t) - Date.parse(b.t))
      // culprit: begin (its own query, so a busy minute cannot crowd the tab readings out of the 60-line list)
      const tabLines = on ? eventsAround(blackbox.dir, inc.at, NEIGHBOURHOOD_SECONDS * 1000, { kinds: ['perf.tabcost'], limit: 10 }) : []
      const tabCause = tabCulpritFor(i18nFor(mainLanguage()), tabLines, inc)
      // culprit: end
      return { blackBoxOn: on, windowSeconds: NEIGHBOURHOOD_SECONDS, events: lines, tabCause }
    },
    // flight: end
    // lag: end
    'quick:state': () => quickService.state(),
    'quick:run': (id) => quickService.run(id),
    'quick:setHotkey': (id, accelerator) => quickService.setHotkey(id, accelerator),
    'quick:setBypassProfile': (profileId) => quickService.setBypassProfile(profileId),
    'quick:resetBroken': () => quickService.resetBroken(),
    // sessions: end
    // voice: begin
    'voice:state': () => voiceService.state(),
    'voice:set': (patch) => voiceService.patch(patch),
    'voice:setKey': (accelerator) => voiceService.setPushKey(accelerator),
    'voice:listen': () => {
      voiceService.pushPressed()
      return voiceService.state()
    },
    'voice:resetBroken': () => voiceService.resetBroken(),
    'voice:simulate': (text, confidence) => voiceService.simulate(text, confidence),
    // voice: end
    // guide: begin
    'guide:get': () => guideService.state(),
    'guide:update': (patch) => guideService.update(patch),
    'guide:resetBroken': () => guideService.resetBroken()
    // guide: end
  }
  registerIpc(handlers, { devServerUrl, rendererIndexUrl: pageUrl(loc, 'index') }, () => mainWindow)

  // ---- lifecycle -----------------------------------------------------------
  app.on('second-instance', showMain)
  app.on('window-all-closed', () => {
    // Tray app: keep running until Quit.
  })
  app.on('before-quit', (e) => {
    if (cleanedUp) return
    sensors.stop()
    e.preventDefault()
    if (quitting) return
    quitting = true
    void controller.shutdown().catch((err: unknown) => [t('main.quit.shutdown', { error: (err as Error).message })]).then(async (problems) => {
      // audio: begin (give the microphone its real level and a game's earlier settings back first)
      try {
        await audioHub?.shutdown()
      } catch (err) {
        problems.push(t('main.quit.micSettings', { error: (err as Error).message }))
      }
      // audio: end
      // mic: begin (quit the engine and wait; only the child we spawned is ever ended)
      try {
        problems.push(...(await mic.shutdown()))
      } catch (err) {
        problems.push(t('main.quit.micEngine', { error: (err as Error).message }))
      }
      // mic: end
      if (problems.length > 0) {
        dialog.showMessageBoxSync({ type: 'warning', title: APP_NAME, message: t('main.quit.notUndone'), detail: problems.join('\n') })
      }
      cleanedUp = true
      app.quit()
    })
  })

  applyHotkeys()
  await controller.init()
  // restore: begin (the owners can be asked now; entries whose outcome was never written are settled from their record)
  if (restoreFixture) {
    for (const o of fixtureOwners(journal)) restoreService.register(o)
  } else if (nlFakePc) {
    for (const o of nlFakePc.owners) restoreService.register(o) // nlcontrol: in-memory PC for the safe-mode probe
  } else {
    restoreService.register(boost2Owner(advanced))
    restoreService.register(boostOwner(controller))
    restoreService.register(startupOwner(startup))
    restoreService.register(displayOwner(display))
    restoreService.register(dnsOwner({ dnsNow: (i) => controller.dnsNow(i), hasDnsSnapshot: () => controller.hasDnsSnapshot(), restoreDns: () => controller.restoreDns() }))
    restoreService.register(
      gammaOwner({
        active: () => gamma.getStatus().active,
        off: () => controller.applyGamma('off'),
        hasRestoreFile: () => readJsonFile(gammaFile, gammaRestoreSchema) !== null
      })
    )
    // scenes: History's Undo puts back ONE step, through the scene engine
    restoreService.register({
      source: 'scene',
      current: (e) => (sceneEngine as SceneEngine).currentFor(e),
      hasRecord: async (e) => (sceneEngine as SceneEngine).hasRecord(e),
      undo: (e) => (sceneEngine as SceneEngine).undoEntry(e)
    })
    restoreService.register(micOwner({ restorePoint: () => (audioHub as AudioHub).microphoneRestorePoint(), undoGamePreset: () => (audioHub as AudioHub).undoGamePreset() }))
    restoreService.register(mixerOwner(mixerService as MixerService)) // mixer
  }
  // scenes: a scene left on by a crash is left now (its display and colour steps were already put back above)
  try {
    const left = await (sceneEngine as SceneEngine).recoverOnStartup()
    if (left) helperLog.info(`scenes: ${left}`)
  } catch (err) {
    helperLog.error(`scenes: could not leave the scene left on by the last run: ${(err as Error).message}`)
  }
  try {
    for (const note of await restoreService.resolvePending()) helperLog.info(`restore: ${note}`)
  } catch (err) {
    helperLog.error(`restore: could not settle the changes left unconfirmed by the last run: ${(err as Error).message}`)
  }
  // restore: end
  if (tray) updateTray(tray, controller.getStatus(), store.get(), trayActions, mic.trayItems()) // mic: arg
  // audio: the earlier microphone settings of a game preset are put back inside controller.init() (before the watcher starts)
  mic.autoStart() // mic: start microphone processing at startup when the option is on
}
