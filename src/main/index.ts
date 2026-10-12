/**
 * One exe, two roles:
 *   normal start            -> the app (runs as the normal user)
 *   start with --admin-helper -> the elevated helper (only via the scheduled task)
 */
import os from 'node:os'
import path from 'node:path'
import { app, dialog } from 'electron'
import { APP_NAME, HELPER_FLAG, HELPER_LOG_FILE } from '../shared/app'
import { runHelper } from '../helper/main'
import { startApp } from './app'
import { HelperLog } from './helper/log'

function helperLog(): HelperLog {
  const arg = process.argv.find((a) => a.startsWith('--data-dir='))
  const dir = arg ? arg.slice('--data-dir='.length) : os.tmpdir()
  return new HelperLog(path.join(dir, HELPER_LOG_FILE), 'helper')
}

if (process.argv.includes(HELPER_FLAG)) {
  app.disableHardwareAcceleration()
  runHelper(process.argv, (code) => app.exit(code)).catch((err: unknown) => {
    // The helper has no window: its failure goes to helper.log, which the app can open.
    helperLog().error(`helper entry failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
    app.exit(1)
  })
} else {
  startApp().catch((err: unknown) => {
    dialog.showErrorBox(`${APP_NAME} could not start`, err instanceof Error ? (err.stack ?? err.message) : String(err))
    app.exit(1)
  })
}
