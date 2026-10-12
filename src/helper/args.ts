/** Parsing of the helper's command line (set once in the scheduled task by setup). */
import path from 'node:path'

export interface HelperArgs {
  dataDir: string
  zapretDir: string
  winwsSha256: string
}

export function parseHelperArgs(argv: readonly string[]): HelperArgs {
  const get = (name: string): string => {
    const prefix = `--${name}=`
    const hit = argv.filter((a) => a.startsWith(prefix))
    if (hit.length !== 1) throw new Error(`helper needs exactly one ${prefix}... argument`)
    return (hit[0] as string).slice(prefix.length)
  }
  const dataDir = get('data-dir')
  const zapretDir = get('zapret-dir')
  const winwsSha256 = get('winws-sha256').toLowerCase()
  if (!path.isAbsolute(dataDir)) throw new Error('--data-dir must be an absolute path')
  if (!path.isAbsolute(zapretDir)) throw new Error('--zapret-dir must be an absolute path')
  if (!/^[0-9a-f]{64}$/.test(winwsSha256)) throw new Error('--winws-sha256 must be 64 hex characters')
  return { dataDir, zapretDir, winwsSha256 }
}

/** `whoami /groups /fo csv /nh` lists S-1-16-12288 (High Mandatory Level) when elevated. */
export function isElevatedFromWhoami(csv: string): boolean {
  return /S-1-16-12288|S-1-16-16384/.test(csv)
}
