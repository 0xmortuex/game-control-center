import path from 'node:path'
import { realDetectFs, type DetectContext } from './detect'

/**
 * Test hook (only honoured in safe mode, see app.ts): run installed-game detection against a
 * fixture folder instead of this PC. Every place detection reads is inside the folder, so the
 * real Steam library and launchers are never looked at.
 *
 *   <dir>\Steam                       the Steam folder (steamapps\libraryfolders.vdf, appmanifest_*.acf, common\...)
 *   <dir>\pf, pf86, pd, lad, ad, sys  stand-ins for Program Files, Program Files (x86), ProgramData,
 *                                     LocalAppData, AppData and the system drive (empty unless the fixture fills them)
 */
export function fixtureDetectContext(dir: string): DetectContext {
  const w = path.win32
  return {
    fs: realDetectFs,
    env: {
      ProgramFiles: w.join(dir, 'pf'),
      'ProgramFiles(x86)': w.join(dir, 'pf86'),
      ProgramData: w.join(dir, 'pd'),
      LOCALAPPDATA: w.join(dir, 'lad'),
      APPDATA: w.join(dir, 'ad'),
      SystemDrive: w.join(dir, 'sys')
    },
    steamPathFromRegistry: w.join(dir, 'Steam')
  }
}
