/**
 * A one-shot "open the Doctor on its History tab" request, so Settings can link to it without
 * adding page state. The Doctor reads it once when it mounts.
 */
let wanted: 'history' | null = null

export function requestDoctorHistory(): void {
  wanted = 'history'
}

export function takeDoctorTabRequest(): 'history' | null {
  const w = wanted
  wanted = null
  return w
}
