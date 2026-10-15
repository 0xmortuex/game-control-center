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
    reading: `Not available on this PC: ${why}`,
    meaning: 'Nothing can be said about this from here, so it is not counted as fine.',
    todo,
    needsAdmin
  }
}

function pct(n: number): string {
  return `${Math.round(n * 10) / 10}%`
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
    parts.push(`Windows health status: "${d.statusRaw || 'nothing'}" (not one this app knows)`)
    verdict = 'unavailable'
  } else {
    parts.push(`Windows says the drive is ${d.status}`)
    if (d.status === 'warning') {
      verdict = worst(verdict, 'act')
      reasons.push('Windows has flagged this drive with a warning, which usually means it expects trouble.')
      todo.push('Back up what matters from this drive now, then check it with the maker\'s tool.')
    } else if (d.status === 'unhealthy') {
      verdict = worst(verdict, 'act')
      reasons.push('Windows reports this drive as unhealthy: it may fail or already be losing data.')
      todo.push('Back up what matters from this drive now and plan to replace it.')
    }
  }

  if (!d.countersAvailable) {
    needsAdmin = true
    parts.push('wear, temperature and error counters were not given')
  } else {
    if (d.wearPct !== null) {
      parts.push(`${pct(d.wearPct)} of its rated life used`)
      if (d.wearPct >= THRESHOLDS.wearAct) {
        verdict = worst(verdict, 'act')
        reasons.push('The drive is close to the end of its rated life.')
        todo.push('Plan a replacement and keep a backup of anything you cannot reinstall.')
      } else if (d.wearPct >= THRESHOLDS.wearWatch) {
        verdict = worst(verdict, 'watch')
        reasons.push('The drive has used most of its rated life.')
        todo.push('Keep an eye on the trend below; consider budgeting for a replacement.')
      }
    } else {
      parts.push('wear not reported')
    }
    if (d.tempC !== null) {
      parts.push(`${Math.round(d.tempC)} °C`)
      const act = isHdd ? THRESHOLDS.hddTempAct : THRESHOLDS.ssdTempAct
      const watch = isHdd ? THRESHOLDS.hddTempWatch : THRESHOLDS.ssdTempWatch
      if (d.tempC >= act || (sustainedHot && d.tempC >= watch)) {
        verdict = worst(verdict, d.tempC >= act ? 'act' : 'watch')
        reasons.push(sustainedHot ? 'It has been hot on several days in a row.' : 'It is running very hot.')
        todo.push('Check case airflow, dust, and that an M.2 drive has its heat spreader or a cooler.')
      } else if (d.tempC >= watch) {
        verdict = worst(verdict, 'watch')
        reasons.push('It is running warm.')
        todo.push('Check case airflow and dust if this stays this high.')
      }
    }
    const errs = (d.readErrors ?? 0) + (d.writeErrors ?? 0)
    if (d.readErrors !== null || d.writeErrors !== null) {
      parts.push(`${d.readErrors ?? 0} read and ${d.writeErrors ?? 0} write errors counted by the drive`)
      if (errs >= THRESHOLDS.errorsAct) {
        verdict = worst(verdict, 'act')
        reasons.push('The drive has counted many read or write errors.')
        todo.push('Back up and test the drive with its maker\'s tool; replace it if the errors keep growing.')
      } else if (errs >= THRESHOLDS.errorsWatch) {
        verdict = worst(verdict, 'watch')
        reasons.push('The drive has counted some read or write errors.')
        todo.push('Check again in a few days; if the number grows, back up and test the drive.')
      }
    }
    if (d.powerOnHours !== null) parts.push(`${Math.round(d.powerOnHours).toLocaleString('en-US')} hours powered on`)
  }

  const meaning =
    verdict === 'ok'
      ? 'Nothing here points to a drive problem, so loading and saving should not be hit by it.'
      : verdict === 'unavailable'
        ? 'The drive health could not be understood, so it is not counted as fine.'
        : `${reasons.join(' ')} A failing or overheating drive shows up in games as long loads, freezes while the game reads files, and corrupted installs or saves.`
  if (needsAdmin) {
    todo.push('To see wear, temperature and errors, run Game Control Center as administrator or use the drive maker\'s own tool; Windows hides those counters from normal programs on many PCs.')
  }
  return {
    id: `disk-${d.id}`,
    group: 'drive',
    title: `${d.name}${d.media ? ` (${d.media})` : ''}`,
    verdict,
    reading: `${parts.join('; ')}.`,
    meaning,
    todo: todo.length === 0 ? null : todo.join(' '),
    needsAdmin
  }
}

export function diskItems(r: Reading<DiskFact[]>, sustainedHot: ReadonlySet<string>): HealthItem[] {
  if (!r.ok) return [unavailable('disk-all', 'drive', 'Drive health', r.error)]
  if (r.value.length === 0) return [unavailable('disk-all', 'drive', 'Drive health', 'Windows listed no physical drives')]
  return r.value.map((d) => diskItem(d, sustainedHot.has(d.id)))
}

// ---- free space ------------------------------------------------------------------------

export function spaceItems(r: Reading<DriveSpace[]>): HealthItem[] {
  if (!r.ok) return [unavailable('space-all', 'space', 'Free space', r.error)]
  if (r.value.length === 0) return [unavailable('space-all', 'space', 'Free space', 'no drive could be read')]
  return r.value.map((s) => {
    const letter = s.drive.replace(/[^A-Za-z]/g, '').slice(0, 1).toUpperCase()
    const freePct = s.totalBytes > 0 ? (s.freeBytes / s.totalBytes) * 100 : 0
    let verdict: HealthVerdict = 'ok'
    if (freePct < THRESHOLDS.spaceActPct || s.freeBytes < THRESHOLDS.spaceActBytes) verdict = 'act'
    else if (freePct < THRESHOLDS.spaceWatchPct || s.freeBytes < THRESHOLDS.spaceWatchBytes) verdict = 'watch'
    const role = s.holdsGames ? 'holds game folders' : 'is the Windows drive (no game folder was found)'
    return {
      id: `space-${letter}`,
      group: 'space' as const,
      title: `Free space on ${s.drive}`,
      verdict,
      reading: `${(s.freeBytes / GB).toFixed(1)} GB free of ${(s.totalBytes / GB).toFixed(0)} GB (${pct(freePct)}); ${role}.`,
      meaning:
        verdict === 'ok'
          ? 'There is room for updates, shader caches and Windows\' own working files.'
          : 'A nearly full drive makes game updates fail, stops shader caches and saves from being written, slows an SSD down, and leaves Windows no room for its page file.',
      todo: verdict === 'ok' ? null : 'Uninstall games you no longer play, move one to another drive, or empty the Downloads and Temp folders. Nothing is deleted for you.',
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
  if (c.n === null) return unavailable(id, group, title, `the Windows log could not be read (${c.error ?? 'no reason given'})`)
  const verdict: HealthVerdict = c.n >= act ? 'act' : c.n >= watch ? 'watch' : 'ok'
  return {
    id,
    group,
    title,
    verdict,
    reading: c.n === 0 ? `None in the last ${HEALTH_EVENT_WINDOW_DAYS} days.` : `${words.what}: ${c.n}${c.n >= 500 ? '+' : ''} in the last ${HEALTH_EVENT_WINDOW_DAYS} days.`,
    meaning: verdict === 'ok' ? 'Nothing in the Windows log points at this.' : words.meaning,
    todo: verdict === 'ok' ? null : words.todo,
    needsAdmin: false
  }
}

export function eventItems(r: Reading<EventFacts>): HealthItem[] {
  if (!r.ok) {
    return [
      unavailable('whea', 'memory', 'Hardware error events (WHEA)', r.error),
      unavailable('shutdowns', 'power', 'Unexpected shutdowns', r.error),
      unavailable('storage-errors', 'storage-errors', 'Drive errors in the Windows log', r.error),
      unavailable('gpu-resets', 'gpu', 'Graphics driver resets', r.error)
    ]
  }
  const e = r.value
  return [
    countItem('whea', 'memory', 'Hardware error events (WHEA)', e.whea, THRESHOLDS.wheaWatch, THRESHOLDS.wheaAct, {
      what: 'Hardware error events',
      meaning:
        'Windows logged errors reported by the processor, memory or PCIe devices. A few corrected ones are common, but repeated ones are a typical cause of random game crashes and blue screens.',
      todo: 'Undo any memory or CPU overclock and turn XMP/EXPO off to test, update the BIOS and chipset drivers, and run the Windows Memory Diagnostic. If it keeps happening, test the RAM one stick at a time.'
    }),
    countItem('shutdowns', 'power', 'Unexpected shutdowns', e.shutdowns, THRESHOLDS.shutdownWatch, THRESHOLDS.shutdownAct, {
      what: 'Unexpected shutdowns or restarts (Kernel-Power 41)',
      meaning:
        'The PC lost power or reset without shutting down. That can be a power cut or holding the power button, but repeated ones usually mean an overheating part, an unstable overclock or a failing power supply, and they crash games.',
      todo: 'Think about whether each one was a power cut or a held button. If not, check temperatures under load, remove overclocks, reseat the power cables, and test with another power supply if you can.'
    }),
    countItem('storage-errors', 'storage-errors', 'Drive errors in the Windows log', e.storage, THRESHOLDS.storageWatch, THRESHOLDS.storageAct, {
      what: 'Drive or file system errors (disk, NTFS, NVMe, SATA)',
      meaning:
        'Windows logged errors from a drive or its driver. Repeated ones cause freezes while a game loads, files that will not read, and corrupted installs or saves.',
      todo: 'Back up what matters, check the drive cable or M.2 seating, update the storage driver and the drive\'s firmware, and run "chkdsk" from an administrator prompt when you are ready (it is not run for you).'
    }),
    countItem('gpu-resets', 'gpu', 'Graphics driver resets', e.gpuResets, THRESHOLDS.gpuWatch, THRESHOLDS.gpuAct, {
      what: 'Times the graphics driver stopped responding and was reset (Display 4101)',
      meaning: 'The graphics driver hung and Windows restarted it. In a game this is a black screen or a freeze that comes back, or a crash to the desktop.',
      todo: 'Do a clean install of the newest graphics driver, undo any graphics overclock or undervolt, check the card\'s temperatures and its power cables, and see if it only happens in one game.'
    })
  ]
}

// ---- battery and temperature -----------------------------------------------------------

export function powerItems(r: Reading<PowerFacts>, sustainedHotZone: boolean): HealthItem[] {
  if (!r.ok) {
    return [unavailable('battery', 'battery', 'Battery wear', r.error), unavailable('temperature', 'temperature', 'Board temperature', r.error)]
  }
  const { battery: b, zone } = r.value
  const out: HealthItem[] = []
  if (b.absent || (!b.present && b.error === null)) {
    out.push(unavailable('battery', 'battery', 'Battery wear', 'no battery was found (this looks like a desktop PC)'))
  } else if (b.error !== null) {
    out.push(unavailable('battery', 'battery', 'Battery wear', `Windows would not give the battery capacity (${b.error})`))
  } else if (b.designMWh === null || b.fullMWh === null) {
    out.push(unavailable('battery', 'battery', 'Battery wear', 'the battery did not report its design and full-charge capacity'))
  } else {
    const wear = Math.max(0, (1 - b.fullMWh / b.designMWh) * 100)
    const verdict: HealthVerdict = wear >= THRESHOLDS.batteryAct ? 'act' : wear >= THRESHOLDS.batteryWatch ? 'watch' : 'ok'
    out.push({
      id: 'battery',
      group: 'battery',
      title: 'Battery wear',
      verdict,
      reading: `Holds ${Math.round(b.fullMWh / 1000)} Wh when full, ${Math.round(b.designMWh / 1000)} Wh when new: ${pct(wear)} worn.`,
      meaning:
        verdict === 'ok'
          ? 'The battery still holds most of its original charge.'
          : 'A worn battery gives a short play time away from the charger and can make the laptop drop its speed when unplugged.',
      todo: verdict === 'ok' ? null : 'Play plugged in, and have the battery replaced when the play time is no longer enough. Keeping it at 80% charge limit (if the maker offers it) slows further wear.',
      needsAdmin: false
    })
  }

  if (zone.tempC !== null) {
    const t = zone.tempC
    const verdict: HealthVerdict = t >= THRESHOLDS.zoneAct ? 'act' : t >= THRESHOLDS.zoneWatch || (sustainedHotZone && t >= THRESHOLDS.zoneWatch - 10) ? 'watch' : 'ok'
    out.push({
      id: 'temperature',
      group: 'temperature',
      title: 'Board temperature',
      verdict,
      reading: `The hottest ACPI thermal zone reads ${Math.round(t)} °C${sustainedHotZone ? ' and was also high on the last readings' : ''}.`,
      meaning: verdict === 'ok' ? 'Nothing here points to overheating.' : 'Heat makes the processor and graphics card slow down (stutter) and, if it goes on, shut the PC down.',
      todo: verdict === 'ok' ? null : 'Clean dust from the fans and filters, check that the case fans spin, and look at the fan curves in the BIOS.',
      needsAdmin: false
    })
  } else if (zone.needsAdmin) {
    out.push(
      unavailable('temperature', 'temperature', 'Board temperature', 'Windows only gives the ACPI temperature to an administrator, and processor and graphics temperatures need a driver or a vendor tool this app does not install', true,
        'Run Game Control Center as administrator to read the ACPI zone, or watch temperatures with your graphics card or motherboard maker\'s tool while a game runs.')
    )
  } else {
    out.push(
      unavailable('temperature', 'temperature', 'Board temperature', zone.error !== null ? `Windows would not give it (${zone.error})` : 'this PC does not report an ACPI thermal zone (processor and graphics temperatures need a driver or vendor tool this app does not install)')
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
