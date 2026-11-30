/**
 * Soundpad remote-control interface: the command strings, the reply parsing and the types the
 * page shows. Pure, so it is tested against a fake pipe server and never against the real app.
 *
 * Facts relied on (Leppsoft's official Java client SoundpadRemoteControl.java, remote control 1.1.2,
 * https://www.leppsoft.com/soundpad/files/rc/SoundpadRemoteControl.java and
 * https://www.leppsoft.com/soundpad/rc):
 *  - named pipe \\.\pipe\sp_remote_control; a request is the raw command text written to it, the
 *    reply is read back (UTF-8). Replies start with "R-<http status>", e.g. "R-200" for OK;
 *  - GetSoundlist() / GetCategories(withSounds, withIcons) return XML (element names Soundlist,
 *    Sound, Categories, Category as the third-party soundpad.js library parses them);
 *  - indexes in the sound list start with 1 and are the "All sounds" numbering used by DoPlaySound;
 *  - volume is 0..100.
 */
import { z } from 'zod'
import type { Translate } from './i18n'

export const SOUNDPAD_PIPE = '\\\\.\\pipe\\sp_remote_control'
/** The remote-control version the official client was written against. */
export const SOUNDPAD_RC_VERSION = '1.1.2'

export interface SoundpadSound {
  /** Position in "All sounds" (starts at 1): what DoPlaySound takes. */
  index: number
  title: string
  artist: string
  /** As Soundpad reports it (text), e.g. "00:03". */
  duration: string
  url: string
}

export interface SoundpadCategory {
  index: number
  name: string
  hidden: boolean
  parentIndex: number | null
  /** The sounds listed in this category (empty when Soundpad did not include them). */
  sounds: SoundpadSound[]
}

export type SoundpadPlayStatus = 'STOPPED' | 'PLAYING' | 'PAUSED' | 'SEEKING'

export type SoundpadConnection =
  | 'safe-mode'
  | 'not-installed'
  | 'not-running'
  | 'pipe-missing'
  | 'access-denied'
  | 'busy'
  | 'error'
  | 'connected'

export interface SoundpadState {
  connection: SoundpadConnection
  /** One plain-words line for the status badge. */
  message: string
  /** Numbered steps to fix what is wrong (empty when connected). */
  steps: string[]
  /** Soundpad.exe found on this PC (the one "Open Soundpad" starts), or null. */
  exePath: string | null
  version: string | null
  rcVersion: string | null
  trial: boolean | null
  playStatus: SoundpadPlayStatus | null
  volume: number | null
  muted: boolean | null
  sounds: SoundpadSound[]
  categories: SoundpadCategory[]
  /** Queries that failed while the connection itself worked. Never hidden. */
  warnings: string[]
}

export function emptySoundpadState(over: Partial<SoundpadState> & Pick<SoundpadState, 'connection' | 'message'>): SoundpadState {
  return {
    steps: [],
    exePath: null,
    version: null,
    rcVersion: null,
    trial: null,
    playStatus: null,
    volume: null,
    muted: null,
    sounds: [],
    categories: [],
    warnings: [],
    ...over
  }
}

// ---- commands --------------------------------------------------------------------------

const int = (n: number): string => {
  if (!Number.isInteger(n)) throw new Error(`Soundpad command argument must be a whole number (got ${n})`)
  return String(n)
}

export const spCommand = {
  alive: (): string => 'IsAlive()',
  version: (): string => 'GetVersion()',
  rcVersion: (): string => 'GetRemoteControlVersion()',
  isTrial: (): string => 'IsTrial()',
  playStatus: (): string => 'GetPlayStatus()',
  volume: (): string => 'GetVolume()',
  isMuted: (): string => 'IsMuted()',
  soundlist: (): string => 'GetSoundlist()',
  categories: (withSounds: boolean, withIcons: boolean): string => `GetCategories(${withSounds}, ${withIcons})`,
  playSound: (index: number, speakers?: boolean, mic?: boolean): string =>
    speakers === undefined || mic === undefined ? `DoPlaySound(${int(index)})` : `DoPlaySound(${int(index)}, ${speakers}, ${mic})`,
  playSoundFromCategory: (categoryIndex: number, soundIndex: number, speakers: boolean, mic: boolean): string =>
    `DoPlaySoundFromCategory(${int(categoryIndex)}, ${int(soundIndex)}, ${speakers}, ${mic})`,
  playRandomSound: (speakers: boolean, mic: boolean): string => `DoPlayRandomSound(${speakers}, ${mic})`,
  playRandomSoundFromCategory: (categoryIndex: number, speakers: boolean, mic: boolean): string =>
    `DoPlayRandomSoundFromCategory(${int(categoryIndex)}, ${speakers}, ${mic})`,
  playNext: (): string => 'DoPlayNextSound()',
  playPrevious: (): string => 'DoPlayPreviousSound()',
  stop: (): string => 'DoStopSound()',
  togglePause: (): string => 'DoTogglePause()',
  setVolume: (volume: number): string => {
    if (!Number.isInteger(volume) || volume < 0 || volume > 100) throw new Error(`Soundpad volume must be a whole number from 0 to 100 (got ${volume})`)
    return `SetVolume(${volume})`
  },
  toggleMute: (): string => 'DoToggleMute()'
}

/** What the page may ask the bridge to do. */
export const soundpadCommandSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('refresh') }).strict(),
  z.object({ op: z.literal('play'), index: z.number().int().min(1).max(1000000), speakers: z.boolean(), mic: z.boolean() }).strict(),
  z
    .object({ op: z.literal('playRandom'), categoryIndex: z.number().int().min(0).max(1000000).nullable(), speakers: z.boolean(), mic: z.boolean() })
    .strict(),
  z.object({ op: z.literal('stop') }).strict(),
  z.object({ op: z.literal('togglePause') }).strict(),
  z.object({ op: z.literal('next') }).strict(),
  z.object({ op: z.literal('previous') }).strict(),
  z.object({ op: z.literal('setVolume'), volume: z.number().int().min(0).max(100) }).strict(),
  z.object({ op: z.literal('toggleMute') }).strict()
])
export type SoundpadCommand = z.infer<typeof soundpadCommandSchema>

// ---- replies ---------------------------------------------------------------------------

/** "R-200" (optionally followed by text) is success. */
export function isSuccessReply(reply: string): boolean {
  return reply.startsWith('R-200')
}

/** A reply that is an error code ("R-404 ..."), as text for messages; null when it is not one. */
export function errorOfReply(reply: string, t: Translate): string | null {
  const m = /^R-(\d{3})\b\s*(.*)$/s.exec(reply.trim())
  if (!m || m[1] === '200') return null
  const code = m[1] ?? ''
  const text = (m[2] ?? '').trim()
  return text ? t('sounds.sp.answeredText', { code, text }) : t('sounds.sp.answered', { code })
}

export function parseNumberReply(reply: string): number | null {
  const t = reply.trim()
  if (!/^-?\d+$/.test(t)) return null
  return Number(t)
}

export function parsePlayStatus(reply: string): SoundpadPlayStatus | null {
  const t = reply.trim().toUpperCase()
  return t === 'STOPPED' || t === 'PLAYING' || t === 'PAUSED' || t === 'SEEKING' ? t : null
}

// ---- tiny XML reader (the replies are flat attribute lists; no dependency needed) -------

interface XmlNode {
  name: string
  attrs: Record<string, string>
  children: XmlNode[]
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x')) return String.fromCodePoint(parseInt(body.slice(2), 16))
    if (body.startsWith('#')) return String.fromCodePoint(parseInt(body.slice(1), 10))
    return ENTITIES[body] ?? whole
  })
}

function parseAttrs(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of text.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[m[1] ?? ''] = decodeEntities(m[2] ?? m[3] ?? '')
  }
  return out
}

/** Parse a reply into a tree. Raises when the text is not well-formed enough to trust. */
export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: '#root', attrs: {}, children: [] }
  const stack: XmlNode[] = [root]
  const tag = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w:.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g
  for (const m of xml.matchAll(tag)) {
    if (m[2] === undefined) continue
    const closing = m[1] === '/'
    const selfClosing = m[4] === '/'
    const top = stack[stack.length - 1] as XmlNode
    if (closing) {
      if (top.name !== m[2]) throw new Error(`Soundpad's XML reply is not well-formed: </${m[2]}> closes <${top.name}>`)
      stack.pop()
      continue
    }
    const node: XmlNode = { name: m[2], attrs: parseAttrs(m[3] ?? ''), children: [] }
    top.children.push(node)
    if (!selfClosing) stack.push(node)
  }
  if (stack.length !== 1) throw new Error(`Soundpad's XML reply ended inside <${(stack[stack.length - 1] as XmlNode).name}>`)
  const first = root.children[0]
  if (!first) throw new Error("Soundpad's reply contains no XML element")
  return first
}

function soundFrom(n: XmlNode): SoundpadSound | null {
  const index = Number(n.attrs['index'])
  if (!Number.isInteger(index)) return null
  return {
    index,
    title: n.attrs['title'] ?? '',
    artist: n.attrs['artist'] ?? '',
    duration: n.attrs['duration'] ?? '',
    url: n.attrs['url'] ?? ''
  }
}

export function parseSoundlist(xml: string): SoundpadSound[] {
  const root = parseXml(xml)
  if (root.name !== 'Soundlist') throw new Error(`Expected a <Soundlist> reply from Soundpad, got <${root.name}>`)
  const out: SoundpadSound[] = []
  for (const c of root.children) {
    if (c.name !== 'Sound') continue
    const s = soundFrom(c)
    if (s) out.push(s)
  }
  return out
}

export function parseCategories(xml: string): SoundpadCategory[] {
  const root = parseXml(xml)
  if (root.name !== 'Categories') throw new Error(`Expected a <Categories> reply from Soundpad, got <${root.name}>`)
  const out: SoundpadCategory[] = []
  const walk = (n: XmlNode, parent: number | null): void => {
    for (const c of n.children) {
      if (c.name !== 'Category') continue
      const index = Number(c.attrs['index'])
      if (!Number.isInteger(index)) continue
      const sounds: SoundpadSound[] = []
      for (const s of c.children) {
        if (s.name !== 'Sound') continue
        const parsed = soundFrom(s)
        if (parsed) sounds.push(parsed)
      }
      out.push({ index, name: c.attrs['name'] ?? '', hidden: (c.attrs['hidden'] ?? '').toLowerCase() === 'true', parentIndex: parent, sounds })
      walk(c, index)
    }
  }
  walk(root, null)
  return out
}

/** True when `reply` is complete XML for one of the roots we read (so no more data is awaited). */
export function isCompleteXmlReply(reply: string): boolean {
  const t = reply.trimEnd()
  return t.endsWith('</Soundlist>') || t.endsWith('</Categories>') || /^<\?xml[^>]*\?>\s*<Soundlist[^>]*\/>$/.test(t) || /<Soundlist[^>]*\/>$/.test(t) || /<Categories[^>]*\/>$/.test(t)
}
