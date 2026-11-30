/**
 * Translation core, used by the main process and every renderer window. A small typed t(): keys are
 * "<area>.<key>" and are checked by TypeScript against the English catalogs, and so are the
 * placeholders a message needs. See docs/I18N.md.
 *
 *   const { t, fmt } = i18nFor('tr')
 *   t('tray.startProfile', { name: 'Roblox' })   // "Roblox profilini başlat"
 *   fmt.percent(98)                               // "%98"
 */
import { en } from './en'
import { tr } from './tr'
import { LANGUAGES, type AreaCatalog, type Language, type Message, type Plural } from './types'

export { LANGUAGES, type AreaCatalog, type AreaTranslation, type Language, type Message, type Plural } from './types'

/** The Intl locale of each language (numbers, dates, plural rules, sorting). */
export const LOCALES: Record<Language, string> = { en: 'en-US', tr: 'tr-TR' }

/** What the language picker shows: every language in its own name, never translated. */
export const LANGUAGE_NAMES: Record<Language, string> = { en: 'English', tr: 'Türkçe' }

type En = typeof en
type Area = keyof En & string

/** Every key the app can translate, "<area>.<key>". A misspelled key is a type error. */
export type MessageKey = { [A in Area]: `${A}.${keyof En[A] & string}` }[Area]

type MessageOf<K extends string> = K extends `${infer A}.${infer R}` ? (A extends Area ? (R extends keyof En[A] ? En[A][R] : never) : never) : never

/** The {names} in a message text. */
type Placeholders<S> = S extends `${string}{${infer P}}${infer Rest}` ? P | Placeholders<Rest> : never

type ParamNames<M> = M extends string ? Placeholders<M> : M extends Plural ? 'count' | Placeholders<M['one']> | Placeholders<M['other']> | Placeholders<M['zero']> : never

/** The values a key needs: none for a plain sentence, `{ count: number }` and the placeholders for a Plural. */
export type ParamsOf<K extends MessageKey> = [ParamNames<MessageOf<K>>] extends [never]
  ? []
  : [params: { [P in ParamNames<MessageOf<K>>]: P extends 'count' ? number : string | number }]

export type Translate = <K extends MessageKey>(key: K, ...params: ParamsOf<K>) => string

/** Numbers, percentages and dates in the active language's way (tr-TR: "1.234,5" and "%98"). */
export interface Formatter {
  number(n: number, options?: Intl.NumberFormatOptions): string
  /** A 0-100 value as a whole percentage: "98%" in English, "%98" in Turkish. */
  percent(value: number, fractionDigits?: number): string
  date(at: number | Date, options?: Intl.DateTimeFormatOptions): string
  time(at: number | Date, options?: Intl.DateTimeFormatOptions): string
  /** "a, b and c" / "a, b ve c". */
  list(items: readonly string[]): string
}

export interface I18n {
  lang: Language
  locale: string
  t: Translate
  fmt: Formatter
}

const catalogs: Record<Language, Record<string, AreaCatalog>> = { en, tr }

export function isLanguage(v: unknown): v is Language {
  return typeof v === 'string' && (LANGUAGES as readonly string[]).includes(v)
}

/**
 * The language for a first run, from the system's preferred UI languages (first = the Windows display
 * language): Turkish when that is Turkish, otherwise English.
 */
export function languageFromLocales(locales: readonly string[]): Language {
  const first = locales.find((l) => l.trim() !== '')
  return first !== undefined && /^tr(?:[-_]|$)/i.test(first.trim()) ? 'tr' : 'en'
}

const reported = new Set<string>()
/**
 * A key without a text at runtime. Typecheck and tests/i18n.test.ts make this impossible to ship; if it
 * happens anyway the UI keeps working (English, or the key itself) and the problem is logged once.
 */
function reportMissing(lang: Language, key: string): void {
  const id = `${lang}:${key}`
  if (reported.has(id)) return
  reported.add(id)
  console.error(`i18n: no ${lang} text for "${key}"`)
}

function lookup(lang: Language, key: string): Message | undefined {
  const dot = key.indexOf('.')
  if (dot <= 0) return undefined
  return catalogs[lang][key.slice(0, dot)]?.[key.slice(dot + 1)]
}

function interpolate(text: string, params: Readonly<Record<string, string | number>> | undefined): string {
  if (!params) return text
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(params, name) ? String(params[name]) : whole))
}

function choose(message: Message, rules: Intl.PluralRules, params: Readonly<Record<string, string | number>> | undefined): string {
  if (typeof message === 'string') return message
  const count = params?.['count']
  if (typeof count !== 'number') return message.other
  if (count === 0 && message.zero !== undefined) return message.zero
  return rules.select(count) === 'one' ? message.one : message.other
}

/** One message as text: the plural form for `count` (rules of `lang`), then the {placeholders} filled in. */
export function formatMessage(lang: Language, message: Message, params?: Readonly<Record<string, string | number>>): string {
  return interpolate(choose(message, pluralRules(lang), params), params)
}

/** Translate one key in a given language (the untyped core; use I18n.t). */
export function translate(lang: Language, key: string, params?: Readonly<Record<string, string | number>>): string {
  let message = lookup(lang, key)
  let used = lang
  if (message === undefined) {
    reportMissing(lang, key)
    if (lang !== 'en') {
      message = lookup('en', key)
      used = 'en'
    }
    if (message === undefined) return key
  }
  return formatMessage(used, message, params)
}

/** The message of a key in one language, or undefined (for tests and tooling). */
export function messageOf(lang: Language, key: string): Message | undefined {
  return lookup(lang, key)
}

const rulesCache = new Map<Language, Intl.PluralRules>()
function pluralRules(lang: Language): Intl.PluralRules {
  let r = rulesCache.get(lang)
  if (!r) {
    r = new Intl.PluralRules(LOCALES[lang])
    rulesCache.set(lang, r)
  }
  return r
}

function createFormatter(locale: string): Formatter {
  const list = new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' })
  return {
    number: (n, options) => new Intl.NumberFormat(locale, options).format(n),
    percent: (value, fractionDigits = 0) =>
      new Intl.NumberFormat(locale, { style: 'percent', minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits }).format(value / 100),
    date: (at, options) => new Date(at).toLocaleDateString(locale, options),
    time: (at, options) => new Date(at).toLocaleTimeString(locale, options ?? { hour: '2-digit', minute: '2-digit' }),
    list: (items) => list.format(items)
  }
}

const cache = new Map<Language, I18n>()

/** The translator and formatter of one language (made once, then reused). */
export function i18nFor(lang: Language): I18n {
  let made = cache.get(lang)
  if (!made) {
    const locale = LOCALES[lang]
    const t = ((key: string, params?: Record<string, string | number>) => translate(lang, key, params)) as Translate
    made = { lang, locale, t, fmt: createFormatter(locale) }
    cache.set(lang, made)
  }
  return made
}

/** Every key of the English catalogs (for tests and tooling). */
export function allKeys(lang: Language = 'en'): string[] {
  return Object.entries(catalogs[lang]).flatMap(([area, entries]) => Object.keys(entries).map((k) => `${area}.${k}`))
}
