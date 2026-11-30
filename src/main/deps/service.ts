/**
 * Gets what a feature needs, only when the owner clicks:
 *  - download: one pinned URL into a fresh per-attempt folder, with progress and cancel. The size and
 *    the SHA-256 are checked BEFORE anything else touches the file; a mismatch deletes it. Then the
 *    archive is unpacked (Windows' tar.exe) and every pinned inner file is hashed again. Any failure
 *    deletes the attempt folder and is reported with a code the card translates; nothing is retried or
 *    replaced behind the owner's back.
 *  - zapret: the unpacked folder is handed to the existing import (planImport/importBundle and its
 *    confirm screen); this module copies nothing into the app's Zapret folder itself.
 *  - vbcable: VB-Audio's own installer is started elevated (the owner clicks Install in its window);
 *    afterwards the cable is looked for, and until it appears a Windows restart is asked for.
 *  - open-page / open-settings: only the address in the manifest is opened.
 * Everything with a side effect is injected, so tests run without network, tar or UAC. Blocked in safe mode.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  DEPS,
  STARTER_HOSTLIST_HOSTS,
  STARTER_HOSTLIST_NAME,
  depBusy,
  depLinkUrl,
  idleStatus,
  type DepError,
  type DepErrorCode,
  type DepId,
  type DepLink,
  type DepStatus,
  type Dep,
  type DownloadDep
} from '../../shared/deps'
import { t } from '../i18n'

export type FetchLike = (url: string, init: { signal: AbortSignal }) => Promise<Response>

export interface DepsServiceDeps {
  safeMode: boolean
  /** Root of the per-attempt download folders (under the app's data folder). */
  rootDir: string
  /** Electron's net.fetch in the app (follows the system proxy); a fake in tests. */
  fetch: FetchLike
  /** Unpack `zip` into `destDir` (only `members` when not empty). */
  extract: (zip: string, destDir: string, members: readonly string[]) => Promise<void>
  /** Start `exe` elevated and wait until it exits; resolves with its exit code. Rejects with InstallCancelledError when UAC is refused. */
  runElevated: (exe: string) => Promise<number>
  /** Are both sides of the virtual cable present? */
  detectCable: () => Promise<boolean>
  openExternal: (url: string) => Promise<void>
  /** The folder the current Zapret import record was copied from (null when nothing is imported). */
  zapretImportedFrom: () => string | null
  /** When Windows last started. */
  bootTime: () => Date
  now: () => Date
  nonce: () => string
  emit: (status: DepStatus) => void
  log: (line: string) => void
  /** Smallest gap between two progress events. */
  progressEveryMs?: number
  /** The manifest; tests pass one with their own pins. */
  manifest?: Readonly<Record<DepId, Dep>>
}

export class InstallCancelledError extends Error {
  override name = 'InstallCancelledError'
}

/** Raised for a failure the card explains by its code. The attempt's files are already deleted. */
export class DepFailure extends Error {
  override name = 'DepFailure'
  constructor(
    readonly code: DepErrorCode,
    readonly detail: string
  ) {
    super(`${code}: ${detail}`)
  }
}

interface PersistedState {
  /** When the VB-Cable installer last finished (ISO), so a restart can be told apart from none. */
  vbcableSetupAt?: string
}

const STATE_FILE = 'state.json'

/** A network error from fetch in words the card can use. Chromium (net.fetch) and Node name them differently. */
export function classifyFetchError(err: unknown): DepErrorCode {
  const text = `${(err as Error)?.message ?? String(err)} ${String((err as { cause?: { code?: unknown } })?.cause?.code ?? '')}`
  if (/PROXY|TUNNEL_CONNECTION/i.test(text)) return 'proxy'
  if (/INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NAME_RESOLUTION|ENOTFOUND|EAI_AGAIN|ADDRESS_UNREACHABLE|NETWORK_CHANGED|ENETUNREACH|ECONNREFUSED|CONNECTION_REFUSED/i.test(text)) return 'offline'
  return 'network'
}

export function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

export class DepsService {
  private readonly states = new Map<DepId, DepStatus>()
  private readonly aborts = new Map<DepId, AbortController>()

  private readonly manifest: Readonly<Record<DepId, Dep>>

  constructor(private readonly d: DepsServiceDeps) {
    this.manifest = d.manifest ?? DEPS
  }

  status(id: DepId): DepStatus {
    const s = this.states.get(id) ?? idleStatus(id)
    // A downloaded Zapret that has since been imported is done: its download folder is no longer needed.
    if (id === 'zapret' && s.phase === 'ready' && s.readyDir !== null && this.d.zapretImportedFrom() === s.readyDir) {
      this.removeAttempts(id)
      return this.set({ ...idleStatus(id), phase: 'installed' })
    }
    return s
  }

  private cur(id: DepId): DepStatus {
    return this.states.get(id) ?? idleStatus(id)
  }

  private set(s: DepStatus): DepStatus {
    this.states.set(s.id, s)
    this.d.emit(s)
    return s
  }

  private guard(): void {
    if (this.d.safeMode) throw new Error(t('deps.safeMode'))
  }

  private downloadDep(id: DepId): DownloadDep {
    const dep = this.manifest[id]
    if (dep.kind !== 'download') throw new Error(t('deps.error.notDownload'))
    return dep
  }

  private idDir(id: DepId): string {
    return path.join(this.d.rootDir, id)
  }

  private removeAttempts(id: DepId): void {
    fs.rmSync(this.idDir(id), { recursive: true, force: true })
  }

  // ---- download ----------------------------------------------------------------------------------------------------

  async download(id: DepId): Promise<DepStatus> {
    this.guard()
    const dep = this.downloadDep(id)
    if (depBusy(this.status(id))) throw new Error(t('deps.error.busy'))
    // A new attempt starts from nothing: earlier attempts of this dependency are removed first.
    this.removeAttempts(id)
    const attempt = path.join(this.idDir(id), this.d.nonce())
    const abort = new AbortController()
    this.aborts.set(id, abort)
    this.set({ ...idleStatus(id), phase: 'downloading', totalBytes: dep.sizeBytes })
    this.d.log(`deps: downloading ${dep.url} into ${attempt}`)
    try {
      fs.mkdirSync(attempt, { recursive: true })
      const zip = path.join(attempt, dep.fileName)
      await this.fetchTo(dep, zip, abort.signal)
      // Verify before anything (tar, the import, an installer) reads the file.
      this.set({ ...this.cur(id), phase: 'verifying' })
      const got = sha256File(zip)
      if (got !== dep.sha256) throw new DepFailure('hash', `expected ${dep.sha256}, got ${got}`)
      if (abort.signal.aborted) throw new DepFailure('cancelled', '')
      this.set({ ...this.cur(id), phase: 'extracting' })
      const out = path.join(attempt, 'files')
      fs.mkdirSync(out)
      try {
        await this.d.extract(zip, out, dep.extract)
      } catch (err) {
        throw new DepFailure('extract', (err as Error).message)
      }
      fs.rmSync(zip, { force: true })
      this.checkInnerFiles(dep, out)
      const readyDir = path.join(out, ...dep.readyPath.split('/').filter((p) => p !== ''))
      if (id === 'zapret') this.seedHostlist(dep, out)
      this.aborts.delete(id)
      this.d.log(`deps: ${dep.name} ${dep.version} downloaded and verified (${dep.sha256}) into ${readyDir}`)
      return this.set({ ...this.cur(id), phase: 'ready', readyDir, error: null })
    } catch (err) {
      this.aborts.delete(id)
      fs.rmSync(attempt, { recursive: true, force: true })
      const e: DepError = err instanceof DepFailure ? { code: err.code, detail: err.detail } : { code: 'disk', detail: (err as Error).message }
      this.d.log(`deps: ${dep.name} download failed (${e.code}): ${e.detail}`)
      return this.set({ ...idleStatus(id), phase: 'failed', error: e })
    }
  }

  cancel(id: DepId): DepStatus {
    this.aborts.get(id)?.abort()
    return this.status(id)
  }

  private async fetchTo(dep: DownloadDep, file: string, signal: AbortSignal): Promise<void> {
    let res: Response
    try {
      res = await this.d.fetch(dep.url, { signal })
    } catch (err) {
      if (signal.aborted) throw new DepFailure('cancelled', '')
      throw new DepFailure(classifyFetchError(err), (err as Error).message)
    }
    if (res.status === 407) throw new DepFailure('proxy', `HTTP ${res.status}`)
    if (!res.ok || !res.body) throw new DepFailure('http', `HTTP ${res.status} ${res.statusText}`.trim())
    const announced = res.headers.get('content-length')
    if (announced !== null && Number(announced) !== dep.sizeBytes) {
      throw new DepFailure('size', `expected ${dep.sizeBytes} bytes, the server announced ${announced}`)
    }
    const fd = fs.openSync(file, 'w')
    let received = 0
    let lastEmit = 0
    const every = this.d.progressEveryMs ?? 150
    const reader = res.body.getReader()
    let finished = false
    try {
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>
        try {
          chunk = await reader.read()
        } catch (err) {
          if (signal.aborted) throw new DepFailure('cancelled', '')
          throw new DepFailure(classifyFetchError(err), (err as Error).message)
        }
        if (signal.aborted) throw new DepFailure('cancelled', '')
        if (chunk.done) {
          finished = true
          break
        }
        received += chunk.value.byteLength
        if (received > dep.sizeBytes) throw new DepFailure('size', `more than the expected ${dep.sizeBytes} bytes`)
        fs.writeSync(fd, chunk.value)
        const now = this.d.now().getTime()
        if (now - lastEmit >= every) {
          lastEmit = now
          this.set({ ...this.cur(dep.id), receivedBytes: received })
        }
      }
    } finally {
      fs.closeSync(fd)
      // The stream is being thrown away after an error that is already reported; its own cancel error adds nothing.
      if (!finished) await reader.cancel().catch(() => undefined)
    }
    this.set({ ...this.cur(dep.id), receivedBytes: received })
    if (received !== dep.sizeBytes) throw new DepFailure('size', `expected ${dep.sizeBytes} bytes, received ${received}`)
  }

  private checkInnerFiles(dep: DownloadDep, out: string): void {
    const missing: string[] = []
    for (const f of dep.innerFiles) {
      const full = path.join(out, ...f.path.split('/'))
      if (!fs.existsSync(full)) {
        missing.push(f.path)
        continue
      }
      const got = sha256File(full)
      if (got !== f.sha256) throw new DepFailure('hash', `${f.path}: expected ${f.sha256}, got ${got}`)
    }
    // A file that was in the verified archive but is gone right after unpacking was removed by something else: usually an antivirus.
    if (missing.length > 0) throw new DepFailure('quarantined', missing.join(', '))
  }

  /** The release has no hostlist, but the default Discord profile reads list.txt next to winws. Only the download folder is written. */
  private seedHostlist(dep: DownloadDep, out: string): void {
    const winws = dep.innerFiles.find((f) => f.path.endsWith('/winws.exe'))
    if (!winws) return
    const binDir = path.join(out, ...winws.path.split('/').slice(0, -1))
    const list = path.join(binDir, STARTER_HOSTLIST_NAME)
    if (!fs.existsSync(list)) fs.writeFileSync(list, `${STARTER_HOSTLIST_HOSTS.join('\r\n')}\r\n`, 'utf8')
  }

  // ---- VB-Cable install --------------------------------------------------------------------------------------------

  private readState(): PersistedState {
    const file = path.join(this.d.rootDir, STATE_FILE)
    if (!fs.existsSync(file)) return {}
    return JSON.parse(fs.readFileSync(file, 'utf8')) as PersistedState
  }

  private writeState(s: PersistedState): void {
    fs.mkdirSync(this.d.rootDir, { recursive: true })
    fs.writeFileSync(path.join(this.d.rootDir, STATE_FILE), JSON.stringify(s, null, 2), 'utf8')
  }

  async install(id: DepId): Promise<DepStatus> {
    this.guard()
    const dep = this.downloadDep(id)
    if (!dep.installer) throw new Error(t('deps.error.noInstaller'))
    const s = this.status(id)
    if (depBusy(s)) throw new Error(t('deps.error.busy'))
    if (s.phase !== 'ready' || s.readyDir === null) throw new Error(t('deps.error.notReady'))
    const exe = path.join(s.readyDir, ...dep.installer.split('/'))
    const pin = dep.innerFiles.find((f) => f.path === dep.installer)
    // Hashed again right before it runs elevated: the download folder is writable by this user.
    const got = fs.existsSync(exe) ? sha256File(exe) : null
    if (got === null) return this.set({ ...s, error: { code: 'quarantined', detail: dep.installer } })
    if (!pin || got !== pin.sha256) return this.set({ ...s, error: { code: 'hash', detail: `${dep.installer}: expected ${pin?.sha256 ?? '?'}, got ${got}` } })
    this.set({ ...s, phase: 'installing', error: null })
    let exitCode: number
    try {
      exitCode = await this.d.runElevated(exe)
    } catch (err) {
      const code: DepErrorCode = err instanceof InstallCancelledError ? 'install-cancelled' : 'install-failed'
      this.d.log(`deps: ${dep.name} installer did not run (${code}): ${(err as Error).message}`)
      return this.set({ ...s, phase: 'ready', error: { code, detail: (err as Error).message } })
    }
    this.writeState({ ...this.readState(), vbcableSetupAt: this.d.now().toISOString() })
    this.d.log(`deps: ${dep.name} installer exited with code ${exitCode}`)
    if (await this.d.detectCable()) return this.finishInstalled(id)
    if (exitCode !== 0) return this.set({ ...s, phase: 'ready', error: { code: 'install-failed', detail: `exit code ${exitCode}` } })
    return this.set({ ...idleStatus(id), phase: 'reboot-needed' })
  }

  private finishInstalled(id: DepId): DepStatus {
    this.removeAttempts(id)
    return this.set({ ...idleStatus(id), phase: 'installed' })
  }

  /** Look again (after a restart, or after installing by hand). Only VB-Cable can be looked for here; the pages check the others themselves. */
  async recheck(id: DepId): Promise<DepStatus> {
    this.guard()
    if (id !== 'vbcable') return this.status(id)
    if (depBusy(this.status(id))) throw new Error(t('deps.error.busy'))
    if (await this.d.detectCable()) {
      if (this.readState().vbcableSetupAt !== undefined) this.writeState({ ...this.readState(), vbcableSetupAt: undefined })
      return this.finishInstalled(id)
    }
    const ranAt = this.readState().vbcableSetupAt
    const current = this.status(id)
    if (ranAt === undefined) return current.phase === 'installed' || current.phase === 'reboot-needed' ? this.set(idleStatus(id)) : current
    // The installer ran: before a restart that is expected; after one, the install did not take.
    if (new Date(ranAt).getTime() > this.d.bootTime().getTime()) return this.set({ ...idleStatus(id), phase: 'reboot-needed' })
    return this.set({ ...idleStatus(id), phase: 'failed', error: { code: 'still-missing', detail: `installer ran ${ranAt}` } })
  }

  // ---- pages -------------------------------------------------------------------------------------------------------

  async open(id: DepId, link: DepLink): Promise<void> {
    this.guard()
    const url = depLinkUrl(this.manifest[id], link)
    if (url === null) throw new Error(`${id} has no ${link} link`)
    await this.d.openExternal(url)
  }
}
