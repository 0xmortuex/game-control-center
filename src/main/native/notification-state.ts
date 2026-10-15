/**
 * SHQueryUserNotificationState (shell32): what kind of full-screen program Windows thinks is in
 * front. Read only. Loaded lazily so tests and non-Windows tooling never touch koffi.
 *
 * 3 (QUNS_RUNNING_D3D_FULL_SCREEN) is what an exclusive-fullscreen Direct3D game reports, but
 * Windows also reports it for some flip-model "fullscreen optimized" games, so it is a hint.
 */
import koffi from 'koffi'

/** QUNS_RUNNING_D3D_FULL_SCREEN. */
export const QUNS_RUNNING_D3D_FULL_SCREEN = 3

type QueryFn = (state: Int32Array) => number
let query: QueryFn | null = null

/** The QUERY_USER_NOTIFICATION_STATE value now (1 = not fullscreen ... 3 = D3D fullscreen). Raises when the call fails. */
export function readUserNotificationState(): number {
  if (!query) {
    const shell32 = koffi.load('shell32.dll')
    query = shell32.func('int32_t __stdcall SHQueryUserNotificationState(_Out_ int32_t *state)') as QueryFn
  }
  const out = new Int32Array(1)
  const hr = query(out)
  if (hr !== 0) throw new Error(`SHQueryUserNotificationState failed (HRESULT 0x${(hr >>> 0).toString(16)})`)
  return out[0] ?? 0
}
