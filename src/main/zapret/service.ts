/**
 * Glue between the IPC channels and the feature modules (bundle, hostlists,
 * autostart, legacy scan). Everything with a side effect on the system is
 * injected, so the whole service runs against fakes in tests and in safe mode.
 */
import path from 'node:path'
import type { BypassProfile } from '../../shared/schemas'
import {
  BYPASS_TASK_NAME,
  ZAPRET_DIR_NAME,
  type AutostartStatus,
  type BundleStatus,
  type ConfirmedFile,
  type HostlistEditResult,
  type HostlistOp,
  type HostlistOverview,
  type HostlistProfileLists,
  type HostlistUndoResult,
  type HostlistView,
  type ImportPlan,
  type ImportResult,
  type LegacyReport,
  type VerifyReport,
  type ZapretOverview
} from '../../shared/zapret'
import { hostlistsOf } from '../bypass/winws-args'
import type { HelperCommand, HelperResults } from '../helper/protocol'
import { readAutostartStatus, type CommandRunner } from './autostart'
import { destBinDir, importBundle, planImport, verifyBundle, winwsShaOf, type BundleDeps } from './bundle'
import type { ExtraStore } from './extra-store'
import { HostlistService, LIST_FILE_RE } from './hostlist'
import { detectLegacy, type LegacyProbe } from './legacy'
import { t } from '../i18n'

export interface ZapretServiceDeps {
  dataDir: string
  extra: ExtraStore
  settingsZapretDir: () => string
  setSettingsZapretDir: (dir: string) => void
  profiles: () => BypassProfile[]
  /** The app's own bypass is running or changing state (files must not be swapped under it). */
  bypassBusy: () => boolean
  defaultSourceDir: string
  run: CommandRunner
  probe: LegacyProbe
  helperRequest: <C extends HelperCommand>(command: C) => Promise<HelperResults[C['type']]>
  /**
   * The helper task, for pinning a newly imported winws.exe. `repin` re-registers the task with the
   * Zapret folder from Settings and the winws hash recorded at import (one UAC prompt).
   */
  helperTask: { installed: () => Promise<boolean>; repin: () => Promise<void> }
  /** PIDs of GoodbyeDPI processes (read-only process list). */
  goodbyeDpiPids: () => Promise<number[]>
  clipboard: { readText: () => Promise<string>; writeText: (text: string) => void | Promise<void> }
  browse: () => Promise<string | null>
  bundle: BundleDeps
  now: () => Date
  id: () => string
  log: (line: string) => void
}

export class ZapretService {
  private readonly hostlists: HostlistService

  constructor(private readonly deps: ZapretServiceDeps) {
    this.hostlists = new HostlistService({
      dir: () => this.binDir(),
      extra: deps.extra,
      now: deps.now,
      id: deps.id
    })
  }

  /** The app's own Zapret folder. */
  destDir(): string {
    return path.join(this.deps.dataDir, ZAPRET_DIR_NAME)
  }

  binDir(): string {
    return destBinDir(this.destDir())
  }

  // ---- overview ----------------------------------------------------------------

  private bundleStatus(): BundleStatus {
    const record = this.deps.extra.get().bundle
    const settingsDir = this.deps.settingsZapretDir()
    return {
      destDir: this.destDir(),
      record,
      settingsPointsHere: path.resolve(settingsDir).toLowerCase() === path.resolve(this.destDir()).toLowerCase(),
      settingsZapretDir: settingsDir,
      defaultSourceDir: this.deps.defaultSourceDir,
      winwsSha256: winwsShaOf(record),
      // NOTICE.txt on disk stays English (bundle.ts); the page shows it in the app's language.
      notice: t('bypass.notice.text')
    }
  }

  autostartStatus(): Promise<AutostartStatus> {
    return readAutostartStatus(this.deps.run, this.deps.extra.get().autostart?.profileId ?? null)
  }

  async overview(): Promise<ZapretOverview> {
    return { bundle: this.bundleStatus(), autostart: await this.autostartStatus(), goodbyeDpiPids: await this.deps.goodbyeDpiPids() }
  }

  // ---- import ------------------------------------------------------------------

  browseFolder(): Promise<string | null> {
    return this.deps.browse()
  }

  planImport(sourceDir: string): Promise<ImportPlan> {
    return planImport(sourceDir, this.destDir(), this.deps.extra.get().bundle, this.deps.bundle)
  }

  /** The winws.exe hash confirmed at import, when Settings points at the app's copy (what the helper must pin); else null. */
  importedWinwsSha256(): string | null {
    return this.bundleStatus().settingsPointsHere ? winwsShaOf(this.deps.extra.get().bundle) : null
  }

  async import(sourceDir: string, confirmed: ConfirmedFile[]): Promise<ImportResult> {
    if (this.deps.bypassBusy()) throw new Error(t('bypass.service.stopFirst'))
    const result = await importBundle({ sourceDir, destRoot: this.destDir(), confirmed, previous: this.deps.extra.get().bundle }, this.deps.bundle)
    if (result.changed) this.deps.extra.update((d) => ({ ...d, bundle: result.record }))
    const dirChanged = path.resolve(this.deps.settingsZapretDir()).toLowerCase() !== path.resolve(this.destDir()).toLowerCase()
    if (dirChanged) this.deps.setSettingsZapretDir(this.destDir())
    this.deps.log(
      result.changed
        ? `zapret import: copied ${result.record.files.length} files from ${sourceDir} into ${this.destDir()}`
        : `zapret import: nothing to do, ${sourceDir} is identical to the app's copy`
    )
    if (!result.changed && !dirChanged) return result
    // The helper runs winws only if it matches the pin in its task. A new copy means a new pin, written
    // by re-registering the task elevated (one admin prompt); the app itself cannot change that pin.
    if (!(await this.deps.helperTask.installed())) {
      return { ...result, next: t('bypass.service.nextSetUpHelper') }
    }
    try {
      await this.deps.helperTask.repin()
    } catch (err) {
      const why = (err as Error).message
      this.deps.log(`zapret import: the admin helper was not updated: ${why}`)
      return {
        ...result,
        next: t('bypass.service.nextRepinFailed', { why })
      }
    }
    this.deps.log('zapret import: the admin helper now pins the imported winws.exe')
    return { ...result, next: t('bypass.service.nextPinned') }
  }

  verify(): VerifyReport {
    const record = this.deps.extra.get().bundle
    if (!record) throw new Error(t('bypass.service.nothingImported'))
    return verifyBundle(record, this.destDir(), this.deps.now)
  }

  // ---- hostlists ---------------------------------------------------------------

  hostlistOverview(): HostlistOverview {
    const record = this.deps.extra.get().bundle
    const dir = this.binDir()
    if (!record) {
      return { available: false, reason: t('bypass.service.importFirst'), dir, lists: [], profiles: [], warning: null, historyCount: 0, lastEdit: null }
    }
    const lists = this.hostlists.lists()
    const profiles: HostlistProfileLists[] = this.deps.profiles().map((p) => {
      const files: string[] = []
      const outside: string[] = []
      for (const value of hostlistsOf(p.args)) {
        const resolved = path.resolve(dir, value)
        const inside = path.dirname(resolved).toLowerCase() === path.resolve(dir).toLowerCase()
        if (inside && LIST_FILE_RE.test(path.basename(resolved))) files.push(path.basename(resolved))
        else outside.push(value)
      }
      return { profileId: p.id, profileName: p.name, files: [...new Set(files)], outside }
    })
    const here = this.bundleStatus().settingsPointsHere
    return {
      available: true,
      reason: null,
      dir,
      lists,
      profiles,
      warning: here
        ? null
        : t('bypass.service.listsElsewhere', { dir: this.deps.settingsZapretDir(), own: this.destDir() }),
      historyCount: this.hostlists.historyCount(),
      lastEdit: this.hostlists.lastEdit()
    }
  }

  hostlistView(file: string): HostlistView {
    return this.hostlists.view(file)
  }

  hostlistEdit(file: string, op: HostlistOp): HostlistEditResult {
    return this.hostlists.edit(file, op)
  }

  hostlistUndo(): HostlistUndoResult {
    return this.hostlists.undo()
  }

  // ---- autostart ---------------------------------------------------------------

  async setAutostart(enable: boolean, profileId: string | null): Promise<AutostartStatus> {
    if (enable) {
      if (!profileId) throw new Error(t('bypass.service.chooseProfile'))
      if (!this.deps.profiles().some((p) => p.id === profileId)) throw new Error(t('bypass.service.noProfile', { id: profileId }))
      await this.deps.helperRequest({ type: 'bypass.autostart.enable', profileId })
      this.deps.extra.update((d) => ({ ...d, autostart: { profileId, registeredAt: this.deps.now().toISOString() } }))
      this.deps.log(`bypass autostart turned on for profile "${profileId}" (task "${BYPASS_TASK_NAME}")`)
    } else {
      const r = await this.deps.helperRequest({ type: 'bypass.autostart.disable' })
      this.deps.extra.update((d) => ({ ...d, autostart: null }))
      this.deps.log(`bypass autostart turned off (${r.removed ? 'task removed' : 'task was not registered'})`)
    }
    return this.autostartStatus()
  }

  // ---- legacy ------------------------------------------------------------------

  async legacyScan(): Promise<LegacyReport> {
    const status = await this.autostartStatus()
    return detectLegacy(this.deps.probe, { autostartRegistered: status.registered, now: this.deps.now })
  }

  // ---- clipboard ---------------------------------------------------------------

  async readClipboard(): Promise<string> {
    return (await this.deps.clipboard.readText()).slice(0, 200_000)
  }

  async copyText(text: string): Promise<void> {
    await this.deps.clipboard.writeText(text)
  }
}
