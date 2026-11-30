/**
 * Things a feature needs that do not come with the app, and how the app offers to get each one.
 *
 * Downloads are PINNED: one fixed URL, one exact size and one SHA-256 per file, written here by hand
 * after downloading the file once and checking it. Nothing follows a "latest" link at run time; a newer
 * upstream release needs an app update that changes these constants. Types and constants only (no zod,
 * no Node), so the renderer can import it.
 */
import type { MessageKey } from './i18n'

/** The catalog keys a manifest entry names (all in the "deps" area, none with placeholders). */
export type DepTextKey = Extract<`deps.${'zapret' | 'vbcable' | 'ollama' | 'speech'}.${'why' | 'licence' | 'warning'}`, MessageKey>

export const DEP_IDS = ['zapret', 'vbcable', 'ollama', 'speech'] as const
export type DepId = (typeof DEP_IDS)[number]

/** download: the app downloads, verifies and unpacks it; open-page: a button opens the official page; open-settings: a button opens a Windows Settings page. */
export type DepKind = 'download' | 'open-page' | 'open-settings'

/** The links a dependency card may open. The renderer only names one of these; the address comes from the manifest. */
export const DEP_LINKS = ['page', 'homepage', 'donate'] as const
export type DepLink = (typeof DEP_LINKS)[number]

/** A file inside the archive whose hash is pinned too (checked after unpacking, before anything uses it). */
export interface PinnedInnerFile {
  /** Path inside the archive, forward slashes. */
  path: string
  sha256: string
}

interface DepBase {
  id: DepId
  kind: DepKind
  /** Proper name, not translated. */
  name: string
  /** What the feature is and why it is needed. */
  whyKey: DepTextKey
  /** Licence / attribution sentence shown on the card. */
  licenceKey: DepTextKey
  /** Shown in a warning box when set. */
  warningKey: DepTextKey | null
  /** Official project page (https). */
  homepage: string
}

export interface DownloadDep extends DepBase {
  kind: 'download'
  version: string
  url: string
  sha256: string
  sizeBytes: number
  /** Name the downloaded archive is saved as. */
  fileName: string
  /** Archive members to unpack (tar.exe patterns); empty = everything. */
  extract: readonly string[]
  /** Files that must exist after unpacking, with their pinned hashes. */
  innerFiles: readonly PinnedInnerFile[]
  /** Folder inside the unpacked tree that is handed on (to the Zapret import, or the installer's folder). */
  readyPath: string
  /** The installer to run (vbcable): a path inside the archive, also listed in innerFiles. */
  installer: string | null
  needsAdmin: boolean
  needsReboot: boolean
  donateUrl: string | null
}

export interface PageDep extends DepBase {
  kind: 'open-page' | 'open-settings'
  /** https:// page or ms-settings: address the button opens. */
  url: string
  /** Size of what the person will download there, when known (shown as "about ..."). */
  approxBytes: number | null
  needsAdmin: boolean
  needsReboot: boolean
}

export type Dep = DownloadDep | PageDep

const ZAPRET_VERSION = '72.13'
const ZAPRET_BIN = `zapret-v${ZAPRET_VERSION}/binaries/windows-x86_64`

/**
 * Pinned 2026-12-01. Zip: GitHub release v72.13 of bol-van/zapret; its SHA-256 equals the digest GitHub
 * publishes for the asset. Inner files: the release's own sha256sum.txt (and re-hashed after unpacking).
 */
export const ZAPRET_DEP: DownloadDep = {
  id: 'zapret',
  kind: 'download',
  name: 'Zapret',
  version: ZAPRET_VERSION,
  url: `https://github.com/bol-van/zapret/releases/download/v${ZAPRET_VERSION}/zapret-v${ZAPRET_VERSION}.zip`,
  sha256: 'c493e33a0dc4eba23a8686efdaba55f59755ad6ade3564aebd9d13f4c65e2e0c',
  sizeBytes: 7959200,
  fileName: `zapret-v${ZAPRET_VERSION}.zip`,
  extract: [`${ZAPRET_BIN}/*`],
  innerFiles: [
    { path: `${ZAPRET_BIN}/winws.exe`, sha256: 'a14bff1df6234ea555d2e0c61b589f0707c0b12d6c9b7eeccda76012154996e8' },
    { path: `${ZAPRET_BIN}/WinDivert.dll`, sha256: 'c1e060ee19444a259b2162f8af0f3fe8c4428a1c6f694dce20de194ac8d7d9a2' },
    { path: `${ZAPRET_BIN}/WinDivert64.sys`, sha256: '8da085332782708d8767bcace5327a6ec7283c17cfb85e40b03cd2323a90ddc2' },
    { path: `${ZAPRET_BIN}/cygwin1.dll`, sha256: '103104a52e5293ce418944725df19e2bf81ad9269b9a120d71d39028e821499b' }
  ],
  readyPath: `zapret-v${ZAPRET_VERSION}`,
  installer: null,
  needsAdmin: false,
  needsReboot: false,
  donateUrl: null,
  whyKey: 'deps.zapret.why',
  licenceKey: 'deps.zapret.licence',
  warningKey: 'deps.zapret.warning',
  homepage: 'https://github.com/bol-van/zapret'
}

/**
 * Pinned 2026-12-01. VB-Audio publishes no checksum: the hash is the one of the file downloaded once from
 * the URL below. VB-CABLE is donationware: copying the package AS IS is allowed when its origin
 * (vb-cable.com) is named and the donation request is passed on (readme.txt in the package).
 */
export const VBCABLE_DEP: DownloadDep = {
  id: 'vbcable',
  kind: 'download',
  name: 'VB-Audio Virtual Cable',
  version: 'Driver Pack 46',
  url: 'https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip',
  sha256: 'bc44e8974191a5a2427d6c979e2dab08dbb09925f3f435dfa2f0ba3e45b6eb90',
  sizeBytes: 1324680,
  fileName: 'VBCABLE_Driver_Pack46.zip',
  extract: [],
  innerFiles: [{ path: 'VBCABLE_Setup_x64.exe', sha256: '734c35dfa6d98f48782a451633ceb471166ec70d60482fd89a1123d0ee3c4f41' }],
  readyPath: '',
  installer: 'VBCABLE_Setup_x64.exe',
  needsAdmin: true,
  needsReboot: true,
  donateUrl: 'https://shop.vb-audio.com/en/win-apps/11-vb-cable.html',
  whyKey: 'deps.vbcable.why',
  licenceKey: 'deps.vbcable.licence',
  warningKey: null,
  homepage: 'https://vb-cable.com'
}

export const OLLAMA_DEP: PageDep = {
  id: 'ollama',
  kind: 'open-page',
  name: 'Ollama',
  url: 'https://ollama.com/download/windows',
  approxBytes: 1_950_000_000,
  needsAdmin: false,
  needsReboot: false,
  whyKey: 'deps.ollama.why',
  licenceKey: 'deps.ollama.licence',
  warningKey: null,
  homepage: 'https://ollama.com'
}

export const SPEECH_DEP: PageDep = {
  id: 'speech',
  kind: 'open-settings',
  name: 'Windows speech recognition',
  url: 'ms-settings:speech',
  approxBytes: null,
  needsAdmin: false,
  needsReboot: false,
  whyKey: 'deps.speech.why',
  licenceKey: 'deps.speech.licence',
  warningKey: null,
  homepage: 'ms-settings:speech'
}

export const DEPS: Readonly<Record<DepId, Dep>> = { zapret: ZAPRET_DEP, vbcable: VBCABLE_DEP, ollama: OLLAMA_DEP, speech: SPEECH_DEP }

/** The one address a card's link opens, or null when that dependency has no such link. */
export function depLinkUrl(dep: Dep, link: DepLink): string | null {
  if (link === 'homepage') return dep.homepage
  if (link === 'page') return dep.kind === 'download' ? dep.homepage : dep.url
  return dep.kind === 'download' ? dep.donateUrl : null
}

/** Starter hostlist written next to a downloaded winws when the release has none: the default Discord profile reads list.txt. */
export const STARTER_HOSTLIST_NAME = 'list.txt'
export const STARTER_HOSTLIST_HOSTS = [
  'discord.com',
  'discord.gg',
  'discord.media',
  'discordapp.com',
  'discordapp.net',
  'discordcdn.com',
  'discord.dev',
  'discord.gift',
  'discordstatus.com'
] as const

// ---- state shown on a card ------------------------------------------------------------------------------------------

export type DepPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  /** Unpacked and verified: zapret goes to the import screen, vbcable waits for "Run installer". */
  | 'ready'
  | 'installing'
  | 'reboot-needed'
  | 'installed'
  | 'failed'

/** Why something failed; the card shows the translated text for the code and `detail` (technical, untranslated) below it. */
export const DEP_ERROR_CODES = [
  'offline',
  'proxy',
  'network',
  'http',
  'size',
  'hash',
  'extract',
  'quarantined',
  'cancelled',
  'disk',
  'install-cancelled',
  'install-failed',
  'still-missing'
] as const
export type DepErrorCode = (typeof DEP_ERROR_CODES)[number]

export interface DepError {
  code: DepErrorCode
  detail: string
}

export interface DepStatus {
  id: DepId
  phase: DepPhase
  receivedBytes: number
  totalBytes: number
  error: DepError | null
  /** The unpacked, verified folder handed on (zapret: the folder to import from). */
  readyDir: string | null
}

export function idleStatus(id: DepId): DepStatus {
  return { id, phase: 'idle', receivedBytes: 0, totalBytes: 0, error: null, readyDir: null }
}

/** True while a download, unpack or install is going on (no second one may start). */
export function depBusy(s: DepStatus): boolean {
  return s.phase === 'downloading' || s.phase === 'verifying' || s.phase === 'extracting' || s.phase === 'installing'
}
