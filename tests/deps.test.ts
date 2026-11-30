import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEPS, DEP_IDS, VBCABLE_DEP, ZAPRET_DEP, depLinkUrl, idleStatus, type Dep, type DepId, type DepStatus, type DownloadDep } from '../src/shared/deps'
import { REQUIRED_BUNDLE_FILES } from '../src/shared/zapret'
import { DepsService, InstallCancelledError, classifyFetchError, type DepsServiceDeps, type FetchLike } from '../src/main/deps/service'
import { elevatedInstallerArgs } from '../src/main/deps/platform'
import { IpcValidationError, validateIpcArgs } from '../src/main/ipc-validation'
import { importBundle, planImport } from '../src/main/zapret/bundle'
import { cardActions, formatSize, phaseText } from '../src/renderer/src/components/dependency-logic'
import { i18nFor } from '../src/shared/i18n'

const sha = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex')

const tmpDirs: string[] = []
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-deps-'))
  tmpDirs.push(d)
  return d
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

// ---- the real manifest ---------------------------------------------------------------------------------------------

describe('dependency manifest', () => {
  it('pins every download to one https URL, an exact size and a lower-case SHA-256', () => {
    for (const dep of Object.values(DEPS)) {
      if (dep.kind !== 'download') continue
      expect(dep.url).toMatch(/^https:\/\//)
      expect(dep.url).not.toMatch(/latest/i)
      expect(dep.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(Number.isInteger(dep.sizeBytes) && dep.sizeBytes > 0).toBe(true)
      for (const f of dep.innerFiles) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/)
      if (dep.installer) expect(dep.innerFiles.map((f) => f.path)).toContain(dep.installer)
    }
  })

  it('pins the Zapret release version in the URL and every file winws needs', () => {
    expect(ZAPRET_DEP.url).toBe(`https://github.com/bol-van/zapret/releases/download/v${ZAPRET_DEP.version}/zapret-v${ZAPRET_DEP.version}.zip`)
    const names = ZAPRET_DEP.innerFiles.map((f) => f.path.split('/').pop())
    for (const req of REQUIRED_BUNDLE_FILES) expect(names).toContain(req)
    for (const f of ZAPRET_DEP.innerFiles) expect(f.path.startsWith(`${ZAPRET_DEP.readyPath}/binaries/windows-x86_64/`)).toBe(true)
  })

  it('VB-Cable needs admin and a restart and credits VB-Audio with a donation link', () => {
    expect(VBCABLE_DEP.needsAdmin && VBCABLE_DEP.needsReboot).toBe(true)
    expect(VBCABLE_DEP.url.startsWith('https://download.vb-audio.com/')).toBe(true)
    expect(depLinkUrl(VBCABLE_DEP, 'homepage')).toBe('https://vb-cable.com')
    expect(depLinkUrl(VBCABLE_DEP, 'donate')).toMatch(/^https:\/\/shop\.vb-audio\.com\//)
    expect(i18nFor('en').t('deps.vbcable.licence')).toMatch(/vb-cable\.com/)
    expect(i18nFor('en').t('deps.vbcable.licence')).toMatch(/donat/i)
  })

  it('opens only the official Ollama page and the Windows speech settings', () => {
    expect(depLinkUrl(DEPS.ollama, 'page')).toBe('https://ollama.com/download/windows')
    expect(depLinkUrl(DEPS.speech, 'page')).toBe('ms-settings:speech')
    expect(depLinkUrl(DEPS.ollama, 'donate')).toBeNull()
  })
})

// ---- a test manifest with our own bytes ----------------------------------------------------------------------------

const ZIP = Buffer.from('pretend zip bytes '.repeat(500))
const WINWS = Buffer.from('winws')
const SETUP = Buffer.from('vb setup')

function testZapret(over: Partial<DownloadDep> = {}): DownloadDep {
  const bin = 'zapret-v72.13/binaries/windows-x86_64'
  return {
    ...ZAPRET_DEP,
    url: 'https://example.test/zapret.zip',
    sha256: sha(ZIP),
    sizeBytes: ZIP.length,
    innerFiles: REQUIRED_BUNDLE_FILES.map((n) => ({ path: `${bin}/${n}`, sha256: sha(n === 'winws.exe' ? WINWS : Buffer.from(n)) })),
    ...over
  }
}
function testCable(over: Partial<DownloadDep> = {}): DownloadDep {
  return { ...VBCABLE_DEP, url: 'https://example.test/cable.zip', sha256: sha(ZIP), sizeBytes: ZIP.length, innerFiles: [{ path: 'VBCABLE_Setup_x64.exe', sha256: sha(SETUP) }], ...over }
}

/** A fetch that serves `body` in chunks; `hang` stops after the first chunk until the request is aborted. */
function fakeFetch(body: Buffer, opts: { status?: number; contentLength?: number | null; hang?: boolean; chunk?: number } = {}): FetchLike & { calls: number } {
  const f = (async (_url: string, init: { signal: AbortSignal }) => {
    f.calls++
    const size = opts.chunk ?? 1000
    let pos = 0
    const stream = new ReadableStream<Uint8Array>({
      pull: async (c) => {
        if (opts.hang && pos > 0) {
          await new Promise<void>((resolve) => init.signal.addEventListener('abort', () => resolve(), { once: true }))
          c.error(new Error('aborted'))
          return
        }
        if (pos >= body.length) return c.close()
        c.enqueue(new Uint8Array(body.subarray(pos, pos + size)))
        pos += size
      }
    })
    const headers: Record<string, string> = {}
    const cl = opts.contentLength === undefined ? body.length : opts.contentLength
    if (cl !== null) headers['content-length'] = String(cl)
    return new Response(stream, { status: opts.status ?? 200, headers })
  }) as FetchLike & { calls: number }
  f.calls = 0
  return f
}

/** Writes what a real unpack of the test archive would produce. `drop` leaves a file out (an antivirus took it). */
function fakeExtract(manifest: Record<DepId, Dep>, drop: string[] = []): DepsServiceDeps['extract'] {
  return async (zip, dest) => {
    expect(sha(fs.readFileSync(zip))).toBe(sha(ZIP)) // only a verified archive is ever unpacked
    for (const dep of Object.values(manifest)) {
      if (dep.kind !== 'download' || !zip.endsWith(dep.fileName)) continue
      for (const f of dep.innerFiles) {
        const name = f.path.split('/').pop() as string
        if (drop.includes(name)) continue
        const full = path.join(dest, ...f.path.split('/'))
        fs.mkdirSync(path.dirname(full), { recursive: true })
        fs.writeFileSync(full, name === 'winws.exe' ? WINWS : name === 'VBCABLE_Setup_x64.exe' ? SETUP : Buffer.from(name))
      }
    }
  }
}

function setup(over: Partial<DepsServiceDeps> & { zapret?: DownloadDep; cable?: DownloadDep; drop?: string[] } = {}) {
  const root = over.rootDir ?? tmp()
  const manifest: Record<DepId, Dep> = { ...DEPS, zapret: over.zapret ?? testZapret(), vbcable: over.cable ?? testCable() }
  const events: DepStatus[] = []
  const opened: string[] = []
  let n = 0
  const deps: DepsServiceDeps = {
    safeMode: false,
    rootDir: root,
    fetch: fakeFetch(ZIP),
    extract: fakeExtract(manifest, over.drop),
    runElevated: async () => 0,
    detectCable: async () => false,
    openExternal: async (u) => {
      opened.push(u)
    },
    zapretImportedFrom: () => null,
    bootTime: () => new Date('2026-12-01T08:00:00Z'),
    now: () => new Date('2026-12-01T10:00:00Z'),
    nonce: () => `n${++n}`,
    emit: (s) => events.push(s),
    log: () => undefined,
    progressEveryMs: 0,
    manifest,
    ...over
  }
  return { svc: new DepsService(deps), root, events, opened, deps }
}

describe('download service', () => {
  it('downloads with progress, verifies, unpacks and seeds list.txt for the import', async () => {
    const { svc, root, events } = setup()
    const s = await svc.download('zapret')
    expect(s.phase).toBe('ready')
    expect(s.error).toBeNull()
    const progress = events.filter((e) => e.phase === 'downloading').map((e) => e.receivedBytes)
    expect(progress.length).toBeGreaterThan(3)
    expect(progress[progress.length - 1]).toBe(ZIP.length)
    expect(events.map((e) => e.phase)).toEqual(expect.arrayContaining(['downloading', 'verifying', 'extracting', 'ready']))
    expect(s.readyDir).toBe(path.join(root, 'zapret', 'n1', 'files', 'zapret-v72.13'))
    const bin = path.join(s.readyDir as string, 'binaries', 'windows-x86_64')
    expect(fs.readFileSync(path.join(bin, 'list.txt'), 'utf8')).toMatch(/^discord\.com\r\n/)
    expect(fs.existsSync(path.join(root, 'zapret', 'n1', ZAPRET_DEP.fileName))).toBe(false) // the archive is removed after unpacking
  })

  it('hands the folder to the existing import, and is done once it is imported', async () => {
    let importedFrom: string | null = null
    const { svc } = setup({ zapretImportedFrom: () => importedFrom })
    const ready = await svc.download('zapret')
    const dir = ready.readyDir as string
    const dest = tmp()
    const bundleDeps = { fileVersion: async () => null, now: () => new Date(), nonce: () => 'abc' }
    const plan = await planImport(dir, dest, null, bundleDeps)
    expect(plan.problems).toEqual([])
    expect(plan.versions.zapretFromFolderName).toBe('72.13')
    expect(plan.files.map((f) => f.name).sort()).toEqual(['WinDivert.dll', 'WinDivert64.sys', 'cygwin1.dll', 'list.txt', 'winws.exe'])
    const r = await importBundle({ sourceDir: dir, destRoot: dest, confirmed: plan.files.map((f) => ({ name: f.name, sha256: f.sha256 })), previous: null }, bundleDeps)
    expect(r.changed).toBe(true)
    importedFrom = r.record.sourceDir
    expect(svc.status('zapret').phase).toBe('installed')
    expect(fs.existsSync(dir)).toBe(false) // the download folder is tidied up after the import
  })

  it('a hash mismatch deletes the file, unpacks nothing and says so', async () => {
    const extract = vi.fn()
    const { svc, root } = setup({ zapret: testZapret({ sha256: 'f'.repeat(64) }), extract })
    const s = await svc.download('zapret')
    expect(s.phase).toBe('failed')
    expect(s.error?.code).toBe('hash')
    expect(extract).not.toHaveBeenCalled()
    expect(fs.readdirSync(path.join(root, 'zapret'))).toEqual([])
  })

  it('refuses a size the server announces differently, and a body longer or shorter than pinned', async () => {
    const a = setup({ fetch: fakeFetch(ZIP, { contentLength: ZIP.length + 1 }) })
    expect((await a.svc.download('zapret')).error?.code).toBe('size')
    const b = setup({ fetch: fakeFetch(Buffer.concat([ZIP, Buffer.from('x')]), { contentLength: null }) })
    expect((await b.svc.download('zapret')).error?.code).toBe('size')
    const c = setup({ fetch: fakeFetch(ZIP.subarray(10), { contentLength: null }) })
    const s = await c.svc.download('zapret')
    expect(s.error?.code).toBe('size')
    expect(fs.readdirSync(path.join(c.root, 'zapret'))).toEqual([])
  })

  it('names offline, proxy and HTTP failures', async () => {
    const offline: FetchLike = async () => {
      throw new Error('net::ERR_INTERNET_DISCONNECTED')
    }
    expect((await setup({ fetch: offline }).svc.download('zapret')).error?.code).toBe('offline')
    const proxy: FetchLike = async () => {
      throw new Error('net::ERR_PROXY_CONNECTION_FAILED')
    }
    expect((await setup({ fetch: proxy }).svc.download('zapret')).error?.code).toBe('proxy')
    const notFound = await setup({ fetch: fakeFetch(ZIP, { status: 404 }) }).svc.download('zapret')
    expect(notFound.error).toEqual({ code: 'http', detail: 'HTTP 404' })
    expect((await setup({ fetch: fakeFetch(ZIP, { status: 407 }) }).svc.download('zapret')).error?.code).toBe('proxy')
    expect(classifyFetchError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))).toBe('offline')
    expect(classifyFetchError(new Error('something odd'))).toBe('network')
  })

  it('cancel stops the download and deletes the partial file', async () => {
    const { svc, root, events } = setup({ fetch: fakeFetch(ZIP, { hang: true }) })
    const p = svc.download('zapret')
    await vi.waitFor(() => expect(events.some((e) => e.phase === 'downloading' && e.receivedBytes > 0)).toBe(true))
    svc.cancel('zapret')
    const s = await p
    expect(s.phase).toBe('failed')
    expect(s.error?.code).toBe('cancelled')
    expect(fs.readdirSync(path.join(root, 'zapret'))).toEqual([])
  })

  it('files gone after unpacking are reported as quarantined (antivirus)', async () => {
    const { svc, root } = setup({ drop: ['WinDivert64.sys'] })
    const s = await svc.download('zapret')
    expect(s.error?.code).toBe('quarantined')
    expect(s.error?.detail).toMatch(/WinDivert64\.sys/)
    expect(fs.readdirSync(path.join(root, 'zapret'))).toEqual([])
  })

  it('a second download while one runs is refused, and a new attempt starts in a fresh folder', async () => {
    const { svc, root, events } = setup({ fetch: fakeFetch(ZIP, { hang: true }) })
    const p = svc.download('zapret')
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0))
    await expect(svc.download('zapret')).rejects.toThrow(/already in progress/)
    svc.cancel('zapret')
    await p
    const again = setup({ rootDir: root })
    fs.mkdirSync(path.join(root, 'zapret', 'stale'), { recursive: true })
    const s = await again.svc.download('zapret')
    expect(s.phase).toBe('ready')
    expect(fs.readdirSync(path.join(root, 'zapret'))).toEqual(['n1'])
  })

  it('page dependencies are not downloaded', async () => {
    await expect(setup().svc.download('ollama')).rejects.toThrow(/does not download/)
  })
})

describe('safe mode', () => {
  it('blocks downloading, installing, re-checking and opening pages', async () => {
    const fetch = fakeFetch(ZIP)
    const { svc, opened } = setup({ safeMode: true, fetch })
    await expect(svc.download('zapret')).rejects.toThrow(/Safe mode/)
    await expect(svc.install('vbcable')).rejects.toThrow(/Safe mode/)
    await expect(svc.recheck('vbcable')).rejects.toThrow(/Safe mode/)
    await expect(svc.open('ollama', 'page')).rejects.toThrow(/Safe mode/)
    expect(fetch.calls).toBe(0)
    expect(opened).toEqual([])
    expect(svc.status('zapret')).toEqual(idleStatus('zapret'))
  })
})

describe('VB-Cable guided install', () => {
  it('download -> run installer -> restart needed -> after restart: installed', async () => {
    const run = vi.fn(async () => 0)
    const a = setup({ runElevated: run })
    const ready = await a.svc.download('vbcable')
    expect(ready.phase).toBe('ready')
    expect(cardActions(VBCABLE_DEP, ready, 'elsewhere')).toEqual(['runInstaller'])
    const after = await a.svc.install('vbcable')
    expect(run).toHaveBeenCalledWith(path.join(ready.readyDir as string, 'VBCABLE_Setup_x64.exe'))
    expect(after.phase).toBe('reboot-needed')
    expect(phaseText(VBCABLE_DEP, after, 'elsewhere')).toBe('deps.phase.rebootNeeded')

    // The app starts again before Windows was restarted: still waiting for the restart.
    const sameBoot = setup({ rootDir: a.root, bootTime: () => new Date('2026-12-01T08:00:00Z') })
    expect((await sameBoot.svc.recheck('vbcable')).phase).toBe('reboot-needed')
    // Restarted, and the cable is there.
    const rebooted = setup({ rootDir: a.root, bootTime: () => new Date('2026-12-01T11:00:00Z'), detectCable: async () => true })
    expect((await rebooted.svc.recheck('vbcable')).phase).toBe('installed')
  })

  it('restarted but still no cable: says the install did not take', async () => {
    const a = setup()
    await a.svc.download('vbcable')
    await a.svc.install('vbcable')
    const rebooted = setup({ rootDir: a.root, bootTime: () => new Date('2026-12-01T11:00:00Z') })
    const s = await rebooted.svc.recheck('vbcable')
    expect(s.phase).toBe('failed')
    expect(s.error?.code).toBe('still-missing')
    expect(cardActions(VBCABLE_DEP, s, 'elsewhere')).toEqual(['retry', 'recheck'])
  })

  it('a cable found right after the installer needs no restart', async () => {
    const { svc, root } = setup({ detectCable: async () => true })
    await svc.download('vbcable')
    expect((await svc.install('vbcable')).phase).toBe('installed')
    expect(fs.existsSync(path.join(root, 'vbcable'))).toBe(false)
  })

  it('a cancelled admin prompt leaves it ready to try again', async () => {
    const { svc } = setup({
      runElevated: async () => {
        throw new InstallCancelledError('The operation was canceled by the user.')
      }
    })
    await svc.download('vbcable')
    const s = await svc.install('vbcable')
    expect(s.phase).toBe('ready')
    expect(s.error?.code).toBe('install-cancelled')
  })

  it('an installer error with no cable is reported with its exit code', async () => {
    const { svc } = setup({ runElevated: async () => 3 })
    await svc.download('vbcable')
    const s = await svc.install('vbcable')
    expect(s.error).toEqual({ code: 'install-failed', detail: 'exit code 3' })
  })

  it('an installer changed after the download is not run', async () => {
    const run = vi.fn(async () => 0)
    const { svc } = setup({ runElevated: run })
    const ready = await svc.download('vbcable')
    fs.writeFileSync(path.join(ready.readyDir as string, 'VBCABLE_Setup_x64.exe'), 'swapped')
    const s = await svc.install('vbcable')
    expect(s.error?.code).toBe('hash')
    expect(run).not.toHaveBeenCalled()
  })

  it('refuses to install before the download, and for things without an installer', async () => {
    const { svc } = setup()
    await expect(svc.install('vbcable')).rejects.toThrow(/Download it first/)
    await expect(svc.install('zapret')).rejects.toThrow(/nothing to install/)
  })

  it('starts the installer elevated with its window visible, path quoted', () => {
    const args = elevatedInstallerArgs("C:\\Users\\o'neil\\AppData\\Roaming\\game-control-center\\downloads\\vbcable\\x\\files\\VBCABLE_Setup_x64.exe")
    expect(args.join(' ')).toMatch(/-Verb RunAs -Wait -PassThru/)
    expect(args.join(' ')).not.toMatch(/WindowStyle Hidden/)
    expect(args.join(' ')).toContain("'C:\\Users\\o''neil\\")
  })
})

describe('pages', () => {
  it('opens only the manifest address', async () => {
    const { svc, opened } = setup()
    await svc.open('ollama', 'page')
    await svc.open('speech', 'page')
    await svc.open('vbcable', 'donate')
    expect(opened).toEqual(['https://ollama.com/download/windows', 'ms-settings:speech', VBCABLE_DEP.donateUrl])
    await expect(svc.open('ollama', 'donate')).rejects.toThrow(/no donate link/)
  })
})

describe('IPC schemas', () => {
  it('accept only known ids and link names', () => {
    expect(validateIpcArgs('deps:download', ['zapret'])).toEqual(['zapret'])
    expect(validateIpcArgs('deps:open', ['vbcable', 'donate'])).toEqual(['vbcable', 'donate'])
    for (const [ch, args] of [
      ['deps:download', ['latest']],
      ['deps:download', []],
      ['deps:download', ['zapret', 'extra']],
      ['deps:open', ['ollama', 'https://evil.example']],
      ['deps:open', ['ollama']],
      ['deps:install', [{ id: 'vbcable' }]],
      ['deps:status', [null]]
    ] as const) {
      expect(() => validateIpcArgs(ch, [...args])).toThrow(IpcValidationError)
    }
  })
})

describe('card logic', () => {
  it('shows the right buttons per phase', () => {
    const s = (phase: DepStatus['phase']): DepStatus => ({ ...idleStatus('zapret'), phase })
    expect(cardActions(ZAPRET_DEP, s('idle'), 'bypass')).toEqual(['download'])
    expect(cardActions(ZAPRET_DEP, s('downloading'), 'bypass')).toEqual(['cancel'])
    expect(cardActions(ZAPRET_DEP, s('failed'), 'bypass')).toEqual(['retry'])
    expect(cardActions(ZAPRET_DEP, s('ready'), 'bypass')).toEqual([])
    expect(cardActions(ZAPRET_DEP, s('ready'), 'elsewhere')).toEqual(['reviewImport'])
    expect(phaseText(ZAPRET_DEP, s('ready'), 'bypass')).toBe('deps.phase.readyZapretHere')
    expect(cardActions(DEPS.ollama, s('idle'), 'elsewhere')).toEqual(['openPage'])
    expect(cardActions(DEPS.speech, s('idle'), 'elsewhere')).toEqual(['openSettings'])
    for (const id of DEP_IDS) expect(DEPS[id].id).toBe(id)
  })

  it('formats sizes in both languages', () => {
    expect(formatSize(ZAPRET_DEP.sizeBytes, i18nFor('en'))).toBe('7.96 MB')
    expect(formatSize(ZAPRET_DEP.sizeBytes, i18nFor('tr'))).toBe('7,96 MB')
    expect(formatSize(1_950_000_000, i18nFor('tr'))).toBe('1,95 GB')
  })
})
