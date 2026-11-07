import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { adkPaths } from '../../src/engine/bootable/adk'
import { buildPlan, checkUsbTarget, parseProgress, STARTNET_LINES, usbCandidates, validateLetter, validatePath, type PlanInput, type UsbCandidate } from '../../src/engine/bootable/plan'

const ROOT = 'C:\\Program Files (x86)\\Windows Kits\\10\\'
const BUILD = 'C:\\Users\\Fadi\\AppData\\Roaming\\drivekit\\bootable\\build'
const WORK = `${BUILD}\\winpe`
const DISM = `${ROOT}Assessment and Deployment Kit\\Deployment Tools\\amd64\\DISM\\dism.exe`

const stick: UsbCandidate = { diskNumber: 3, name: 'SanDisk Cruzer', size: 16 * 1024 ** 3, busType: 'USB', isSystem: false, isBoot: false, letters: ['E'] }

function input(over: Partial<PlanInput> = {}): PlanInput {
  return {
    adk: adkPaths(ROOT),
    nodeExe: 'C:\\Program Files\\nodejs\\node.exe',
    cliJs: 'C:\\Program Files\\DriveKit\\resources\\app.asar.unpacked\\out\\cli\\drivekit-cli.js',
    buildDir: BUILD,
    systemLetter: 'C',
    target: { kind: 'iso', path: 'D:\\Rescue\\DriveKit.iso' },
    ...over
  }
}

const usbInput = (over: Partial<{ letter: string; diskNumber: number; confirm: string; disks: UsbCandidate[] }> = {}) =>
  input({ target: { kind: 'usb', letter: over.letter ?? 'E', diskNumber: over.diskNumber ?? 3, confirm: over.confirm ?? 'E' }, usbDisks: over.disks ?? [stick] })

describe('value validation', () => {
  it('accepts plain absolute paths, including the ADK default with parentheses', () => {
    expect(validatePath(`${ROOT}x.bat`, 'p')).toBe(`${ROOT}x.bat`)
    expect(validatePath('D:\\a b\\c.iso', 'p')).toBe('D:\\a b\\c.iso')
  })

  it('rejects quotes, newlines, shell metacharacters, relative and non-ASCII paths', () => {
    for (const bad of ['C:\\a"b', "C:\\a'b", 'C:\\a\nb', 'C:\\a\rb', 'C:\\100%', 'C:\\a&b', 'C:\\a|b', 'C:\\a<b', 'C:\\a>b', 'C:\\a^b', 'C:\\a`b', 'C:\\a$b', 'C:\\a;b', 'relative\\x', '\\\\server\\share\\x', 'C:\\Ünicode', 'C:\\a\\..\\b', 'C:\\dir\\', '']) {
      expect(() => validatePath(bad, 'p'), JSON.stringify(bad)).toThrow()
    }
  })

  it('accepts only drive letters D to Z', () => {
    expect(validateLetter('e')).toBe('E')
    expect(validateLetter('F:')).toBe('F')
    for (const bad of ['A', 'B', 'C', '1', 'EE', '', 'E:\\', 'E;']) expect(() => validateLetter(bad), bad).toThrow()
  })
})

describe('ISO plan', () => {
  const plan = buildPlan(input())

  it('lists the exact steps', () => {
    expect(plan.destructive).toBe(false)
    expect(plan.steps.map((s) => s.title)).toEqual([
      'Set up a WinPE working folder',
      'Open the WinPE image for changes',
      'Add WinPE-WMI',
      'Add WinPE-WMI_en-us',
      'Add WinPE-NetFX',
      'Add WinPE-NetFX_en-us',
      'Add WinPE-Scripting',
      'Add WinPE-Scripting_en-us',
      'Add WinPE-PowerShell',
      'Add WinPE-PowerShell_en-us',
      'Copy the Node.js runtime',
      'Copy the DriveKit rescue tool',
      'Add the start-up menu',
      'Save the image',
      'Write the ISO file',
      'Clean up'
    ])
    expect(plan.workDir).toBe(WORK)
    expect(plan.progressLog).toBe(`${BUILD}\\progress.log`)
  })

  it('generates the documented commands', () => {
    const s = plan.script
    expect(s).toContain(`'call "${ROOT}Assessment and Deployment Kit\\Deployment Tools\\DandISetEnv.bat"'`)
    expect(s).toContain(`'call "${ROOT}Assessment and Deployment Kit\\Windows Preinstallation Environment\\copype.cmd" amd64 "${WORK}"'`)
    expect(s).toContain(`'"${DISM}" /Mount-Image /ImageFile:"${WORK}\\media\\sources\\boot.wim" /Index:1 /MountDir:"${WORK}\\mount"'`)
    expect(s).toContain(`/Add-Package /PackagePath:"${ROOT}Assessment and Deployment Kit\\Windows Preinstallation Environment\\amd64\\WinPE_OCs\\WinPE-PowerShell.cab"`)
    expect(s).toContain(`Copy-Item -LiteralPath 'C:\\Program Files\\nodejs\\node.exe' -Destination '${WORK}\\mount\\DriveKit\\node.exe'`)
    expect(s).toContain(`-Destination '${WORK}\\mount\\DriveKit\\drivekit-cli.js'`)
    expect(s).toContain(`Set-Content -LiteralPath '${WORK}\\mount\\Windows\\System32\\startnet.cmd' -Encoding ASCII -Value @('@echo off', 'wpeinit',`)
    expect(s).toContain(`'"${DISM}" /Unmount-Image /MountDir:"${WORK}\\mount" /Commit'`)
    expect(s).toContain(`MakeWinPEMedia.cmd" /ISO /F "${WORK}" "D:\\Rescue\\DriveKit.iso"'`)
    expect(s).toContain('/Discard')
    expect(s).not.toContain('/UFD')
    expect(s).not.toContain('Get-Partition')
    // Steps run in order.
    const order = ['copype.cmd', '/Mount-Image', '/Add-Package', 'node.exe', 'startnet.cmd', '/Commit', '/ISO']
    const at = order.map((k) => s.indexOf(k))
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  })

  it('has a start-up menu that runs wpeinit and then the CLI', () => {
    expect(STARTNET_LINES[1]).toBe('wpeinit')
    expect(STARTNET_LINES).toContain('"%NODE%" "%CLI%" list')
    expect(STARTNET_LINES).toContain('"%NODE%" "%CLI%" scan "%d%" --out "%RESULTS%"')
    expect(STARTNET_LINES).toContain('"%NODE%" "%CLI%" recover "%RESULTS%" "%i%" "%o%"')
    // Embedded in single-quoted PowerShell strings, so it must not contain a single quote.
    expect(STARTNET_LINES.some((l) => l.includes("'"))).toBe(false)
  })

  it('rejects bad paths before any script is made', () => {
    expect(() => buildPlan(input({ target: { kind: 'iso', path: 'D:\\x.img' } }))).toThrow('.iso')
    expect(() => buildPlan(input({ target: { kind: 'iso', path: `${BUILD}\\out.iso` } }))).toThrow('outside the build folder')
    expect(() => buildPlan(input({ target: { kind: 'iso', path: "D:\\it's.iso" } }))).toThrow('quotes')
    expect(() => buildPlan(input({ nodeExe: 'C:\\x\\electron.exe' }))).toThrow('node.exe')
    expect(() => buildPlan(input({ cliJs: 'C:\\x\\cli.exe' }))).toThrow('.js')
    expect(() => buildPlan(input({ buildDir: 'C:\\' }))).toThrow()
    expect(() => buildPlan(input({ buildDir: 'C:\\Users\\a&b\\build' }))).toThrow('Build folder')
    expect(() => buildPlan(input({ adk: adkPaths('C:\\Kits%PATH%\\10') }))).toThrow()
    expect(() => buildPlan(input({ systemLetter: 'CC' }))).toThrow('system drive letter')
  })

  it.runIf(process.platform === 'win32')('produces a script PowerShell can parse (parsed only, never run)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'drivekit-plan-'))
    try {
      for (const [name, p] of [
        ['iso', plan],
        ['usb', buildPlan(usbInput())]
      ] as const) {
        const file = join(dir, `${name}.ps1`)
        // The same wrapping runElevatedPowerShell applies.
        await writeFile(file, `& { ${p.script} } *> $null`, 'utf8')
        const check = `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file.replace(/'/g, "''")}', [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { $_.Message }; exit 1 }`
        const out = await new Promise<{ code: number; text: string }>((resolve) =>
          execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], { windowsHide: true }, (err, stdout, stderr) => resolve({ code: err ? 1 : 0, text: stdout + stderr }))
        )
        expect(out, name).toEqual({ code: 0, text: '' })
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('USB plan', () => {
  it('erases only after re-checking the disk inside the elevated script', () => {
    const p = buildPlan(usbInput())
    expect(p.destructive).toBe(true)
    expect(p.steps.at(-2)!.title).toBe('ERASE disk 3 (E:) and make it bootable')
    expect(p.script).toContain(`MakeWinPEMedia.cmd" /UFD /F "${WORK}" E:'`)
    expect(p.script).toContain("$part = Get-Partition -DriveLetter 'E'")
    expect(p.script).toContain("$disk.Number -ne 3 -or [string]$disk.BusType -ne 'USB' -or $disk.IsSystem -or $disk.IsBoot -or [string]$vol.DriveType -ne 'Removable'")
    expect(p.script.indexOf('Get-Partition')).toBeLessThan(p.script.indexOf('copype.cmd'))
    expect(p.script).not.toContain('/ISO')
  })

  it('warns about big drives and other volumes on the same disk', () => {
    const p = buildPlan(usbInput({ disks: [{ ...stick, size: 64 * 1024 ** 3, letters: ['E', 'F'] }] }))
    expect(p.warnings.join('\n')).toContain('also has F:;')
    expect(p.warnings.join('\n')).toContain('32 GB')
  })

  it('refuses system, boot, fixed and unknown disks, bad letters and a wrong confirmation', () => {
    const cases: [Parameters<typeof usbInput>[0], string][] = [
      [{ letter: 'C', confirm: 'C' }, 'Invalid drive letter'],
      [{ letter: 'A', confirm: 'A' }, 'Invalid drive letter'],
      [{ letter: 'E;', confirm: 'E' }, 'Invalid drive letter'],
      [{ letter: 'E', confirm: '' }, 'Type the drive letter E'],
      [{ letter: 'E', confirm: 'F' }, 'Type the drive letter E'],
      [{ letter: 'F', confirm: 'F' }, 'is not a removable volume on disk 3'],
      [{ diskNumber: 0 }, 'not a removable USB drive'],
      [{ diskNumber: -1 }, 'Invalid disk number'],
      [{ disks: [{ ...stick, busType: 'SATA' }] }, 'not a USB drive'],
      [{ disks: [{ ...stick, isSystem: true }] }, 'running Windows'],
      [{ disks: [{ ...stick, isBoot: true }] }, 'running Windows'],
      [{ disks: [] }, 'not a removable USB drive']
    ]
    for (const [over, msg] of cases) expect(() => buildPlan(usbInput(over)), JSON.stringify(over)).toThrow(msg)
    expect(() => checkUsbTarget('D', 3, 'D', [{ ...stick, letters: ['D'] }], 'D')).toThrow('Windows drive')
    expect(() => buildPlan({ ...usbInput(), buildDir: 'E:\\build' })).toThrow('USB drive being erased')
  })

  it('offers only removable volumes on USB disks that are not system or boot disks', () => {
    const base = { name: 'x', size: 1, isSystem: false, isBoot: false }
    const disks = [
      { ...base, number: 0, busType: 'NVMe', partitions: [{ letter: 'C' }] },
      { ...base, number: 1, busType: 'USB', partitions: [{ letter: 'E' }, { letter: null }] },
      { ...base, number: 2, busType: 'USB', partitions: [{ letter: 'F' }] }, // external hard disk: Fixed
      { ...base, number: 3, busType: 'USB', isSystem: true, partitions: [{ letter: 'G' }] },
      { ...base, number: 4, busType: 'USB', partitions: [{ letter: null }] },
      { ...base, number: 5, busType: 'USB', partitions: [{ letter: 'H' }, { letter: 'I' }] } // mixed: left alone
    ]
    const types = { C: 'Fixed', E: 'Removable', F: 'Fixed', G: 'Removable', H: 'Removable', I: 'Fixed' }
    expect(usbCandidates(disks, types)).toEqual([{ diskNumber: 1, name: 'x', size: 1, busType: 'USB', isSystem: false, isBoot: false, letters: ['E'] }])
  })
})

describe('progress log', () => {
  it('reads the latest step, warnings and completion', () => {
    expect(parseProgress('')).toBeNull()
    expect(parseProgress('\uFEFFSTEP 1/16 Set up\r\nSTEP 2/16 Open\r\n')).toEqual({ step: 2, total: 16, title: 'Open', done: false, warnings: [] })
    expect(parseProgress('STEP 16/16 Clean up\nWARN dism stuck\nDONE\n')).toEqual({ step: 16, total: 16, title: 'Clean up', done: true, warnings: ['dism stuck'] })
  })
})
