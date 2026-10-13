/** The "Add a target" form of the Network page: what may be added, and under which id. */
import { hostSchema, type PingTarget } from '../../../shared/schemas'
import { slug } from '../format'

export const MAX_TARGETS = 8
export const MAX_TARGET_LABEL = 40

export type NewTarget = { ok: true; target: PingTarget } | { ok: false; problem: string }

export function newPingTarget(label: string, host: string, existing: readonly PingTarget[]): NewTarget {
  const h = host.trim()
  const l = label.trim() || h
  if (existing.length >= MAX_TARGETS) return { ok: false, problem: `At most ${MAX_TARGETS} targets can be watched. Remove one to add another.` }
  if (h === '') return { ok: false, problem: 'Enter a host name or an IPv4 address.' }
  if (!hostSchema.safeParse(h).success) {
    return { ok: false, problem: 'Use a host name (example.com) or an IPv4 address (1.1.1.1) only: no http://, no path, no port, no spaces.' }
  }
  if (l.length > MAX_TARGET_LABEL) return { ok: false, problem: `The name is ${l.length} characters long; the most is ${MAX_TARGET_LABEL}.` }
  const same = existing.find((t) => t.host.toLowerCase() === h.toLowerCase())
  if (same) return { ok: false, problem: `${same.host} is already watched as "${same.label}".` }
  // Two targets with the same id would be removed together and share one React key.
  const base = slug(l)
  let id = base
  for (let n = 2; existing.some((t) => t.id === id); n++) id = `${base.slice(0, 60)}-${n}`
  return { ok: true, target: { id, label: l, host: h } }
}
