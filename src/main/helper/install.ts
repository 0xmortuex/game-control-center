/**
 * The owner-triggered setup/removal of the helper task (one UAC prompt each).
 * Only called from the Settings buttons, never automatically.
 */
import fs from 'node:fs'
import { winwsExePath } from '../bypass/winws-args'
import {
  buildHelperTaskXml,
  buildInstallScript,
  buildUninstallScript,
  currentUserSid,
  isHelperTaskInstalled,
  randomNonce,
  runElevated,
  sha256File,
  type HelperLaunchSpec
} from './setup'

export interface InstallContext {
  isPackaged: boolean
  execPath: string
  appPath: string
  dataDir: string
  zapretDir: string
}

export function helperLaunchSpec(ctx: InstallContext): HelperLaunchSpec {
  const winws = winwsExePath(ctx.zapretDir)
  if (!fs.existsSync(winws)) throw new Error(`winws.exe was not found at ${winws}. Check the Zapret folder in Settings first.`)
  return {
    exePath: ctx.execPath,
    appPath: ctx.isPackaged ? null : ctx.appPath,
    dataDir: ctx.dataDir,
    zapretDir: ctx.zapretDir,
    winwsSha256: sha256File(winws)
  }
}

export async function installHelper(ctx: InstallContext): Promise<void> {
  const spec = helperLaunchSpec(ctx)
  const xml = buildHelperTaskXml(spec, await currentUserSid())
  await runElevated(buildInstallScript(xml, randomNonce()))
  if (!(await isHelperTaskInstalled())) throw new Error('The admin prompt finished but the helper task does not exist. Nothing was set up.')
}

export async function uninstallHelper(): Promise<void> {
  await runElevated(buildUninstallScript())
  if (await isHelperTaskInstalled()) throw new Error('The helper task still exists after removal.')
}
