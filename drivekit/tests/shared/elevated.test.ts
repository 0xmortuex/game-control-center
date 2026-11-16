import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { buildBootstrap, buildLauncher, decodeText, encodeCommand, PREAMBLE, TAMPERED, UAC_DECLINED } from '../../src/main/elevated'

const HASH = 'a'.repeat(64)
const ID = '0123456789abcdef'

/** Parses PowerShell source with the real parser (never runs it) and returns the error messages. */
function parseErrors(src: string): string[] {
  const check = `$e = $null; [void][Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodeCommand(src)}')), [ref]$null, [ref]$e); $e | ForEach-Object { $_.Message }`
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], { encoding: 'utf8' })
  return out.split(/\r?\n/).filter(Boolean)
}

describe('elevated task output decoding', () => {
  it('reads UTF-16LE (PowerShell *> redirection), UTF-8 with BOM and plain UTF-8', () => {
    const text = 'Disk 2 bereit: Größe ✓'
    expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]))).toBe(text)
    expect(decodeText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]))).toBe(text)
    expect(decodeText(Buffer.from(text, 'utf8'))).toBe(text)
  })
})

describe('elevated bootstrap', () => {
  const boot = buildBootstrap("C:\\Users\\O'Brien\\AppData\\Local\\Temp\\drivekit-elev-x\\task.ps1", HASH, ID)

  it('checks the staged script hash before running the in-memory copy', () => {
    const hashCheck = boot.indexOf(`if ($hash -ne '${HASH}')`)
    const run = boot.indexOf('[ScriptBlock]::Create')
    expect(hashCheck).toBeGreaterThan(0)
    expect(run).toBeGreaterThan(hashCheck)
    expect(boot).toContain(`exit ${TAMPERED}`)
    // The script bytes are read once; the hash and the run both use that same buffer.
    expect(boot.match(/ReadAllBytes/g)).toHaveLength(1)
  })

  it('works in a fresh admin-locked folder that nobody else could have created', () => {
    expect(boot).toContain(`'run-${ID}'`)
    expect(boot).toMatch(/New-Item -ItemType Directory -Path \$work \| Out-Null/) // no -Force: fails if it already exists
    // The whole DACL is replaced (not patched with icacls /grant:r), then read back and checked.
    expect(boot).toContain('SetAccessRuleProtection($true, $false)')
    expect(boot).toContain('Set-Acl -LiteralPath $p -AclObject $acl')
    expect(boot).toContain('GetAccessRules($true, $true')
    expect(boot).not.toContain('icacls')
    expect(boot).toContain("GetOwner([Security.Principal.SecurityIdentifier])")
  })

  it('quotes the staged path safely and parses without errors', () => {
    expect(boot).toContain("O''Brien")
    expect(parseErrors(boot)).toEqual([])
    expect(parseErrors(buildLauncher(boot))).toEqual([])
    expect(parseErrors(PREAMBLE)).toEqual([])
  })

  it('detects a declined UAC prompt by error code, not by English text', () => {
    const l = buildLauncher(boot)
    expect(l).toContain(`NativeErrorCode -eq ${UAC_DECLINED}`)
    expect(l).not.toMatch(/cancel/i)
  })

  it('fits within the Windows command-line limit', () => {
    expect(encodeCommand(buildLauncher(boot)).length).toBeLessThan(32000)
  })

  it('rejects malformed hashes and ids', () => {
    expect(() => buildBootstrap('x', 'zz', ID)).toThrow(/hash/)
    expect(() => buildBootstrap('x', HASH, "a'; evil")).toThrow(/run id/)
  })
})
