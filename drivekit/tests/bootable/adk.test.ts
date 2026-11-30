import { describe, expect, it } from 'vitest'
import { adkPaths, detectAdk, findNode, parseKitsRoot, type AdkDeps, type ExecResult } from '../../src/engine/bootable/adk'

const ROOT = 'C:\\Program Files (x86)\\Windows Kits\\10\\'
const REG_OK = `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows Kits\\Installed Roots\r\n    KitsRoot10    REG_SZ    ${ROOT}\r\n\r\n`
const REG_MISSING: ExecResult = { code: 1, stdout: '', stderr: 'ERROR: The system was unable to find the specified registry key or value.\r\n' }

function deps(o: { reg32?: ExecResult; reg64?: ExecResult; files?: (p: string) => boolean; calls?: string[][] }): AdkDeps {
  return {
    exec: async (file, args) => {
      o.calls?.push([file, ...args])
      if (file !== 'reg.exe') throw new Error(`unexpected exec ${file}`)
      return (args.includes('/reg:32') ? o.reg32 : o.reg64) ?? REG_MISSING
    },
    exists: async (p) => (o.files ?? (() => true))(p)
  }
}

describe('ADK detection', () => {
  it('finds an installed ADK with the WinPE add-on at the standard paths', async () => {
    const calls: string[][] = []
    const s = await detectAdk(deps({ reg32: { code: 0, stdout: REG_OK, stderr: '' }, calls }))
    expect(calls[0]).toEqual(['reg.exe', 'query', 'HKLM\\SOFTWARE\\Microsoft\\Windows Kits\\Installed Roots', '/v', 'KitsRoot10', '/reg:32'])
    expect(s).toMatchObject({ kitsRoot: ROOT, deploymentTools: true, winpe: true, missing: [] })
    expect(s.paths!.dandISetEnv).toBe(`${ROOT}Assessment and Deployment Kit\\Deployment Tools\\DandISetEnv.bat`)
    expect(s.paths!.winpeWim).toBe(`${ROOT}Assessment and Deployment Kit\\Windows Preinstallation Environment\\amd64\\en-us\\winpe.wim`)
    expect(s.paths!.copype).toBe(`${ROOT}Assessment and Deployment Kit\\Windows Preinstallation Environment\\copype.cmd`)
    expect(s.paths!.makeWinPEMedia).toBe(`${ROOT}Assessment and Deployment Kit\\Windows Preinstallation Environment\\MakeWinPEMedia.cmd`)
    expect(s.paths!.dism).toBe(`${ROOT}Assessment and Deployment Kit\\Deployment Tools\\amd64\\DISM\\dism.exe`)
  })

  it('reports "not installed" when the registry value is absent in both views', async () => {
    const calls: string[][] = []
    const s = await detectAdk(deps({ calls }))
    expect(calls.map((c) => c.at(-1))).toEqual(['/reg:32', '/reg:64'])
    expect(s).toEqual({ kitsRoot: null, deploymentTools: false, winpe: false, paths: null, missing: ['Windows ADK (registry value KitsRoot10)'] })
  })

  it('uses the 64-bit view when the 32-bit one has no value', async () => {
    const s = await detectAdk(deps({ reg64: { code: 0, stdout: REG_OK, stderr: '' } }))
    expect(s.kitsRoot).toBe(ROOT)
  })

  it('detects the ADK without the WinPE add-on', async () => {
    const s = await detectAdk(deps({ reg32: { code: 0, stdout: REG_OK, stderr: '' }, files: (p) => !p.includes('Windows Preinstallation Environment') }))
    expect(s.deploymentTools).toBe(true)
    expect(s.winpe).toBe(false)
    expect(s.missing).toContain(`${ROOT}Assessment and Deployment Kit\\Windows Preinstallation Environment\\amd64\\en-us\\winpe.wim`)
    expect(s.missing.some((m) => m.endsWith('WinPE-PowerShell_en-us.cab'))).toBe(true)
  })

  it('detects a registry entry left behind without the Deployment Tools', async () => {
    const s = await detectAdk(deps({ reg32: { code: 0, stdout: REG_OK, stderr: '' }, files: () => false }))
    expect(s).toMatchObject({ kitsRoot: ROOT, deploymentTools: false, winpe: false })
  })

  it('raises unexpected reg.exe failures instead of hiding them', async () => {
    await expect(detectAdk(deps({ reg32: { code: 5, stdout: '', stderr: 'ERROR: Access is denied.' } }))).rejects.toThrow('reg query failed (exit 5)')
    await expect(detectAdk(deps({ reg32: { code: 0, stdout: 'garbage', stderr: '' } }))).rejects.toThrow('Unexpected answer')
  })

  it('parses REG_SZ and REG_EXPAND_SZ values', () => {
    expect(parseKitsRoot(REG_OK)).toBe(ROOT)
    expect(parseKitsRoot('    KitsRoot10    REG_EXPAND_SZ    D:\\Kits\\10\\')).toBe('D:\\Kits\\10\\')
    expect(parseKitsRoot('nothing')).toBeNull()
    expect(adkPaths('D:\\Kits\\10').kitsRoot).toBe('D:\\Kits\\10\\')
  })
})

describe('Node runtime detection', () => {
  const nodeDeps = (present: string, version: ExecResult): AdkDeps => ({
    exec: async (file, args) => {
      expect(file).toBe(present)
      expect(args).toEqual(['--version'])
      return version
    },
    exists: async (p) => p === present
  })

  it('finds node.exe on PATH and reads its version', async () => {
    const n = await findNode('C:\\Windows\\system32;relative\\dir;"C:\\Program Files\\nodejs";', nodeDeps('C:\\Program Files\\nodejs\\node.exe', { code: 0, stdout: 'v22.11.0\r\n', stderr: '' }))
    expect(n).toEqual({ path: 'C:\\Program Files\\nodejs\\node.exe', version: 'v22.11.0', supported: true })
  })

  it('marks old Node versions as unsupported and reports none when absent', async () => {
    expect((await findNode('C:\\old', nodeDeps('C:\\old\\node.exe', { code: 0, stdout: 'v16.20.0', stderr: '' })))!.supported).toBe(false)
    expect(await findNode('C:\\nothing', nodeDeps('X:\\node.exe', { code: 0, stdout: '', stderr: '' }))).toBeNull()
  })

  it('raises when node.exe gives an unexpected answer', async () => {
    await expect(findNode('C:\\n', nodeDeps('C:\\n\\node.exe', { code: 1, stdout: '', stderr: 'boom' }))).rejects.toThrow('did not answer as expected')
  })
})
