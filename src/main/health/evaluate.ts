/**
 * Hardware health: facts in, plain-English items out. Pure.
 *
 * Each item has a verdict (OK / Watch / Act soon / Not available), what it means for games, and what
 * the person can do. Nothing here fixes anything. A reading that is missing is said to be missing and
 * why (needs administrator rights, the drive does not report it); it is never guessed or filled in.
 */
import type { HealthItem, HealthVerdict } from '../../shared/health'
import { HEALTH_EVENT_WINDOW_DAYS } from '../../shared/health'
import type { DiskFact, EventCount, EventFacts, PowerFacts } from './parse'
import { fmt, t } from '../i18n'

/** What was read, or why it was not. */
export type Reading<T> = { ok: true; value: T } | { ok: false; error: string }

export interface DriveSpace {
  /** "C:" */
  drive: string
  freeBytes: number
  totalBytes: number
  /** True when a game folder is on it (false = the Windows drive only, because no game folder is known). */
  holdsGames: boolean
}

export interface HealthFacts {
  disks: Reading<DiskFact[]>
  events: Reading<EventFacts>
  power: Reading<PowerFacts>
  space: Reading<DriveSpace[]>
  /** Days (oldest first) with a temperature at or above the threshold on the same disk, for "sustained". */
  sustainedHotDisks: ReadonlySet<string>
  sustainedHotZone: boolean
}

const RANK: Record<HealthVerdict, number> = { unavailable: 0, ok: 1, watch: 2, act: 3 }

export function worst(a: HealthVerdict, b: HealthVerdict): HealthVerdict {
  return RANK[b] > RANK[a] ? b : a
}

const GB = 1024 ** 3

export const THRESHOLDS = {
  wearWatch: 70,
  wearAct: 90,
  ssdTempWatch: 70,
  ssdTempAct: 80,
  hddTempWatch: 50,
  hddTempAct: 55,
  errorsWatch: 1,
  errorsAct: 100,
  spaceWatchPct: 10,
  spaceActPct: 3,
  spaceWatchBytes: 15 * GB,
  spaceActBytes: 5 * GB,
  wheaWatch: 1,
  wheaAct: 3,
  shutdownWatch: 1,
  shutdownAct: 2,
  storageWatch: 1,
  storageAct: 5,
  gpuWatch: 1,
  gpuAct: 3,
  batteryWatch: 20,
  batteryAct: 40,
  zoneWatch: 75,
  zoneAct: 85
} as const

function unavailable(id: string, group: HealthItem['group'], title: string, why: string, needsAdmin = false, todo: string | null = null): HealthItem {
  return {
    id,
    group,
    title,
    verdict: 'unavailable',
    reading: t('doctor.healthMain.notAvailable', { why }),
    meaning: t('doctor.healthMain.notAvailableMeaning'),
    todo,
    needsAdmin
  }
}

function pct(n: number): string {
  return fmt().number(n / 100, { style: 'percent', maximumFractionDigits: 1 })
}

// ---- drives ----------------------------------------------------------------------------

export function diskItem(d: DiskFact, sustainedHot: boolean): HealthItem {
  const isHdd = /hdd/i.test(d.media)
  const parts: string[] = []
  const reasons: string[] = []
  const todo: string[] = []
  let verdict: HealthVerdict = 'ok'
  let needsAdmin = false

  if (d.status === 'unknown') {
    parts.push(t('doctor.healthMain.statusUnknown', { status: d.statusRaw || t('doctor.healthMain.nothing') }))
    verdict = 'unavailable'
  } else {
    parts.push(t(`doctor.healthMain.status.${d.status}`))
    if (d.status === 'warning') {
      verdict = worst(verdict, 'act')
      reasons.push(t('doctor.healthMain.warningReason'))
      todo.push(t('doctor.healthMain.warningTodo'))
    } else if (d.status === 'unhealthy') {
      verdict = worst(verdict, 'act')
      reasons.push(t('doctor.healthMain.unhealthyReason'))
      todo.push(t('doctor.healthMain.unhealthyTodo'))
    }
  }

  if (!d.countersAvailable) {
    needsAdmin = true
    parts.push(t('doctor.healthMain.noCounters'))
  } else {
    if (d.wearPct !== null) {
      parts.push(t('doctor.healthMain.wearUsed', { pct: pct(d.wearPct) }))
      if (d.wearPct >= THRESHOLDS.wearAct) {
        verdict = worst(verdict, 'act')
        reasons.push(t('doctor.healthMain.wearActReason'))
        todo.push(t('doctor.healthMain.wearActTodo'))
      } else if (d.wearPct >= THRESHOLDS.wearWatch) {
        verdict = worst(verdict, 'watch')
        reasons.push(t('doctor.healthMain.wearWatchReason'))
        todo.push(t('doctor.healthMain.wearWatchTodo'))
      }
    } else {
      parts.push(t('doctor.healthMain.wearNotReported'))
    }
    if (d.tempC !== null) {
      parts.push(`${Math.round(d.tempC)} °C`)
      const act = isHdd ? THRESHOLDS.hddTempAct : THRESHOLDS.ssdTempAct
      const watch = isHdd ? THRESHOLDS.hddTempWatch : THRESHOLDS.ssdTempWatch
      if (d.tempC >= act || (sustainedHot && d.tempC >= watch)) {
        verdict = worst(verdict, d.tempC >= act ? 'act' : 'watch')
        reasons.push(sustainedHot ? t('doctor.healthMain.hotDays') : t('doctor.healthMain.veryHot'))
        todo.push(t('doctor.healthMain.hotTodo'))
      } else if (d.tempC >= watch) {
        verdict = worst(verdict, 'watch')
        reasons.push(t('doctor.healthMain.warm'))
        todo.push(t('doctor.healthMain.warmTodo'))
      }
    }
    const errs = (d.readErrors ?? 0) + (d.writeErrors ?? 0)
    if (d.readErrors !== null || d.writeErrors !== null) {
      parts.push(t('doctor.healthMain.errorsCounted', { read: d.readErrors ?? 0, write: d.writeErrors ?? 0 }))
      if (errs >= THRESHOLDS.errorsAct) {
        verdict = worst(verdict, 'act')
        reasons.push(t('doctor.healthMain.manyErrors'))
        todo.push(t('doctor.healthMain.manyErrorsTodo'))
      } else if (errs >= THRESHOLDS.errorsWatch) {
        verdict = worst(verdict, 'watch')
        reasons.push(t('doctor.healthMain.someErrors'))
        todo.push(t('doctor.healthMain.someErrorsTodo'))
      }
    }
    if (d.powerOnHours !== null) parts.push(t('doctor.healthMain.hours', { hours: fmt().number(Math.round(d.powerOnHours)) }))
  }

  const meaning =
    verdict === 'ok'
      ? t('doctor.healthMain.driveOkMeaning')
      : verdict === 'unavailable'
        ? t('doctor.healthMain.driveUnknownMeaning')
        : t('doctor.healthMain.driveBadMeaning', { reasons: reasons.join(' ') })
  if (needsAdmin) {
    todo.push(t('doctor.healthMain.adminTodo'))
  }
  return {
    id: `disk-${d.id}`,
    group: 'drive',
    title: `${d.name}${d.media ? ` (${d.media})` : ''}`,
    verdict,
    reading: t('doctor.healthMain.reading', { parts: parts.join('; ') }),
    meaning,
    todo: todo.length === 0 ? null : todo.join(' '),
    needsAdmin
  }
}

export function diskItems(r: Reading<DiskFact[]>, sustainedHot: ReadonlySet<string>): HealthItem[] {
  if (!r.ok) return [unavailable('disk-all', 'drive', t('doctor.healthMain.driveHealth'), r.error)]
  if (r.value.length === 0) return [unavailable('disk-all', 'drive', t('doctor.healthMain.driveHealth'), t('doctor.healthMain.noDrives'))]
  return r.value.map((d) => diskItem(d, sustainedHot.has(d.id)))
}

// ---- free space ------------------------------------------------------------------------

export function spaceItems(r: Reading<DriveSpace[]>): HealthItem[] {
  if (!r.ok) return [unavailable('space-all', 'space', t('doctor.health.group.space'), r.error)]
  if (r.value.length === 0) return [unavailable('space-all', 'space', t('doctor.health.group.space'), t('doctor.healthMain.noDriveRead'))]
  return r.value.map((s) => {
    const letter = s.drive.replace(/[^A-Za-z]/g, '').slice(0, 1).toUpperCase()
    const freePct = s.totalBytes > 0 ? (s.freeBytes / s.totalBytes) * 100 : 0
    let verdict: HealthVerdict = 'ok'
    if (freePct < THRESHOLDS.spaceActPct || s.freeBytes < THRESHOLDS.spaceActBytes) verdict = 'act'
    else if (freePct < THRESHOLDS.spaceWatchPct || s.freeBytes < THRESHOLDS.spaceWatchBytes) verdict = 'watch'
    const free = fmt().number(s.freeBytes / GB, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
    const total = fmt().number(Math.round(s.totalBytes / GB))
    return {
      id: `space-${letter}`,
      group: 'space' as const,
      title: t('doctor.healthMain.spaceTitle', { drive: s.drive }),
      verdict,
      reading: s.holdsGames ? t('doctor.healthMain.spaceGames', { free, total, pct: pct(freePct) }) : t('doctor.healthMain.spaceWindows', { free, total, pct: pct(freePct) }),
      meaning: verdict === 'ok' ? t('doctor.healthMain.spaceOkMeaning') : t('doctor.healthMain.spaceLowMeaning'),
      todo: verdict === 'ok' ? null : t('doctor.healthMain.spaceTodo'),
      needsAdmin: false
    }
  })
}

// ---- windows log -----------------------------------------------------------------------

function countItem(
  id: string,
  group: HealthItem['group'],
  title: string,
  c: EventCount,
  watch: number,
  act: number,
  words: { what: string; meaning: string; todo: string }
): HealthItem {
  if (c.n === null) return unavailable(id, group, title, t('doctor.healthMain.logUnreadable', { error: c.error ?? t('doctor.healthMain.noReason') }))
  const verdict: HealthVerdict = c.n >= act ? 'act' : c.n >= watch ? 'watch' : 'ok'
  return {
    id,
    group,
    title,
    verdict,
    reading:
      c.n === 0
        ? t('doctor.healthMain.noneInDays', { days: HEALTH_EVENT_WINDOW_DAYS })
        : t('doctor.healthMain.countInDays', { what: words.what, n: `${c.n}${c.n >= 500 ? '+' : ''}`, days: HEALTH_EVENT_WINDOW_DAYS }),
    meaning: verdict === 'ok' ? t('doctor.healthMain.logOk') : words.meaning,
    todo: verdict === 'ok' ? null : words.todo,
    needsAdmin: false
  }
}

export function eventItems(r: Reading<EventFacts>): HealthItem[] {
  if (!r.ok) {
    return [
      unavailable('whea', 'memory', t('doctor.healthMain.wheaTitle'), r.error),
      unavailable('shutdowns', 'power', t('doctor.health.group.power'), r.error),
      unavailable('storage-errors', 'storage-errors', t('doctor.health.group.storage-errors'), r.error),
      unavailable('gpu-resets', 'gpu', t('doctor.health.group.gpu'), r.error)
    ]
  }
  const e = r.value
  return [
    countItem('whea', 'memory', t('doctor.healthMain.wheaTitle'), e.whea, THRESHOLDS.wheaWatch, THRESHOLDS.wheaAct, {
      what: t('doctor.healthMain.wheaWhat'),
      meaning: t('doctor.healthMain.wheaMeaning'),
      todo: t('doctor.healthMain.wheaTodo')
    }),
    countItem('shutdowns', 'power', t('doctor.health.group.power'), e.shutdowns, THRESHOLDS.shutdownWatch, THRESHOLDS.shutdownAct, {
      what: t('doctor.healthMain.shutdownWhat'),
      meaning: t('doctor.healthMain.shutdownMeaning'),
      todo: t('doctor.healthMain.shutdownTodo')
    }),
    countItem('storage-errors', 'storage-errors', t('doctor.health.group.storage-errors'), e.storage, THRESHOLDS.storageWatch, THRESHOLDS.storageAct, {
      what: t('doctor.healthMain.storageWhat'),
      meaning: t('doctor.healthMain.storageMeaning'),
      todo: t('doctor.healthMain.storageTodo')
    }),
    countItem('gpu-resets', 'gpu', t('doctor.health.group.gpu'), e.gpuResets, THRESHOLDS.gpuWatch, THRESHOLDS.gpuAct, {
      what: t('doctor.healthMain.gpuWhat'),
      meaning: t('doctor.healthMain.gpuMeaning'),
      todo: t('doctor.healthMain.gpuTodo')
    })
  ]
}

// ---- battery and temperature -----------------------------------------------------------

export function powerItems(r: Reading<PowerFacts>, sustainedHotZone: boolean): HealthItem[] {
  if (!r.ok) {
    return [unavailable('battery', 'battery', t('doctor.healthMain.batteryTitle'), r.error), unavailable('temperature', 'temperature', t('doctor.healthMain.tempTitle'), r.error)]
  }
  const { battery: b, zone } = r.value
  const out: HealthItem[] = []
  if (b.absent || (!b.present && b.error === null)) {
    out.push(unavailable('battery', 'battery', t('doctor.healthMain.batteryTitle'), t('doctor.healthMain.noBattery')))
  } else if (b.error !== null) {
    out.push(unavailable('battery', 'battery', t('doctor.healthMain.batteryTitle'), t('doctor.healthMain.batteryRefused', { error: b.error })))
  } else if (b.designMWh === null || b.fullMWh === null) {
    out.push(unavailable('battery', 'battery', t('doctor.healthMain.batteryTitle'), t('doctor.healthMain.batteryNoCapacity')))
  } else {
    const wear = Math.max(0, (1 - b.fullMWh / b.designMWh) * 100)
    const verdict: HealthVerdict = wear >= THRESHOLDS.batteryAct ? 'act' : wear >= THRESHOLDS.batteryWatch ? 'watch' : 'ok'
    out.push({
      id: 'battery',
      group: 'battery',
      title: t('doctor.healthMain.batteryTitle'),
      verdict,
      reading: t('doctor.healthMain.batteryReading', { full: Math.round(b.fullMWh / 1000), design: Math.round(b.designMWh / 1000), pct: pct(wear) }),
      meaning: verdict === 'ok' ? t('doctor.healthMain.batteryOk') : t('doctor.healthMain.batteryWorn'),
      todo: verdict === 'ok' ? null : t('doctor.healthMain.batteryTodo', { limit: pct(80) }),
      needsAdmin: false
    })
  }

  if (zone.tempC !== null) {
    const temp = zone.tempC
    const verdict: HealthVerdict = temp >= THRESHOLDS.zoneAct ? 'act' : temp >= THRESHOLDS.zoneWatch || (sustainedHotZone && temp >= THRESHOLDS.zoneWatch - 10) ? 'watch' : 'ok'
    out.push({
      id: 'temperature',
      group: 'temperature',
      title: t('doctor.healthMain.tempTitle'),
      verdict,
      reading: sustainedHotZone ? t('doctor.healthMain.tempReadingHot', { c: Math.round(temp) }) : t('doctor.healthMain.tempReading', { c: Math.round(temp) }),
      meaning: verdict === 'ok' ? t('doctor.healthMain.tempOk') : t('doctor.healthMain.tempHot'),
      todo: verdict === 'ok' ? null : t('doctor.healthMain.tempTodo'),
      needsAdmin: false
    })
  } else if (zone.needsAdmin) {
    out.push(
      unavailable('temperature', 'temperature', t('doctor.healthMain.tempTitle'), t('doctor.healthMain.tempNeedsAdmin'), true, t('doctor.healthMain.tempNeedsAdminTodo'))
    )
  } else {
    out.push(
      unavailable('temperature', 'temperature', t('doctor.healthMain.tempTitle'), zone.error !== null ? t('doctor.healthMain.tempRefused', { error: zone.error }) : t('doctor.healthMain.noZone'))
    )
  }
  return out
}

export function evaluate(f: HealthFacts): HealthItem[] {
  return [
    ...diskItems(f.disks, f.sustainedHotDisks),
    ...spaceItems(f.space),
    ...eventItems(f.events),
    ...powerItems(f.power, f.sustainedHotZone)
  ]
}
