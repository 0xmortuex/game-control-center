import { describe, expect, it } from 'vitest'
import { ADK_PACKAGE, ADK_WINGET_VERSION, WINPE_PACKAGE, checkWingetResult, installAdk, packagesToInstall, wingetArgs, type InstallDeps, type InstallProgress, type WingetRun } from '../../src/engine/bootable/adk-install'

function fakeWinget(results: (WingetRun | Error)[], calls: string[][] = []): InstallDeps {
  return {
    run: async (args, onLine) => {
      calls.push(args)
      const r = results.shift()
      if (!r) throw new Error('unexpected winget call')
      if (r instanceof Error) throw r
      onLine('Downloading https://go.microsoft.com/fwlink/?linkid=1')
      return r
    }
  }
}

const OK: WingetRun = { code: 0, output: 'Successfully installed' }

describe('ADK install: what to install', () => {
  it('installs the ADK first, then the add-on, only what is missing', () => {
    expect(packagesToInstall({ kitsRoot: null, deploymentTools: false, winpe: false })).toEqual([ADK_PACKAGE, WINPE_PACKAGE])
    expect(packagesToInstall({ kitsRoot: 'C:\\K\\', deploymentTools: true, winpe: false })).toEqual([WINPE_PACKAGE])
    expect(packagesToInstall({ kitsRoot: 'C:\\K\\', deploymentTools: false, winpe: true })).toEqual([ADK_PACKAGE])
    expect(packagesToInstall({ kitsRoot: 'C:\\K\\', deploymentTools: true, winpe: true })).toEqual([])
  })

  it('builds exact, pinned winget arguments with only the needed feature', () => {
    expect(ADK_WINGET_VERSION).toBe('10.1.26100.9457')
    expect(wingetArgs(ADK_PACKAGE)).toEqual([
      'install', '--id', 'Microsoft.WindowsADK', '--exact', '--source', 'winget', '--version', '10.1.26100.9457',
      '--skip-dependencies', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity',
      '--override', '/quiet /norestart /ceip off /features OptionId.DeploymentTools'
    ])
    const pe = wingetArgs(WINPE_PACKAGE)
    expect(pe.slice(0, 3)).toEqual(['install', '--id', 'Microsoft.WindowsADK.WinPEAddon'])
    expect(pe.at(-1)).toBe('/quiet /norestart /ceip off /features OptionId.WindowsPreinstallationEnvironment')
  })
})

describe('ADK install: results', () => {
  it('accepts exit code 0', () => {
    expect(() => checkWingetResult(ADK_PACKAGE, 0, '')).not.toThrow()
  })

  it('reports a declined UAC prompt', () => {
    expect(() => checkWingetResult(ADK_PACKAGE, 0x8a150011, 'Installer failed with exit code: 1223')).toThrow('administrator permission was declined')
    expect(() => checkWingetResult(ADK_PACKAGE, 0x8a150011 - 2 ** 32, 'Installer failed with exit code: 2147943623')).toThrow('declined')
    expect(() => checkWingetResult(ADK_PACKAGE, 0x8a15010c, '')).toThrow('declined')
  })

  it('reports the installer exit code and output tail', () => {
    expect(() => checkWingetResult(WINPE_PACKAGE, 0x8a150011, 'line\nInstaller failed with exit code: 1603')).toThrow(/Windows PE add-on failed: the installer exited with code 1603 \(0x643\)[\s\S]*Last output/)
  })

  it('reports winget exit codes when there is no installer code', () => {
    expect(() => checkWingetResult(ADK_PACKAGE, 0x8a150014, '')).toThrow('could not find Microsoft.WindowsADK')
    expect(() => checkWingetResult(ADK_PACKAGE, 0x8a15002b - 2 ** 32, '')).toThrow('winget exited with code 0x8A15002B')
  })
})

describe('ADK install: running', () => {
  it('runs each package in order and reports progress', async () => {
    const calls: string[][] = []
    const seen: InstallProgress[] = []
    await installAdk([ADK_PACKAGE, WINPE_PACKAGE], (p) => seen.push(p), fakeWinget([OK, OK], calls))
    expect(calls.map((c) => c[2])).toEqual(['Microsoft.WindowsADK', 'Microsoft.WindowsADK.WinPEAddon'])
    expect(seen[0]).toEqual({ step: 1, total: 2, label: ADK_PACKAGE.label })
    expect(seen.some((p) => p.step === 2 && p.line?.startsWith('Downloading'))).toBe(true)
  })

  it('stops at the first failure', async () => {
    const calls: string[][] = []
    await expect(installAdk([ADK_PACKAGE, WINPE_PACKAGE], () => {}, fakeWinget([{ code: 0x8a150011, output: 'Installer failed with exit code: 1603' }, OK], calls))).rejects.toThrow('code 1603')
    expect(calls).toHaveLength(1)
  })

  it('says so when winget is missing', async () => {
    const enoent = Object.assign(new Error('spawn winget.exe ENOENT'), { code: 'ENOENT' })
    await expect(installAdk([ADK_PACKAGE], () => {}, fakeWinget([enoent]))).rejects.toThrow('winget was not found')
  })

  it('refuses when nothing is missing', async () => {
    await expect(installAdk([], () => {}, fakeWinget([]))).rejects.toThrow('already installed')
  })
})
