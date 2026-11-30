/**
 * The shapes of the translation catalogs. No imports here: every catalog file imports these types,
 * and the catalogs are imported by the core (index.ts), so this file must not import either.
 * See docs/I18N.md for the conventions.
 */

/** The languages the app can be shown in. English is the source language: every key exists there first. */
export const LANGUAGES = ['en', 'tr'] as const
export type Language = (typeof LANGUAGES)[number]

/**
 * A count-based message: `t(key, { count })` picks the form with Intl.PluralRules of the active language.
 * English and Turkish only use the `one` and `other` categories; `zero` is used for a count of exactly 0
 * when given ("No games" instead of "0 games").
 */
export interface Plural {
  readonly zero?: string
  readonly one: string
  readonly other: string
}

export type Message = string | Plural

/** One area's English catalog: flat keys ("nav.games"), a sentence or a Plural per key. */
export type AreaCatalog = Readonly<Record<string, Message>>

/**
 * The translation of one area: exactly the keys of the English catalog, each a string or a Plural.
 * Used with `satisfies`, a missing or an extra key is a type error.
 */
export type AreaTranslation<E extends AreaCatalog> = { readonly [K in keyof E]: Message }
