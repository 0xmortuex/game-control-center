import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { adkPaths } from '../../src/engine/bootable/adk'
import { buildPlan, checkUsbTarget, parseProgress, STARTNET_LINES, usbCandidates, validateIdentity, validateLetter, validatePath, WORK, type DiskIdentity, type PlanInput, type UsbCandidate } from '../../src/engine/bootable/plan'
import { encodeCommand, PREAMBLE } from '../../src/main/elevated'

const ROOT = 'C:\\Program Files (x86)\\Windows Kits\\10\\'
const BUILD = 'C:\\Users\\Fadi\\AppData\\Roaming\\drivekit\\bootable\\build'
const DISM = `${ROOT}Assessment and Deployment Kit\\Deployment Tools\\amd64\\DISM\\dism.exe`

const UID = 'USBSTOR\\DISK&VEN_SANDISK&PROD_CRUZER\\4C530001'
const stick: UsbCandidate = { diskNumber: 3, name: 'SanDisk Cruzer', size: 16 * 1024 ** 3, uniqueId: UID, serialNumber: '4C530001', busType: 'USB', isSystem: false, isBoot: false, letters: ['E'] }
const stickId: DiskIdentity = { uniqueId: UID, serialNumber: '4C530001', size: 16 * 1024 ** 3 }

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

const usbInput = (over: Partial<{ letter: string; diskNumber: number; confirm: string; identity: DiskIdentity; disks: UsbCandidate[] }> = {}) =>
  input({ target: { kind: 'usb', letter: over.letter ?? 'E', diskNumber: over.diskNumber ?? 3, confirm: over.confirm ?? 'E', identity: over.identity ?? stickId }, usbDisks: over.disks ?? [stick] })

/** Parse errors of a generated script, wrapped the way runElevatedPowerShell runs it (parsed only, never run). */
function parseErrors(script: string): string[] {
  const src = `${PREAMBLE}\r\n& { ${script} } *> $null`
  const check = `$e = $null; [void][Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodeCommand(src)}')), [ref]$null, [ref]$e); $e | ForEach-Object { $_.Message }`
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], { encoding: 'utf8', windowsHide: true })
  return out.split(/\r?\n/).filter(Boolean)
}

/** Every file the script runs through cmd.exe (Run), and every .cmd path that appears anywhere in it. */
function executedPaths(script: string) {
  return {
    runCalls: [...script.matchAll(/^\s*Run '([^']+)'/gm)].map((m) => m[1]!),
    runHelper: /function Run\(\[string\]\$name, \[string\[\]\]\$body\) \{ \$f = Join-Path \$DkWork \(\$name \+ '\.cmd'\)/.test(script),
    nativeCalls: [...script.matchAll(/Invoke-DkNative -File (\S+)/g)].map((m) => m[1]!),
    directCalls: [...script.matchAll(/(^|[;{]\s*)& (?!\{)(\S+)/gm)].map((m) => m[2]!)
  }
}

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
    expect(WORK).toBe('%DK_WORK%')
    // The elevated script logs inside its admin-only work folder, never into the user's build folder.
    expect(plan.progressLog).toBe('progress.log')
    expect(plan.script).toContain("$log = Join-Path $DkWork 'progress.log'")
    expect(plan.script).not.toContain(`${BUILD}\\progress.log`)
  })

  it('generates the documented commands', () => {
    const s = plan.script
    expect(s).toContain(`'call "${ROOT}Assessment and Deployment Kit\\Deployment Tools\\DandISetEnv.bat"'`)
    expect(s).toContain(`'call "${ROOT}Assessment and Deployment Kit\\Windows Preinstallation Environment\\copype.cmd" amd64 "${WORK}"'`)
    expect(s).toContain(`'"${DISM}" /Mount-Image /ImageFile:"${WORK}\\media\\sources\\boot.wim" /Index:1 /MountDir:"${WORK}\\mount"'`)
    expect(s).toContain(`/Add-Package /PackagePath:"${ROOT}Assessment and Deployment Kit\\Windows Preinstallation Environment\\amd64\\WinPE_OCs\\WinPE-PowerShell.cab"`)
    expect(s).toContain(`Copy-Item -LiteralPath 'C:\\Program Files\\nodejs\\node.exe' -Destination (Join-Path $dkDir 'node.exe')`)
    expect(s).toContain(`-Destination (Join-Path $dkDir 'drivekit-cli.js')`)
    expect(s).toContain(`Set-Content -LiteralPath (Join-Path $mount 'Windows\\System32\\startnet.cmd') -Encoding ASCII -Value @('@echo off', 'wpeinit',`)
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

  it.runIf(process.platform === 'win32')('produces scripts PowerShell can parse (parsed only, never run)', () => {
    expect(parseErrors(plan.script)).toEqual([])
    expect(parseErrors(buildPlan(usbInput()).script)).toEqual([])
    // A unique ID with a quote stays inside its string literal.
    const odd = { ...stick, uniqueId: "a'b" }
    expect(parseErrors(buildPlan(usbInput({ disks: [odd], identity: { ...stickId, uniqueId: "a'b" } })).script)).toEqual([])
  })
})

describe('nothing the elevated script executes lives outside $DkWork', () => {
  for (const [name, mk] of [
    ['iso', () => buildPlan(input())],
    ['usb', () => buildPlan(usbInput())]
  ] as const) {
    it(name, () => {
      const s = mk().script
      const x = executedPaths(s)
      // Every helper .cmd is written to and run from $DkWork by the elevated script itself.
      expect(x.runHelper).toBe(true)
      expect(x.runCalls).toEqual(['copype', 'mount', ...Array.from({ length: 8 }, (_, k) => `package${k + 1}`), 'unmount', 'media'])
      // Native tools run through Invoke-DkNative only: cmd.exe from System32 and DISM from the ADK.
      expect(x.nativeCalls.sort()).toEqual(['$cmdExe', '$dism'])
      expect(s).toContain(`$cmdExe = Join-Path $env:SystemRoot 'System32\\cmd.exe'`)
      expect(x.directCalls).toEqual([])
      // The WinPE working folder (mounted by DISM, read by MakeWinPEMedia) is under $DkWork too.
      expect(s).toContain(`$work = Join-Path $DkWork 'winpe'`)
      expect(s).toContain('$env:DK_WORK = $work')
      // The elevated script never touches the user build folder: not to run, mount or even log.
      expect(s.split(BUILD).length - 1).toBe(0)
      expect(s).toContain("$log = Join-Path $DkWork 'progress.log'")
      // The .cmd helper bodies only name the working folder through %DK_WORK%.
      for (const m of s.matchAll(/^\s*Run '[^']+' @\((.*)\)$/gm)) expect(m[1]!).not.toContain(BUILD)
    })
  }
})

describe('USB plan', () => {
  it('re-checks the confirmed disk identity after every build step and immediately before erasing', () => {
    const p = buildPlan(usbInput())
    expect(p.destructive).toBe(true)
    expect(p.usbDisk).toEqual(stick)
    expect(p.steps.at(-2)!.title).toBe('ERASE disk 3 (E:) and make it bootable')
    const s = p.script
    expect(s).toContain(`MakeWinPEMedia.cmd" /UFD /F "${WORK}" E:'`)
    expect(s).toContain("$part = Get-Partition -DriveLetter 'E'")
    expect(s).toContain(`if ([string]$disk.UniqueId -cne 'USBSTOR\\DISK&VEN_SANDISK&PROD_CRUZER\\4C530001' -or [uint64]$disk.Size -ne ${16 * 1024 ** 3} -or [string]$disk.BusType -ne 'USB' -or $disk.IsSystem -or $disk.IsBoot -or [string]$vol.DriveType -ne 'Removable')`)
    const lines = s.split('\r\n')
    const media = lines.findIndex((l) => l.startsWith("  Run 'media'"))
    const tryAt = lines.indexOf('try {')
    const finallyAt = lines.indexOf('} finally {')
    // Inside the try, the line right before the media step is the identity check...
    expect(lines[media - 1]).toBe('  Assert-DkUsb')
    expect(media).toBeGreaterThan(tryAt)
    expect(media).toBeLessThan(finallyAt)
    // ...and it comes after every build step (copype, mount, packages, copies, startnet, unmount).
    const lastBuild = Math.max(...['copype', 'mount', 'package8', 'unmount'].map((n) => lines.findIndex((l) => l.startsWith(`  Run '${n}'`))), lines.findIndex((l) => l.includes('startnet.cmd')))
    expect(lastBuild).toBeGreaterThan(tryAt)
    expect(media - 1).toBeGreaterThan(lastBuild)
    // A quick check before the build too, so a missing stick fails early.
    expect(lines.indexOf('Assert-DkUsb')).toBeLessThan(tryAt)
    expect(s).not.toContain('/ISO')
  })

  it('refuses when the disk is no longer the one the user confirmed (fakes, no system access)', () => {
    const swapped: [Partial<DiskIdentity>, string][] = [
      [{ uniqueId: 'USBSTOR\\OTHER' }, 'no longer the USB drive you chose'],
      [{ serialNumber: 'X' }, 'no longer the USB drive you chose'],
      [{ size: 32 * 1024 ** 3 }, 'no longer the USB drive you chose']
    ]
    for (const [diff, msg] of swapped) {
      // The live disk differs from the confirmed identity.
      expect(() => checkUsbTarget('E', 3, 'E', stickId, [{ ...stick, ...diff }], 'C'), JSON.stringify(diff)).toThrow(msg)
      expect(() => buildPlan(usbInput({ disks: [{ ...stick, ...diff }] })), JSON.stringify(diff)).toThrow(msg)
    }
    expect(checkUsbTarget('E', 3, 'E', stickId, [stick], 'C')).toBe(stick)
    // Identities that can't be trusted or embedded are refused.
    for (const bad of [null, {}, { ...stickId, uniqueId: '' }, { ...stickId, uniqueId: 'a\u2019b' }, { ...stickId, uniqueId: 'a\nb' }, { ...stickId, size: 0 }, { ...stickId, size: 1.5 }, { ...stickId, serialNumber: 7 }]) {
      expect(() => validateIdentity(bad), JSON.stringify(bad)).toThrow()
      expect(() => checkUsbTarget('E', 3, 'E', bad as DiskIdentity, [stick], 'C'), JSON.stringify(bad)).toThrow()
    }
    // A live disk that reports no usable unique ID is refused even if the window claims it matches.
    expect(() => checkUsbTarget('E', 3, 'E', stickId, [{ ...stick, uniqueId: '' }], 'C')).toThrow('unique ID')
  })

  it('warns about big drives and other volumes on the same disk', () => {
    const p = buildPlan(usbInput({ disks: [{ ...stick, size: 64 * 1024 ** 3, letters: ['E', 'F'] }], identity: { ...stickId, size: 64 * 1024 ** 3 } }))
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
    expect(() => checkUsbTarget('D', 3, 'D', stickId, [{ ...stick, letters: ['D'] }], 'D')).toThrow('Windows drive')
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
    const ids = Object.fromEntries([0, 1, 2, 3, 4, 5].map((n) => [n, { uniqueId: `id${n}`, serialNumber: `s${n}`, size: 1 }]))
    expect(usbCandidates(disks, types, ids)).toEqual([{ diskNumber: 1, name: 'x', size: 1, uniqueId: 'id1', serialNumber: 's1', busType: 'USB', isSystem: false, isBoot: false, letters: ['E'] }])
    // No identity, an empty unique ID, or a size that changed between the two queries: not offered.
    expect(usbCandidates(disks, types, {})).toEqual([])
    expect(usbCandidates(disks, types, { ...ids, 1: { uniqueId: '', serialNumber: '', size: 1 } })).toEqual([])
    expect(usbCandidates(disks, types, { ...ids, 1: { uniqueId: 'id1', serialNumber: '', size: 2 } })).toEqual([])
  })
})

describe('progress log', () => {
  it('reads the latest step, warnings and completion', () => {
    expect(parseProgress('')).toBeNull()
    expect(parseProgress('\uFEFFSTEP 1/16 Set up\r\nSTEP 2/16 Open\r\n')).toEqual({ step: 2, total: 16, title: 'Open', done: false, warnings: [] })
    expect(parseProgress('STEP 16/16 Clean up\nWARN dism stuck\nDONE\n')).toEqual({ step: 16, total: 16, title: 'Clean up', done: true, warnings: ['dism stuck'] })
  })
})

describe('plan id stability', () => {
  it('the script (and so the plan id) does not depend on how the confirmation was typed', () => {
    const a = buildPlan(usbInput({ confirm: 'E' })).script
    expect(buildPlan(usbInput({ confirm: 'e:' })).script).toBe(a)
    expect(buildPlan(usbInput({ confirm: ' E ' })).script).toBe(a)
  })

  it('a different disk identity changes the script', () => {
    const a = buildPlan(usbInput()).script
    const other = { ...stickId, uniqueId: stickId.uniqueId + 'X' }
    const otherStick = { ...stick, uniqueId: other.uniqueId }
    expect(buildPlan(usbInput({ identity: other, disks: [otherStick] })).script).not.toBe(a)
  })
})
