/**
 * winws argument handling. Used by the app (to validate profiles the owner
 * edits) and by the elevated helper (to re-validate before it starts winws).
 * Only options on the allow-list pass; options that take a file must point
 * inside the Zapret folder. Anything else throws.
 */
import path from 'node:path'

export class WinwsArgError extends Error {
  override name = 'WinwsArgError'
}

/** Options that take no value. */
const FLAG_OPTIONS = new Set(['new', 'skip', 'debug', 'dpi-desync-any-protocol', 'dpi-desync-skip-nosni', 'ctrack-disable', 'ipcache-hostname'])

/** Options whose value is a file inside the Zapret folder. */
const PATH_OPTIONS = new Set(['hostlist', 'hostlist-exclude', 'hostlist-auto', 'ipset', 'ipset-exclude'])

/** Options whose value is either a file inside the Zapret folder or a hex blob (0x...). */
const PATH_OR_HEX_OPTIONS = new Set([
  'dpi-desync-fake-tls',
  'dpi-desync-fake-http',
  'dpi-desync-fake-quic',
  'dpi-desync-fake-unknown',
  'dpi-desync-fake-unknown-udp',
  'dpi-desync-fake-syndata',
  'dpi-desync-fake-dht',
  'dpi-desync-fake-discord',
  'dpi-desync-fake-stun',
  'dpi-desync-fake-wireguard',
  'dpi-desync-split-seqovl-pattern',
  'dpi-desync-fakedsplit-pattern',
  'dpi-desync-udplen-pattern'
])

/** Options with a plain value (ports, modes, numbers, domain lists). */
const VALUE_OPTIONS = new Set([
  'wf-tcp',
  'wf-udp',
  'wf-l3',
  'filter-tcp',
  'filter-udp',
  'filter-l3',
  'filter-l7',
  'debug',
  'hostlist-domains',
  'hostlist-exclude-domains',
  'hostlist-auto-fail-threshold',
  'hostlist-auto-fail-time',
  'hostlist-auto-retrans-threshold',
  'ipset-ip',
  'ipset-exclude-ip',
  'wssize',
  'wssize-cutoff',
  'wssize-forced-cutoff',
  'ctrack-timeouts',
  'ctrack-disable',
  'ipcache-lifetime',
  'ipcache-hostname',
  'dpi-desync',
  'dpi-desync-ttl',
  'dpi-desync-ttl6',
  'dpi-desync-autottl',
  'dpi-desync-autottl6',
  'dpi-desync-fooling',
  'dpi-desync-repeats',
  'dpi-desync-split-pos',
  'dpi-desync-split-seqovl',
  'dpi-desync-cutoff',
  'dpi-desync-start',
  'dpi-desync-badseq-increment',
  'dpi-desync-badack-increment',
  'dpi-desync-ts-increment',
  'dpi-desync-udplen-increment',
  'dpi-desync-ipfrag-pos-tcp',
  'dpi-desync-ipfrag-pos-udp',
  'dpi-desync-fake-tls-mod',
  'dpi-desync-fake-tcp-mod',
  'dpi-desync-fakedsplit-mod',
  'dpi-desync-hostfakesplit-mod',
  'dpi-desync-hostfakesplit-midhost',
  'dpi-desync-tcp-flags-set',
  'dpi-desync-tcp-flags-unset',
  'dup',
  'dup-cutoff',
  'dup-start',
  'dup-fooling',
  'dup-ttl',
  'dup-ttl6',
  'dup-autottl',
  'dup-autottl6',
  'dup-replace',
  'orig-ttl',
  'orig-ttl6',
  'orig-autottl',
  'orig-autottl6',
  'orig-mod-start',
  'orig-mod-cutoff'
])

const SAFE_VALUE = /^[A-Za-z0-9_.,:+\-~!]{1,200}$/
const HEX_VALUE = /^0x[0-9a-fA-F]{2,4000}$/
const OPTION_RE = /^--([a-z0-9-]+)(?:=(.*))?$/s

export function winwsBinDir(zapretDir: string): string {
  return path.join(zapretDir, 'binaries', 'windows-x86_64')
}

export function winwsExePath(zapretDir: string): string {
  return path.join(winwsBinDir(zapretDir), 'winws.exe')
}

function resolveInside(zapretDir: string, value: string, option: string): string {
  if (value.length === 0 || value.length > 260 || /["<>|*?\r\n]/.test(value)) {
    throw new WinwsArgError(`--${option}: "${value}" is not a valid file name`)
  }
  const root = path.resolve(zapretDir)
  const resolved = path.resolve(winwsBinDir(root), value)
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep
  if (!resolved.toLowerCase().startsWith(rootWithSep.toLowerCase())) {
    throw new WinwsArgError(`--${option}: "${value}" is outside the Zapret folder (${root})`)
  }
  return resolved
}

/**
 * Validate winws arguments. Returns the arguments with file values made
 * absolute (inside the Zapret folder). Throws WinwsArgError on the first
 * problem, naming the argument.
 */
export function validateWinwsArgs(args: readonly string[], zapretDir: string): string[] {
  if (args.length === 0) throw new WinwsArgError('a profile needs at least one winws argument')
  if (args.length > 60) throw new WinwsArgError('too many winws arguments (max 60)')
  return args.map((arg) => {
    const m = OPTION_RE.exec(arg)
    if (!m) throw new WinwsArgError(`"${arg}" is not a --option`)
    const option = m[1] as string
    const value = m[2]
    if (value === undefined) {
      if (!FLAG_OPTIONS.has(option)) {
        throw new WinwsArgError(`--${option} is not an allowed winws flag (or it needs a value)`)
      }
      return arg
    }
    if (PATH_OPTIONS.has(option)) {
      return `--${option}=${resolveInside(zapretDir, value, option)}`
    }
    if (PATH_OR_HEX_OPTIONS.has(option)) {
      if (HEX_VALUE.test(value)) return arg
      return `--${option}=${resolveInside(zapretDir, value, option)}`
    }
    if (VALUE_OPTIONS.has(option)) {
      if (!SAFE_VALUE.test(value)) throw new WinwsArgError(`--${option}: value "${value}" has characters that are not allowed`)
      return arg
    }
    throw new WinwsArgError(`--${option} is not on the allowed winws option list`)
  })
}

export interface WinwsCommand {
  exe: string
  cwd: string
  args: string[]
}

export function buildWinwsCommand(zapretDir: string, args: readonly string[]): WinwsCommand {
  return {
    exe: winwsExePath(zapretDir),
    cwd: winwsBinDir(zapretDir),
    args: validateWinwsArgs(args, zapretDir)
  }
}

/** Split a command line into tokens, honouring double quotes (quotes are removed). */
export function tokenizeCommandLine(line: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inQuotes = false
  let hasToken = false
  for (const ch of line) {
    if (ch === '"') {
      inQuotes = !inQuotes
      hasToken = true
    } else if (!inQuotes && /\s/.test(ch)) {
      if (hasToken) tokens.push(current)
      current = ''
      hasToken = false
    } else {
      current += ch
      hasToken = true
    }
  }
  if (inQuotes) throw new WinwsArgError('unbalanced quotes in command line')
  if (hasToken) tokens.push(current)
  return tokens
}

/**
 * Pull the winws arguments out of a .bat preset such as the owner's
 * roblox.bat. Handles ^ line continuations, quotes and %CD% (the batch file
 * switches into the winws folder first, so %CD%\x becomes the relative "x").
 */
export function parseBatPreset(batText: string): string[] {
  const joined = batText.replace(/\^\r?\n/g, ' ')
  const line = joined.split(/\r?\n/).find((l) => /(^|[\s"\\])winws\.exe(\s|"|$)/i.test(l) && !/^\s*(rem|::)/i.test(l) && !/tasklist/i.test(l))
  if (!line) throw new WinwsArgError('no winws.exe command found in the .bat file')
  const tokens = tokenizeCommandLine(line)
  const exeIndex = tokens.findIndex((t) => /(^|\\)winws\.exe$/i.test(t))
  if (exeIndex < 0) throw new WinwsArgError('no winws.exe command found in the .bat file')
  return tokens.slice(exeIndex + 1).map((t) => {
    const replaced = t.replace(/%CD%[\\/]/gi, '')
    if (/%[A-Za-z0-9_~]+%?/.test(replaced)) {
      throw new WinwsArgError(`"${t}" uses a batch variable this parser cannot resolve`)
    }
    return replaced
  })
}

export const ROBLOX_PRESET_ARGS: readonly string[] = [
  '--wf-tcp=443',
  '--filter-tcp=443',
  '--hostlist=list.txt',
  '--dpi-desync=fake,split2',
  '--dpi-desync-split-pos=2',
  '--dpi-desync-split-seqovl=1',
  '--dpi-desync-fooling=md5sig',
  '--dpi-desync-repeats=6'
]

export const DISCORD_PRESET_ARGS: readonly string[] = [
  '--wf-tcp=443',
  '--filter-tcp=443',
  '--hostlist=list.txt',
  '--dpi-desync=fake,split2',
  '--dpi-desync-split-pos=2',
  '--dpi-desync-split-seqovl=1',
  '--dpi-desync-fooling=md5sig'
]

/** Hostlist files a profile refers to (relative values as stored). */
export function hostlistsOf(args: readonly string[]): string[] {
  return args
    .map((a) => OPTION_RE.exec(a))
    .filter((m): m is RegExpExecArray => m !== null && PATH_OPTIONS.has(m[1] as string) && m[2] !== undefined)
    .map((m) => m[2] as string)
}
