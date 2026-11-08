// Bootable Media: builds a WinPE rescue ISO or USB drive that runs DriveKit's command-line tool.
//
// Detection and planning run as the normal user. Only the build itself is elevated (UAC), and
// its script comes from buildPlan, which accepts validated values only. Making a USB drive
// erases it, so the UI must send the typed drive letter and the identity (Get-Disk UniqueId,
// serial number, size) of the disk it showed the user. buildPlan checks that identity against a
// fresh disk list, the main process then asks for a native confirmation, and the elevated script checks the identity again before starting and once more
// immediately before erasing.

import { app, dialog, shell } from 'electron'
import { execFile } from 'node:child_process'
import { access, mkdir, readFile, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { ADK_DOWNLOAD_URL, detectAdk, findNode, type AdkStatus, type NodeRuntime } from '../../../engine/bootable/adk'
import { installAdk, packagesToInstall } from '../../../engine/bootable/adk-install'
import { buildPlan, parseProgress, usbCandidates, validateIdentity, validateLetter, validatePath, type DiskIdentity, type MediaTarget, type PlanInput, type UsbCandidate } from '../../../engine/bootable/plan'
import { confirmDestructive } from '../../confirm'
import { runElevatedPowerShell } from '../../elevated'
import { PickedPaths } from '../../picked'
import { listDisks } from '../../windisks'
import type { ModuleContext } from '../types'

export interface BootableStatus {
  adk: AdkStatus
  node: NodeRuntime | null
  cli: { path: string; exists: boolean }
  usb: UsbCandidate[]
  usbError: string | null
  systemLetter: string
  adkUrl: string
  building: boolean
  installingAdk: boolean
}

export interface BootableProgress {
  phase: 'admin' | 'step' | 'done' | 'failed'
  step?: number
  total?: number
  title?: string
  message?: string
}

/** The bundled CLI. In a packaged app it must be unpacked from app.asar: PowerShell can't read inside an asar. */
function cliPath(): string {
  return join(app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked'), 'out', 'cli', 'drivekit-cli.js')
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
}

function systemLetter(): string {
  const sd = process.env.SystemDrive
  if (!sd || !/^[A-Za-z]:$/.test(sd)) throw new Error(`Can't tell which drive Windows is on (SystemDrive=${String(sd)})`)
  return sd[0]!.toUpperCase()
}

const DRIVE_TYPES = `
$ErrorActionPreference = 'Stop'
ConvertTo-Json -Compress -InputObject @(Get-Volume | Where-Object { $_.DriveLetter } | ForEach-Object { @{ l = [string]$_.DriveLetter; t = [string]$_.DriveType } })
`

/** Letter -> DriveType ('Removable', 'Fixed', 'CD-ROM', ...) for every lettered volume (read-only). */
function driveTypes(): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DRIVE_TYPES], { windowsHide: true, timeout: 60000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`Listing drive types failed: ${stderr.trim() || err.message}`))
      try {
        const rows = JSON.parse(stdout) as { l: string; t: string }[]
        resolve(Object.fromEntries(rows.map((r) => [r.l.toUpperCase(), r.t])))
      } catch (e) {
        reject(new Error(`Listing drive types failed: ${(e as Error).message}`))
      }
    })
  })
}

const DISK_IDS = `
$ErrorActionPreference = 'Stop'
ConvertTo-Json -Compress -InputObject @(Get-Disk | ForEach-Object { @{ n = [int]$_.Number; u = [string]$_.UniqueId; s = ([string]$_.SerialNumber).Trim(); z = [uint64]$_.Size } })
`

/** Disk number -> identity (UniqueId, serial number, size) from Get-Disk (read-only). */
function diskIdentities(): Promise<Record<number, DiskIdentity>> {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DISK_IDS], { windowsHide: true, timeout: 60000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`Reading disk identities failed: ${stderr.trim() || err.message}`))
      try {
        const rows = JSON.parse(stdout) as { n: number; u: string; s: string; z: number }[]
        resolve(Object.fromEntries(rows.map((r) => [r.n, { uniqueId: r.u, serialNumber: r.s, size: r.z }])))
      } catch (e) {
        reject(new Error(`Reading disk identities failed: ${(e as Error).message}`))
      }
    })
  })
}

async function usbList(): Promise<UsbCandidate[]> {
  const [disks, types, ids] = await Promise.all([listDisks(), driveTypes(), diskIdentities()])
  return usbCandidates(disks, types, ids)
}

function formatSize(n: number): string {
  const gb = n / 1024 ** 3
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`
}

function parseTarget(raw: unknown): MediaTarget {
  const t = raw as Record<string, unknown>
  if (!t || typeof t !== 'object') throw new Error('Choose an ISO file or a USB drive')
  if (t.kind === 'iso') return { kind: 'iso', path: validatePath(t.path, 'ISO file') }
  if (t.kind === 'usb') {
    if (typeof t.diskNumber !== 'number') throw new Error('Choose a USB drive')
    return { kind: 'usb', letter: validateLetter(t.letter), diskNumber: t.diskNumber, confirm: typeof t.confirm === 'string' ? t.confirm : '', identity: validateIdentity(t.identity) }
  }
  throw new Error('Choose an ISO file or a USB drive')
}

export function register(ctx: ModuleContext): void {
  let building = false
  let installingAdk = false
  // The ISO may only be written where the user chose in the save dialog.
  const pickedIso = new PickedPaths()
  const buildDir = join(ctx.dataDir, 'build')
  const progress = (p: BootableProgress) => ctx.send('bootable-progress', p)

  const status = async (): Promise<BootableStatus> => {
    const [adk, node] = await Promise.all([detectAdk(), findNode(process.env.PATH ?? '')])
    const cli = cliPath()
    let usb: UsbCandidate[] = []
    let usbError: string | null = null
    try {
      usb = await usbList()
    } catch (e) {
      // Shown in the UI; ADK/Node status is still useful without the drive list.
      usbError = (e as Error).message
    }
    return { adk, node, cli: { path: cli, exists: await exists(cli) }, usb, usbError, systemLetter: systemLetter(), adkUrl: ADK_DOWNLOAD_URL, building, installingAdk }
  }

  const planInput = async (target: MediaTarget): Promise<PlanInput> => {
    const adk = await detectAdk()
    if (!adk.paths) throw new Error('The Windows ADK is not installed. Install it and the WinPE add-on first.')
    if (!adk.deploymentTools) throw new Error(`The ADK's Deployment Tools are missing: ${adk.missing.join(', ')}`)
    if (!adk.winpe) throw new Error(`The Windows PE add-on for the ADK is missing: ${adk.missing.join(', ')}`)
    const node = await findNode(process.env.PATH ?? '')
    if (!node) throw new Error('No node.exe was found on PATH. Install Node.js (LTS) and restart DriveKit.')
    if (!node.supported) throw new Error(`${node.path} is ${node.version}; the rescue tool needs Node.js 18 or newer.`)
    const cli = cliPath()
    if (!(await exists(cli))) throw new Error(`The rescue tool was not found at ${cli}. This build of DriveKit does not include it.`)
    return {
      adk: adk.paths,
      nodeExe: node.path,
      cliJs: cli,
      buildDir,
      systemLetter: systemLetter(),
      target,
      usbDisks: target.kind === 'usb' ? await usbList() : undefined
    }
  }

  // The plan id is the hash of the exact elevated script, so a build runs only what was previewed.
  const planIdOf = (script: string) => createHash('sha256').update(script).digest('hex')

  const build = async (target: MediaTarget, planId: unknown) => {
    if (building) throw new Error('A rescue media build is already running')
    if (installingAdk) throw new Error('Wait for the ADK installation to finish')
    building = true
    let timer: NodeJS.Timeout | undefined
    try {
      // buildPlan checks the USB target against a fresh disk list and the identity the user confirmed.
      const plan = buildPlan(await planInput(target))
      if (typeof planId !== 'string' || planId !== planIdOf(plan.script)) {
        throw new Error('The drives or settings changed since you reviewed the plan. Review it again.')
      }
      if (target.kind === 'usb') {
        // The typed confirmation came from the (untrusted) window; ask again natively.
        const disk = plan.usbDisk!
        await confirmDestructive({
          action: `Erase disk ${disk.diskNumber} and make it a DriveKit rescue drive`,
          targets: [`Disk ${disk.diskNumber}: ${disk.name}, ${formatSize(disk.size)}, drive ${disk.letters.map((l) => `${l}:`).join(' ')}`],
          warnings: plan.warnings
        })
      }
      // Leftovers from an interrupted build; a still-mounted image makes this fail, which is reported.
      try {
        await rm(buildDir, { recursive: true, force: true })
      } catch (e) {
        throw new Error(`Couldn't remove the previous build folder ${buildDir} (${(e as Error).message}). If a build was interrupted, run "dism /Cleanup-Mountpoints" as administrator.`)
      }
      await mkdir(buildDir, { recursive: true })
      progress({ phase: 'admin', message: 'Waiting for administrator permission…' })
      let logPath: string | null = null
      timer = setInterval(() => {
        if (!logPath) return
        readFile(logPath, 'utf8').then(
          (log) => {
            const p = parseProgress(log)
            if (p && !p.done) progress({ phase: 'step', step: p.step, total: p.total, title: p.title })
          },
          (e: NodeJS.ErrnoException) => {
            if (e.code !== 'ENOENT') progress({ phase: 'step', message: `Can't read progress: ${e.message}` })
          }
        )
      }, 1000)
      const r = await runElevatedPowerShell(plan.script, { onStart: (work) => (logPath = join(work, plan.progressLog)) })
      if (r.code !== 0) {
        const tail = r.stdout.trim().split(/\r?\n/).slice(-15).join('\n')
        throw new Error(`Building the rescue media failed: ${r.stderr.trim() || 'unknown error'}${tail ? `\n\nLast output:\n${tail}` : ''}`)
      }
      const p = logPath ? parseProgress(await readFile(logPath, 'utf8')) : null
      const result = { target, warnings: [...plan.warnings, ...(p?.warnings ?? [])], output: r.stdout }
      progress({ phase: 'done', message: target.kind === 'iso' ? `ISO written to ${target.path}` : `USB drive ${target.letter}: is ready` })
      return result
    } catch (e) {
      progress({ phase: 'failed', message: (e as Error).message })
      throw e
    } finally {
      clearInterval(timer)
      building = false
    }
  }

  ctx.handle('bootable:status', () => status())
  ctx.handle('bootable:open-adk-page', () => shell.openExternal(ADK_DOWNLOAD_URL))
  // User-initiated only: downloads the ADK / WinPE add-on from Microsoft with winget. The
  // installers raise their own UAC prompt; the result is the fresh detection afterwards.
  ctx.handle('bootable:install-adk', async () => {
    if (installingAdk) throw new Error('The ADK is already being installed')
    if (building) throw new Error('Wait for the rescue media build to finish')
    installingAdk = true
    try {
      await installAdk(packagesToInstall(await detectAdk()), (p) => ctx.send('bootable-adk-progress', p))
      const adk = await detectAdk()
      if (!adk.deploymentTools || !adk.winpe) throw new Error(`winget reported success, but these are still missing: ${adk.missing.join(', ')}`)
      return adk
    } finally {
      installingAdk = false
    }
  })
  ctx.handle('bootable:pick-iso', async () => {
    const win = ctx.window()
    const opts = { title: 'Save rescue ISO as', defaultPath: 'DriveKit-Rescue.iso', filters: [{ name: 'ISO image', extensions: ['iso'] }] }
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (r.canceled || !r.filePath) return null
    pickedIso.add(r.filePath)
    return r.filePath
  })
  ctx.handle('bootable:plan', async (raw) => {
    const target = parseTarget(raw)
    // The preview may be shown before the user has typed the confirmation.
    const forPreview = target.kind === 'usb' ? { ...target, confirm: target.letter } : target
    const plan = buildPlan(await planInput(forPreview))
    return { steps: plan.steps, warnings: plan.warnings, destructive: plan.destructive, planId: planIdOf(plan.script) }
  })
  ctx.handle('bootable:build-iso', (path, planId) => build(parseTarget({ kind: 'iso', path: pickedIso.assert(path, 'ISO file location') }), planId))
  ctx.handle('bootable:build-usb', (letter, diskNumber, confirm, identity, planId) => {
    const t = parseTarget({ kind: 'usb', letter, diskNumber, confirm, identity })
    if (t.kind !== 'usb' || validateLetter(t.confirm) !== t.letter) throw new Error(`Type ${String(letter)} to confirm erasing the USB drive`)
    return build(t, planId)
  })
}
