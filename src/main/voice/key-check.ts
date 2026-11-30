import { normalizeAccelerator, prettyAccelerator, reservedReason, type AppHotkey } from '../../shared/sound-hotkeys'
import { t } from '../i18n'

/** Why `accel` cannot be the push-to-listen key (reserved by Windows or used by another action), or null. */
export function checkAssignmentKey(accel: string, others: readonly AppHotkey[]): string | null {
  const reserved = reservedReason(accel, t)
  if (reserved) return reserved
  const n = normalizeAccelerator(accel)
  const hit = others.find((o) => normalizeAccelerator(o.accelerator) === n)
  return hit ? `${prettyAccelerator(accel)} is already used by ${hit.name}.` : null
}
