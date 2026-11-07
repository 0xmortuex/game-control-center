// Maps paths to Windows volume GUIDs (\\?\Volume{...}\).
//
// Volume serial numbers are not unique: cloned disks keep the same serial, so two different
// drives can look identical. The volume GUID is assigned per volume by Windows and is unique.

import { execFile } from 'node:child_process'

const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class DriveKitVolume {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetVolumePathNameW(string path, StringBuilder mount, int len);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetVolumeNameForVolumeMountPointW(string mount, StringBuilder name, int len);
  public static string Of(string path) {
    var mount = new StringBuilder(1024);
    if (!GetVolumePathNameW(path, mount, mount.Capacity)) throw new Win32Exception();
    var name = new StringBuilder(1024);
    if (!GetVolumeNameForVolumeMountPointW(mount.ToString(), name, name.Capacity)) throw new Win32Exception();
    return name.ToString();
  }
}
"@
$paths = ConvertFrom-Json $env:DRIVEKIT_PATHS
ConvertTo-Json -Compress -InputObject @($paths | ForEach-Object { [DriveKitVolume]::Of($_) })
`

/** Returns the volume GUID path for each input path, in order. Paths must exist. */
type Run = (
  file: string,
  args: string[],
  opts: { windowsHide: boolean; timeout: number; env: NodeJS.ProcessEnv },
  cb: (err: Error | null, stdout: string, stderr: string) => void
) => unknown

/** `run` is replaceable so tests can feed back a bad answer through the real callback path. */
export function volumeGuids(paths: string[], run: Run = execFile as unknown as Run): Promise<string[]> {
  return new Promise((resolve, reject) => {
    run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT],
      // Paths go through the environment as JSON, so no path can change the script.
      { windowsHide: true, timeout: 60000, env: { ...process.env, DRIVEKIT_PATHS: JSON.stringify(paths) } },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`Couldn't identify drives: ${stderr.trim() || err.message}`))
        try {
          resolve(parseGuidAnswer(stdout, paths.length))
        } catch (e) {
          reject(e)
        }
      }
    )
  })
}

/** Validates PowerShell's answer: a JSON array of `count` volume GUID paths. Throws on anything else. */
export function parseGuidAnswer(stdout: string, count: number): string[] {
  let out: unknown
  try {
    out = JSON.parse(stdout)
  } catch {
    throw new Error(`Couldn't identify drives: unreadable answer ${stdout.trim().slice(0, 200)}`)
  }
  if (!Array.isArray(out) || out.length !== count || !out.every((g) => typeof g === 'string' && /^\\\\\?\\Volume\{/i.test(g))) {
    throw new Error(`Couldn't identify drives: unexpected answer ${stdout.trim().slice(0, 200)}`)
  }
  return out.map((g: string) => g.toLowerCase())
}
