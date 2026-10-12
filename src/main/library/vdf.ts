/**
 * Reader for Valve's text KeyValues format (VDF / ACF), as used by Steam's
 * libraryfolders.vdf and appmanifest_*.acf. Read-only: nothing writes these.
 *
 *   "AppState"
 *   {
 *       "appid"      "730"
 *       "installdir" "Counter-Strike Global Offensive"
 *   }
 *
 * Supports quoted strings with the escapes Steam writes (\\ \" \n \t), bare
 * words, nested blocks and // comments. Malformed input raises VdfParseError
 * with the position, so a broken file is reported and never half-read.
 */

export interface VdfObject {
  [key: string]: VdfValue
}
export type VdfValue = string | VdfObject

export class VdfParseError extends Error {
  override name = 'VdfParseError'
  constructor(
    message: string,
    readonly position: number
  ) {
    super(`${message} (at character ${position})`)
  }
}

function newObject(): VdfObject {
  return Object.create(null) as VdfObject
}

export function parseVdf(text: string): VdfObject {
  let i = 0
  const n = text.length

  const skipSpace = (): void => {
    for (;;) {
      while (i < n && /\s/.test(text[i] as string)) i++
      if (text[i] === '/' && text[i + 1] === '/') {
        while (i < n && text[i] !== '\n') i++
      } else if (text.charCodeAt(i) === 0xfeff) {
        i++
      } else {
        return
      }
    }
  }

  const readString = (): string => {
    const start = i
    i++ // opening quote
    let out = ''
    while (i < n) {
      const ch = text[i] as string
      if (ch === '"') {
        i++
        return out
      }
      if (ch === '\\') {
        const next = text[i + 1]
        if (next === undefined) break
        out += next === 'n' ? '\n' : next === 't' ? '\t' : next // \\ and \" and anything else: the character itself
        i += 2
        continue
      }
      out += ch
      i++
    }
    throw new VdfParseError('unterminated string', start)
  }

  const readBare = (): string => {
    const start = i
    while (i < n && !/[\s{}"]/.test(text[i] as string)) i++
    return text.slice(start, i)
  }

  const readBlockBody = (closing: boolean): VdfObject => {
    const obj = newObject()
    for (;;) {
      skipSpace()
      if (i >= n) {
        if (closing) throw new VdfParseError('missing closing brace', i)
        return obj
      }
      const ch = text[i] as string
      if (ch === '}') {
        if (!closing) throw new VdfParseError('unexpected closing brace', i)
        i++
        return obj
      }
      if (ch === '{') throw new VdfParseError('a block needs a name before the brace', i)
      const key = ch === '"' ? readString() : readBare()
      skipSpace()
      if (i >= n) throw new VdfParseError(`key "${key}" has no value`, i)
      const v = text[i] as string
      if (v === '{') {
        i++
        obj[key] = readBlockBody(true)
      } else if (v === '}') {
        throw new VdfParseError(`key "${key}" has no value`, i)
      } else {
        obj[key] = v === '"' ? readString() : readBare()
      }
    }
  }

  const root = readBlockBody(false)
  return root
}

/** Case-insensitive property lookup (Steam is not consistent: "appid" vs "AppID"). */
export function vdfGet(obj: VdfObject, key: string): VdfValue | undefined {
  const lower = key.toLowerCase()
  for (const k of Object.keys(obj)) if (k.toLowerCase() === lower) return obj[k]
  return undefined
}

export function vdfString(obj: VdfObject, key: string): string | undefined {
  const v = vdfGet(obj, key)
  return typeof v === 'string' ? v : undefined
}

export function vdfObject(obj: VdfObject, key: string): VdfObject | undefined {
  const v = vdfGet(obj, key)
  return typeof v === 'object' ? v : undefined
}

// ---- Steam specifics ---------------------------------------------------------------

/**
 * Library folder paths from libraryfolders.vdf. Understands the current format
 * ("0" { "path" "D:\\SteamLibrary" ... }) and the old one ("1" "D:\\SteamLibrary").
 */
export function parseLibraryFolders(text: string): string[] {
  const root = parseVdf(text)
  const folders = vdfObject(root, 'libraryfolders')
  if (!folders) throw new VdfParseError('no "libraryfolders" block', 0)
  const paths: string[] = []
  for (const [key, value] of Object.entries(folders)) {
    if (!/^\d+$/.test(key)) continue
    if (typeof value === 'string') {
      paths.push(value)
    } else {
      const p = vdfString(value, 'path')
      if (p) paths.push(p)
    }
  }
  return paths
}

export interface SteamAppManifest {
  appId: number
  name: string
  installDir: string
  /** StateFlags as Steam wrote it (4 = fully installed). null when absent. */
  stateFlags: number | null
}

/** One appmanifest_*.acf. A manifest without a numeric appid or an installdir is an error. */
export function parseAppManifest(text: string): SteamAppManifest {
  const state = vdfObject(parseVdf(text), 'AppState')
  if (!state) throw new VdfParseError('no "AppState" block', 0)
  const appIdText = vdfString(state, 'appid')
  const appId = appIdText !== undefined && /^\d+$/.test(appIdText) ? Number(appIdText) : NaN
  if (!Number.isSafeInteger(appId) || appId <= 0) throw new VdfParseError('"appid" is missing or not a number', 0)
  const installDir = vdfString(state, 'installdir')
  if (installDir === undefined || installDir === '') throw new VdfParseError('"installdir" is missing', 0)
  const flags = vdfString(state, 'StateFlags')
  return {
    appId,
    name: vdfString(state, 'name') ?? installDir,
    installDir,
    stateFlags: flags !== undefined && /^\d+$/.test(flags) ? Number(flags) : null
  }
}
