/** Formatting helpers for the Tools page. Numbers go through the active language's formatter. */
import { createElement, Fragment, type ReactNode } from 'react'
import type { Formatter, Translate } from '../../../shared/i18n'

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/** 1536 -> "1.5 KB" ("1,5 KB" in Turkish). Binary units (1024), shown with the usual short names. */
export function bytes(fmt: Formatter, n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '-'
  let v = Math.max(0, n)
  let u = 0
  while (v >= 1024 && u < UNITS.length - 1) {
    v /= 1024
    u++
  }
  const digits = u === 0 || v >= 100 ? 0 : 1
  return `${fmt.number(v, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false })} ${UNITS[u]}`
}

export function count(fmt: Formatter, n: number): string {
  return fmt.number(n)
}

/**
 * A rough "time left" in ms from the rate so far, or null while there are too few samples to say
 * anything honest (fewer than 50 files done, or less than 2 seconds in).
 */
export function estimateRemaining(done: number, total: number, elapsedMs: number): number | null {
  if (done < 50 || elapsedMs < 2000 || total <= 0) return null
  if (done >= total) return 0
  return Math.round(((total - done) / done) * elapsedMs)
}

/** 65_000 -> "1 min 5 s", 4_000 -> "4 s". */
export function duration(t: Translate, ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return t('tools.dur.s', { s })
  const m = Math.floor(s / 60)
  if (m < 60) return t('tools.dur.minS', { m, s: s % 60 })
  return t('tools.dur.hMin', { h: Math.floor(m / 60), m: m % 60 })
}

export function percent(fmt: Formatter, v: number): string {
  return v < 0.1 && v > 0 ? `<${fmt.percent(0.1, 1)}` : fmt.percent(v, 1)
}

/** A translated sentence with one of its values in bold (the value must appear in the text as given). */
export function emphasize(text: string, part: string): ReactNode {
  const i = part === '' ? -1 : text.indexOf(part)
  if (i < 0) return text
  return createElement(Fragment, null, text.slice(0, i), createElement('strong', null, part), text.slice(i + part.length))
}
