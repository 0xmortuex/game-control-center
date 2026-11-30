/** The "Add a target" form of the Network page: what may be added, and under which id. */
import type { I18n, Translate } from '../../../shared/i18n'
import { hostSchema, type PingTarget } from '../../../shared/schemas'
import { slug } from '../format'

export const MAX_TARGETS = 8
export const MAX_TARGET_LABEL = 40

export type NewTarget = { ok: true; target: PingTarget } | { ok: false; problem: string }

export function newPingTarget(label: string, host: string, existing: readonly PingTarget[], t: Translate): NewTarget {
  const h = host.trim()
  const l = label.trim() || h
  if (existing.length >= MAX_TARGETS) return { ok: false, problem: t('network.target.full', { max: MAX_TARGETS }) }
  if (h === '') return { ok: false, problem: t('network.target.empty') }
  if (!hostSchema.safeParse(h).success) {
    return { ok: false, problem: t('network.target.badHost') }
  }
  if (l.length > MAX_TARGET_LABEL) return { ok: false, problem: t('network.target.nameLong', { length: l.length, max: MAX_TARGET_LABEL }) }
  const same = existing.find((x) => x.host.toLowerCase() === h.toLowerCase())
  if (same) return { ok: false, problem: t('network.target.taken', { host: same.host, label: same.label }) }
  // Two targets with the same id would be removed together and share one React key.
  const base = slug(l)
  let id = base
  for (let n = 2; existing.some((x) => x.id === id); n++) id = `${base.slice(0, 60)}-${n}`
  return { ok: true, target: { id, label: l, host: h } }
}

/** "12.5 ms" / "12,5 ms"; "-" when there is no value. The network area's replacement for format.ts's ms(). */
export function msText(v: number | null | undefined, i: Pick<I18n, 't' | 'fmt'>, digits = 0): string {
  if (v === null || v === undefined) return '-'
  return i.t('network.ms', { value: i.fmt.number(v, { minimumFractionDigits: digits, maximumFractionDigits: digits }) })
}

/** "0.5%" / "%0,5"; "-" when there is no value. */
export function pctText(v: number | null | undefined, i: Pick<I18n, 'fmt'>, digits = 0): string {
  return v === null || v === undefined ? '-' : i.fmt.percent(v, digits)
}
