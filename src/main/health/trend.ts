/**
 * Hardware health: the daily trend kept in health.json. Pure.
 *
 * One reading per UTC day (a second read the same day replaces the first), at most 90 days, oldest
 * dropped first. The notes compare the newest reading with one about a month earlier.
 */
import { HEALTH_MAX_DAYS, type HealthDay } from '../../shared/health'
import type { DiskFact, EventFacts, PowerFacts } from './parse'
import type { DriveSpace, Reading } from './evaluate'
import { fmt, t } from '../i18n'

export const SUSTAINED_DAYS = 3
export const SUSTAINED_DISK_TEMP_C = 60
export const SUSTAINED_ZONE_TEMP_C = 65

/** A trend sentence needs readings at least this many days apart, and compares against about a month back. */
export const TREND_MIN_SPAN_DAYS = 7
export const TREND_TARGET_SPAN_DAYS = 30

export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

function dayNumber(day: string): number {
  return Math.round(Date.parse(`${day}T00:00:00.000Z`) / 86_400_000)
}

/** Today's reading from what was read; a part that could not be read is stored as missing (null/absent), never as zero. */
export function dayFromFacts(
  day: string,
  f: { disks: Reading<DiskFact[]>; events: Reading<EventFacts>; power: Reading<PowerFacts>; space: Reading<DriveSpace[]> }
): HealthDay {
  const disks: HealthDay['disks'] = {}
  if (f.disks.ok) {
    for (const d of f.disks.value.slice(0, 16)) {
      disks[d.id] = { name: d.name, wearPct: d.wearPct, tempC: d.tempC, readErrors: d.readErrors, writeErrors: d.writeErrors }
    }
  }
  const freePct: HealthDay['freePct'] = {}
  if (f.space.ok) {
    for (const s of f.space.value) {
      const letter = s.drive.replace(/[^A-Za-z]/g, '').slice(0, 1).toUpperCase()
      if (letter !== '' && s.totalBytes > 0) freePct[letter] = Math.min(100, Math.max(0, Math.round((s.freeBytes / s.totalBytes) * 1000) / 10))
    }
  }
  const ev = f.events.ok ? f.events.value : null
  let battery: number | null = null
  let zone: number | null = null
  if (f.power.ok) {
    const b = f.power.value.battery
    if (b.present && b.designMWh !== null && b.fullMWh !== null) battery = Math.min(100, Math.max(0, Math.round((1 - b.fullMWh / b.designMWh) * 1000) / 10))
    zone = f.power.value.zone.tempC
  }
  return {
    day,
    disks,
    freePct,
    events: { whea: ev?.whea.n ?? null, shutdowns: ev?.shutdowns.n ?? null, storage: ev?.storage.n ?? null, gpuResets: ev?.gpuResets.n ?? null },
    batteryWearPct: battery,
    zoneTempC: zone
  }
}

/** Put one day in, keeping the list sorted, unique by day, and at most HEALTH_MAX_DAYS long. */
export function recordDay(days: readonly HealthDay[], entry: HealthDay): HealthDay[] {
  const next = days.filter((d) => d.day !== entry.day)
  next.push(entry)
  next.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
  return next.length > HEALTH_MAX_DAYS ? next.slice(next.length - HEALTH_MAX_DAYS) : next
}

/** Disks whose temperature was warm on each of the last SUSTAINED_DAYS - 1 stored days before `today`. */
export function sustainedHotDisks(days: readonly HealthDay[], today: string): Set<string> {
  const before = days.filter((d) => d.day < today).slice(-(SUSTAINED_DAYS - 1))
  const out = new Set<string>()
  if (before.length < SUSTAINED_DAYS - 1) return out
  const first = before[0]
  if (!first) return out
  for (const id of Object.keys(first.disks)) {
    if (before.every((d) => (d.disks[id]?.tempC ?? -1) >= SUSTAINED_DISK_TEMP_C)) out.add(id)
  }
  return out
}

export function sustainedHotZone(days: readonly HealthDay[], today: string): boolean {
  const before = days.filter((d) => d.day < today).slice(-(SUSTAINED_DAYS - 1))
  return before.length >= SUSTAINED_DAYS - 1 && before.every((d) => (d.zoneTempC ?? -1) >= SUSTAINED_ZONE_TEMP_C)
}

interface Point {
  day: string
  value: number
}

/** The earlier point to compare with: about TREND_TARGET_SPAN_DAYS back, but at least TREND_MIN_SPAN_DAYS back; null when none. */
function pickBaseline(points: readonly Point[], latest: Point): Point | null {
  const latestN = dayNumber(latest.day)
  let best: Point | null = null
  let bestGap = Infinity
  for (const p of points) {
    const span = latestN - dayNumber(p.day)
    if (span < TREND_MIN_SPAN_DAYS) continue
    const gap = Math.abs(span - TREND_TARGET_SPAN_DAYS)
    if (gap < bestGap) {
      best = p
      bestGap = gap
    }
  }
  return best
}

function spanText(a: string, b: string): string {
  const n = dayNumber(b) - dayNumber(a)
  return n >= 28 && n <= 33 ? t('doctor.healthMain.aMonth') : t('doctor.healthMain.nDays', { count: n })
}

function series(days: readonly HealthDay[], pick: (d: HealthDay) => number | null | undefined): Point[] {
  const out: Point[] = []
  for (const d of days) {
    const v = pick(d)
    if (typeof v === 'number') out.push({ day: d.day, value: v })
  }
  return out
}

function num(n: number): string {
  return fmt().number(Math.round(n * 10) / 10, { maximumFractionDigits: 1, useGrouping: false })
}

function pctText(n: number): string {
  return fmt().number(Math.round(n * 10) / 1000, { style: 'percent', maximumFractionDigits: 1 })
}

/** Plain sentences about what changed between the newest reading and one about a month earlier. */
export function trendNotes(days: readonly HealthDay[]): string[] {
  const notes: string[] = []
  const last = days[days.length - 1]
  if (!last) return notes

  for (const [id, disk] of Object.entries(last.disks)) {
    const wear = series(days, (d) => d.disks[id]?.wearPct)
    const latest = wear[wear.length - 1]
    if (latest && latest.day === last.day) {
      const base = pickBaseline(wear, latest)
      if (base && latest.value !== base.value) {
        notes.push(t('doctor.healthMain.trendWear', { name: disk.name, from: pctText(base.value), to: pctText(latest.value), span: spanText(base.day, latest.day) }))
      }
    }
    const errs = series(days, (d) => {
      const x = d.disks[id]
      return x && (x.readErrors !== null || x.writeErrors !== null) ? (x.readErrors ?? 0) + (x.writeErrors ?? 0) : null
    })
    const lastErr = errs[errs.length - 1]
    if (lastErr && lastErr.day === last.day) {
      const base = pickBaseline(errs, lastErr)
      if (base && lastErr.value > base.value) {
        notes.push(t('doctor.healthMain.trendErrors', { name: disk.name, from: num(base.value), to: num(lastErr.value), span: spanText(base.day, lastErr.day) }))
      }
    }
  }

  for (const letter of Object.keys(last.freePct)) {
    const free = series(days, (d) => d.freePct[letter])
    const latest = free[free.length - 1]
    if (!latest || latest.day !== last.day) continue
    const base = pickBaseline(free, latest)
    if (base && Math.abs(latest.value - base.value) >= 5) {
      notes.push(t('doctor.healthMain.trendSpace', { letter, from: pctText(base.value), to: pctText(latest.value), span: spanText(base.day, latest.day) }))
    }
  }

  const bat = series(days, (d) => d.batteryWearPct)
  const lb = bat[bat.length - 1]
  if (lb && lb.day === last.day) {
    const base = pickBaseline(bat, lb)
    if (base && lb.value - base.value >= 1) notes.push(t('doctor.healthMain.trendBattery', { from: pctText(base.value), to: pctText(lb.value), span: spanText(base.day, lb.day) }))
  }
  return notes
}
