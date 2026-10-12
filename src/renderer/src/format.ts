export function formatUptime(startedAt: string | null, now: number): string {
  if (!startedAt) return '-'
  const s = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m ${String(sec).padStart(2, '0')}s`
}

export function ms(v: number | null | undefined, digits = 0): string {
  return v === null || v === undefined ? '-' : `${v.toFixed(digits)} ms`
}

export function pct(v: number | null | undefined): string {
  return v === null || v === undefined ? '-' : `${Math.round(v)}%`
}

export function pretty(accel: string): string {
  return accel.replace('CommandOrControl', 'Ctrl').replace(/\+/g, ' + ')
}

export function timeOfDay(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/** Turn a key press into an Electron accelerator (modifier(s) + letter, digit or F1-F12). */
export function acceleratorFromEvent(e: { ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean; code: string }): string | null {
  const mods: string[] = []
  if (e.ctrlKey) mods.push('CommandOrControl')
  if (e.altKey) mods.push('Alt')
  if (e.shiftKey) mods.push('Shift')
  if (e.metaKey) mods.push('Super')
  const m = /^(?:Key([A-Z])|Digit([0-9])|(F(?:[1-9]|1[0-2])))$/.exec(e.code)
  const key = m ? (m[1] ?? m[2] ?? m[3] ?? null) : null
  if (!key || mods.length === 0) return null
  return [...mods, key].join('+')
}

/** Lowercase id from a display name, e.g. "Apex Legends" -> "apex-legends". */
export function slug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return s === '' ? `item-${Date.now().toString(36)}` : s
}
