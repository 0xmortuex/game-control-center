/**
 * Masks what should not leave the PC in a diagnostics report: the user's name, paths under
 * the user profile, the computer name, e-mail addresses and anything token-like.
 *
 * It errs on the side of hiding too much. It cannot know every private word, so the report
 * still says "read it before you share it".
 */
import { t } from '../i18n'

export interface RedactOptions {
  userName: string
  /** The user's profile folder, e.g. C:\Users\Name. */
  homeDir: string
  computerName: string | null
}

export type Redactor = ((text: string) => string) & {
  /** What kinds of text were masked by this redactor so far (for the page to say). */
  readonly used: ReadonlySet<string>
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** One path separator as it appears in plain text, forward slashes, or JSON-escaped (two backslashes). */
const SEP = String.raw`(?:\\{1,2}|/)`

function homeRegex(homeDir: string): RegExp | null {
  const segments = homeDir.split(/[\\/]+/).filter((s) => s !== '')
  if (segments.length === 0) return null
  return new RegExp(`${segments.map(escapeRe).join(SEP)}(?![A-Za-z0-9_-])`, 'gi')
}

function wordRegex(word: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRe(word)}(?![A-Za-z0-9])`, 'gi')
}

const SHARED_PROFILES = new Set(['public', 'default', 'all users', 'default user', 'defaultuser0'])

type Replacer = (match: string, g1: string, g2: string) => string

export function createRedactor(opts: RedactOptions): Redactor {
  const used = new Set<string>()
  const home = homeRegex(opts.homeDir)
  const user = opts.userName.trim()
  const userRe = user.length >= 3 ? wordRegex(user) : null
  const computer = opts.computerName?.trim() ?? ''
  const pcRe = computer.length >= 3 ? wordRegex(computer) : null
  const otherProfile = new RegExp(`(\\bUsers${SEP})([^\\\\/\\s"'<>|:*?]+)`, 'gi')

  const fn = (input: string): string => {
    let text = input
    const mark = (kind: string, re: RegExp, replace: Replacer): void => {
      text = text.replace(re, (m: string, g1: string, g2: string) => {
        const out = replace(m, g1, g2)
        if (out !== m) used.add(kind)
        return out
      })
    }
    if (home) mark(t('doctor.redact.home'), home, () => '%USERPROFILE%')
    mark(t('doctor.redact.otherProfiles'), otherProfile, (m, prefix, name) => (SHARED_PROFILES.has(name.toLowerCase()) || name.startsWith('<') ? m : `${prefix}<user>`))
    mark(t('doctor.redact.email'), /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, () => '<email>')
    // The computer name before the user name: "FADI-PC" must not become "<user>-PC".
    if (pcRe) mark(t('doctor.redact.computer'), pcRe, () => '<pc>')
    if (userRe) mark(t('doctor.redact.user'), userRe, () => '<user>')
    mark(t('doctor.redact.bearer'), /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, (_m, scheme) => `${scheme} <secret>`)
    text = text.replace(
      /([\w-]*(?:password|passwd|pwd|secret|token|apikey|api_key|api-key))(["']?\s*[:=]\s*["']?)([^\s"',;}&<]+)/gi,
      (_m: string, key: string, sep: string) => {
        used.add(t('doctor.redact.secrets'))
        return `${key}${sep}<secret>`
      }
    )
    mark(t('doctor.redact.hex'), /\b[0-9a-fA-F]{32,}\b/g, () => '<redacted>')
    mark(t('doctor.redact.encoded'), /[A-Za-z0-9+/_-]{32,}={0,2}/g, (m) => (/\d/.test(m) && /[a-z]/.test(m) && /[A-Z]/.test(m) ? '<redacted>' : m))
    return text
  }
  return Object.assign(fn, { used })
}
