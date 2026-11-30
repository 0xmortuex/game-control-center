/** Parsing of the helper's command line (set once in the scheduled task by setup). */
import path from 'node:path'

export interface HelperArgs {
  dataDir: string
  /** The pinned Zapret folder and winws.exe hash; both null when the helper was set up without Zapret. */
  zapretDir: string | null
  winwsSha256: string | null
}

export function parseHelperArgs(argv: readonly string[]): HelperArgs {
  const find = (name: string): string | null => {
    const prefix = `--${name}=`
    const hit = argv.filter((a) => a.startsWith(prefix))
    if (hit.length > 1) throw new Error(`helper needs exactly one ${prefix}... argument`)
    return hit.length === 1 ? (hit[0] as string).slice(prefix.length) : null
  }
  const dataDir = find('data-dir')
  if (dataDir === null) throw new Error('helper needs exactly one --data-dir=... argument')
  const zapretDir = find('zapret-dir')
  const winwsSha256 = find('winws-sha256')?.toLowerCase() ?? null
  if (!path.isAbsolute(dataDir)) throw new Error('--data-dir must be an absolute path')
  if ((zapretDir === null) !== (winwsSha256 === null)) throw new Error('helper needs --zapret-dir=... and --winws-sha256=... together, or neither')
  if (zapretDir !== null && !path.isAbsolute(zapretDir)) throw new Error('--zapret-dir must be an absolute path')
  if (winwsSha256 !== null && !/^[0-9a-f]{64}$/.test(winwsSha256)) throw new Error('--winws-sha256 must be 64 hex characters')
  return { dataDir, zapretDir, winwsSha256 }
}

/** `whoami /groups /fo csv /nh` lists S-1-16-12288 (High Mandatory Level) when elevated. */
export function isElevatedFromWhoami(csv: string): boolean {
  return /S-1-16-12288|S-1-16-16384/.test(csv)
}
