/**
 * The gate in front of PresentMon: a wrong hash, a bad signature or a missing file must refuse,
 * and only the verified copy's path is ever returned.
 */
import { describe, expect, it } from 'vitest'
import {
  checkSignature,
  copyPath,
  parseSignatureJson,
  preparePresentMon,
  PRESENTMON_SHA256,
  PresentMonRefusedError,
  shippedPresentMonPath,
  signatureScript,
  type GateDeps,
  type SignatureInfo
} from '../src/main/overlay/presentmon-gate'

const GOOD_SIG: SignatureInfo = { status: 'Valid', subject: 'CN=Intel Corporation, O=Intel Corporation, S=California, C=US' }
const SRC = 'C:\\app\\resources\\presentmon\\PresentMon.exe'
const DIR = 'C:\\Program Files\\GameControlCenter-helper\\presentmon'

function fakes(over: { sourceHash?: string; copyHash?: string; sig?: SignatureInfo; sourceExists?: boolean; existingCopy?: string | null; hardenFails?: boolean } = {}) {
  const files = new Map<string, string>() // path -> content hash
  if (over.sourceExists !== false) files.set(SRC, over.sourceHash ?? PRESENTMON_SHA256)
  if (over.existingCopy !== undefined && over.existingCopy !== null) files.set(copyPath(DIR), over.existingCopy)
  const log: string[] = []
  const deps: GateDeps = {
    sourceFile: SRC,
    targetDir: DIR,
    exists: (f) => files.has(f),
    mkdir: (d) => void log.push(`mkdir ${d}`),
    copy: (from, to) => {
      log.push(`copy ${from} -> ${to}`)
      files.set(to, over.copyHash ?? (files.get(from) as string))
    },
    rename: (from, to) => {
      log.push(`rename ${from} -> ${to}`)
      files.set(to, files.get(from) as string)
      files.delete(from)
    },
    remove: (f) => {
      log.push(`remove ${f}`)
      files.delete(f)
    },
    harden: async (d) => {
      if (over.hardenFails) throw new Error('icacls failed (exit 5)')
      log.push(`harden ${d}`)
    },
    sha256: (f) => {
      log.push(`hash ${f}`)
      const h = files.get(f)
      if (h === undefined) throw new Error(`no file ${f}`)
      return h
    },
    signature: async (f) => {
      log.push(`signature ${f}`)
      return over.sig ?? GOOD_SIG
    }
  }
  return { deps, log, files }
}

describe('PresentMon gate', () => {
  it('copies into the admin-only folder, verifies the COPY, and returns its path', async () => {
    const { deps, log } = fakes()
    const exe = await preparePresentMon(deps)
    expect(exe).toBe(copyPath(DIR))
    expect(exe.startsWith(DIR)).toBe(true)
    // folder is created and locked down before anything is copied into it
    expect(log.indexOf(`harden ${DIR}`)).toBeGreaterThan(log.indexOf(`mkdir ${DIR}`))
    expect(log.findIndex((l) => l.startsWith('copy '))).toBeGreaterThan(log.indexOf(`harden ${DIR}`))
    // the file that was verified last is the one returned
    expect(log.filter((l) => l.startsWith('hash ')).at(-1)).toBe(`hash ${exe}`)
    expect(log.at(-1)).toBe(`signature ${exe}`)
  })

  it('refuses a shipped file with a different hash (and copies nothing)', async () => {
    const { deps, log } = fakes({ sourceHash: 'f'.repeat(64) })
    await expect(preparePresentMon(deps)).rejects.toThrow(PresentMonRefusedError)
    await expect(preparePresentMon(deps)).rejects.toThrow(/not the PresentMon 2\.6\.0 this app was built with/)
    expect(log.some((l) => l.startsWith('copy '))).toBe(false)
  })

  it('refuses when the copy does not match (a swapped file, a damaged copy)', async () => {
    const { deps } = fakes({ copyHash: 'e'.repeat(64) })
    await expect(preparePresentMon(deps)).rejects.toThrow(/copy of PresentMon in the helper folder is not the PresentMon/)
  })

  it('replaces a stale or tampered copy that is already in the folder', async () => {
    const { deps, log, files } = fakes({ existingCopy: 'd'.repeat(64) })
    const exe = await preparePresentMon(deps)
    expect(files.get(exe)).toBe(PRESENTMON_SHA256)
    expect(log.some((l) => l.startsWith('copy '))).toBe(true)
  })

  it('reuses a good copy without copying again', async () => {
    const { deps, log } = fakes({ existingCopy: PRESENTMON_SHA256 })
    await preparePresentMon(deps)
    expect(log.some((l) => l.startsWith('copy '))).toBe(false)
  })

  it('refuses a bad signature, an unsigned file and another signer', async () => {
    for (const sig of [
      { status: 'HashMismatch', subject: GOOD_SIG.subject },
      { status: 'NotSigned', subject: null },
      { status: 'Valid', subject: 'CN=Evil Corp, O=Evil Corp, C=US' },
      { status: 'Valid', subject: 'CN=Intel Corporation Fake, O=Not Intel Corporation, C=US' }
    ]) {
      await expect(preparePresentMon(fakes({ sig }).deps)).rejects.toThrow(PresentMonRefusedError)
    }
    expect(() => checkSignature({ status: 'HashMismatch', subject: GOOD_SIG.subject })).toThrow(/HashMismatch/)
  })

  it('refuses when the folder cannot be locked down', async () => {
    await expect(preparePresentMon(fakes({ hardenFails: true }).deps)).rejects.toThrow(/icacls failed/)
  })

  it('names a missing shipped file', async () => {
    await expect(preparePresentMon(fakes({ sourceExists: false }).deps)).rejects.toThrow(/missing from the app's files/)
  })
})

describe('signature helpers', () => {
  it('parses the script output and rejects junk', () => {
    expect(parseSignatureJson('{"status":"Valid","subject":"CN=Intel Corporation, O=Intel Corporation"}')).toEqual({ status: 'Valid', subject: 'CN=Intel Corporation, O=Intel Corporation' })
    expect(parseSignatureJson('{"status":"NotSigned","subject":null}')).toEqual({ status: 'NotSigned', subject: null })
    expect(() => parseSignatureJson('boom')).toThrow(/unreadable/)
    expect(() => parseSignatureJson('{}')).toThrow(/no status/)
  })

  it('quotes the path as a literal', () => {
    expect(signatureScript("C:\\a'b\\PresentMon.exe")).toContain("-LiteralPath 'C:\\a''b\\PresentMon.exe'")
  })
})

describe('where the shipped file is', () => {
  it('is next to the installed app, or in the repo resources folder in development', () => {
    expect(shippedPresentMonPath({ defaultApp: false, resourcesPath: 'C:\\Program Files\\GCC\\resources', argv: [] })).toBe('C:\\Program Files\\GCC\\resources\\presentmon\\PresentMon.exe'.replace(/\\/g, '\\'))
    const dev = shippedPresentMonPath({ defaultApp: true, resourcesPath: 'C:\\electron\\resources', argv: ['C:\\electron\\electron.exe', 'C:\\repo', '--admin-helper'] })
    expect(dev).toBe('C:\\repo\\resources\\presentmon\\PresentMon.exe')
    expect(() => shippedPresentMonPath({ defaultApp: true, resourcesPath: 'x', argv: ['electron.exe', '--admin-helper'] })).toThrow(/app folder/)
  })
})
