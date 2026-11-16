import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { detect, detectType, writeUnique } from '../../src/engine/repair'
import type { FileReport, RunResult } from '../../src/main/modules/repair/protocol'
import { makeJpeg, makeMp4, makePdf, makePng, makeZip, PDF_OBJECTS } from './samples'

const openDialog = vi.fn()
const appEvents = vi.hoisted(() => new Map<string, () => void>())
vi.mock('electron', () => ({
  app: { on: (ev: string, fn: () => void) => appEvents.set(ev, fn) },
  dialog: { showOpenDialog: (...a: unknown[]) => openDialog(...a) },
  shell: { openPath: async () => '' }
}))
// electron-vite resolves `worker?modulePath` at build time; here the same worker.ts is bundled with esbuild.
vi.mock('../../src/main/modules/repair/worker-path', async () => {
  const { build } = await import('esbuild')
  const { mkdtemp } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const out = join(await mkdtemp(join(tmpdir(), 'drivekit-repair-worker-')), 'worker.cjs')
  const entry = fileURLToPath(new URL('../../src/main/modules/repair/worker.ts', import.meta.url))
  await build({ entryPoints: [entry], outfile: out, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' })
  return { default: out }
})

const { register } = await import('../../src/main/modules/repair')

describe('detection', () => {
  it('detects every format by magic bytes', () => {
    expect(detectType(makeJpeg())).toBe('jpeg')
    expect(detectType(makePng().png)).toBe('png')
    expect(detectType(makeZip([{ name: 'a.txt', data: Buffer.from('a'), method: 0 }]).zip)).toBe('zip')
    expect(detectType(makePdf(PDF_OBJECTS))).toBe('pdf')
    expect(detectType(makeMp4().mp4)).toBe('mp4')
    expect(detectType(Buffer.from('hello'))).toBeNull()
  })

  it('falls back to the extension when the magic bytes are gone, and says so', () => {
    const jpg = makeJpeg()
    jpg.fill(0, 0, 4)
    expect(detect(jpg, '.JPG')).toEqual({ kind: 'jpeg', label: 'JPEG', fromExtension: true })
    expect(detect(Buffer.from('xyz'), '.txt').kind).toBeNull()
  })
})

describe('repair module (main side)', () => {
  let dir: string
  const handlers = new Map<string, (...a: unknown[]) => unknown>()
  const events: unknown[] = []

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'drivekit-repair-'))
    register({
      handle: (ch, fn) => handlers.set(ch, fn),
      send: (_e, d) => events.push(d),
      window: () => null,
      elevated: false,
      dataDir: join(dir, 'data')
    })
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const call = <T>(ch: string, ...a: unknown[]) => handlers.get(ch)!(...a) as Promise<T>
  /** Simulates the user choosing `paths` in the next open dialog the handler shows. */
  const picks = async <T>(ch: string, paths: string[]) => {
    openDialog.mockResolvedValueOnce({ canceled: false, filePaths: paths })
    return call<T>(ch)
  }
  const pickFiles = (...paths: string[]) => picks<string[]>('repair:pick-files', paths)
  const pickReference = (path: string) => picks<string | null>('repair:pick-reference', [path])
  const pickFolder = (path: string) => picks<string | null>('repair:pick-folder', [path])

  it('validates inputs', async () => {
    await expect(call('repair:analyze', 'not a list')).rejects.toThrow(/list of files/)
    await expect(call('repair:analyze', [42])).rejects.toThrow(/file paths/)
    await pickFiles(join(dir, 'missing.png'), dir)
    const [r, d] = await call<FileReport[]>('repair:analyze', [join(dir, 'missing.png'), dir])
    expect(r!.error).toMatch(/Cannot open/)
    expect(d!.error).toMatch(/not a regular file/)
    await expect(call('repair:run', { files: [dir], outDir: join(dir, 'nope') })).rejects.toThrow(/output folder/)
    await expect(call('repair:read-file', join(dir, 'anything'))).rejects.toThrow(/Only picked or repaired/)
  })

  it('only accepts files, reference photos and output folders chosen in its dialogs', async () => {
    const secret = join(dir, 'secret.pdf')
    const picked = join(dir, 'picked.pdf')
    const outA = join(dir, 'allow-out')
    await writeFile(secret, makePdf(PDF_OBJECTS))
    await writeFile(picked, makePdf(PDF_OBJECTS).subarray(0, 300))
    await mkdir(outA)
    // Nothing picked yet: every path from the window is refused before any file is opened.
    await expect(call('repair:analyze', [secret])).rejects.toThrow(/must be chosen with DriveKit's file dialog/)
    await pickFiles(picked)
    await expect(call('repair:analyze', [picked, secret])).rejects.toThrow(/file must be chosen/)
    await expect(call('repair:analyze', [picked], secret)).rejects.toThrow(/reference photo must be chosen/)
    await expect(call('repair:run', { files: [picked], outDir: outA })).rejects.toThrow(/output folder must be chosen/)
    await expect(call('repair:run', { files: [secret], outDir: outA })).rejects.toThrow(/file must be chosen/)
    await expect(call('repair:read-file', secret)).rejects.toThrow(/Only picked or repaired/)
    // A cancelled dialog adds nothing.
    openDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await call('repair:pick-folder')).toBeNull()
    await expect(call('repair:run', { files: [picked], outDir: outA })).rejects.toThrow(/output folder must be chosen/)
    // Once chosen, the same paths work.
    await pickFolder(outA)
    const [res] = await call<RunResult[]>('repair:run', { files: [picked], outDir: outA })
    expect(res!.status).toBe('repaired')
    expect(await readdir(outA)).toEqual(['picked.pdf'])
  })

  it('stops a running job on cancel and when the window closes', async () => {
    const p = join(dir, 'cancel.png')
    await writeFile(p, makePng().png)
    await pickFiles(p)
    const running = call('repair:analyze', [p])
    await call('repair:cancel')
    await expect(running).rejects.toThrow(/Cancelled/)
    const again = call('repair:analyze', [p])
    appEvents.get('window-all-closed')!()
    await expect(again).rejects.toThrow(/Cancelled/)
    // Nothing left over: a fresh job still runs normally.
    const [r] = await call<FileReport[]>('repair:analyze', [p])
    expect(r!.ok).toBe(true)
  })

  it('analyzes, repairs into the output folder, never touches originals, never overwrites', async () => {
    const src = join(dir, 'src')
    const out = join(dir, 'out')
    await mkdir(src)
    await mkdir(out)
    const { png } = makePng()
    const pngBad = Buffer.concat([png.subarray(0, png.length - 12), Buffer.from('junk')])
    const jpgGood = makeJpeg()
    const files = { 'a.png': pngBad, 'b.jpg': jpgGood, 'c.pdf': makePdf(PDF_OBJECTS).subarray(0, 300) }
    for (const [n, b] of Object.entries(files)) await writeFile(join(src, n), b)
    const paths = Object.keys(files).map((n) => join(src, n))
    await pickFiles(...paths)
    await pickFolder(out)

    const reports = await call<FileReport[]>('repair:analyze', paths)
    expect(reports.map((r) => [r.label, r.ok, r.repairable])).toEqual([
      ['PNG', false, true],
      ['JPEG', true, false],
      ['PDF', false, true]
    ])

    const res = await call<RunResult[]>('repair:run', { files: paths, outDir: out })
    expect(res.map((r) => r.status)).toEqual(['repaired', 'healthy', 'repaired'])
    expect(res[0]!.output).toBe(join(out, 'a.png'))
    expect(await readFile(join(out, 'a.png'))).toEqual(png)
    // Originals unchanged.
    for (const [n, b] of Object.entries(files)) expect((await readFile(join(src, n))).equals(b)).toBe(true)
    expect(events.at(-1)).toEqual({ done: 3, total: 3, name: '' })

    // A second run gets " (1)" names instead of replacing the first copies.
    const again = await call<RunResult[]>('repair:run', { files: [paths[0]], outDir: out })
    expect(again[0]!.output).toBe(join(out, 'a (1).png'))
    expect((await readdir(out)).sort()).toEqual(['a (1).png', 'a.png', 'c.pdf'])

    // Repaired outputs can be read back for previews.
    const data = await call<Uint8Array>('repair:read-file', res[0]!.output)
    expect(Buffer.from(data).equals(png)).toBe(true)
  })

  it('uses a reference photo passed to analyze and run', async () => {
    const bad = makeJpeg()
    bad.fill(0, 0, 30)
    const p = join(dir, 'broken.jpg')
    const ref = join(dir, 'ref.jpg')
    await writeFile(p, bad)
    await writeFile(ref, makeJpeg())
    await pickFiles(p)
    await pickReference(ref)
    const [noRef] = await call<FileReport[]>('repair:analyze', [p])
    expect(noRef!.needsReference).toBe(true)
    expect(noRef!.repairable).toBe(false)
    const [withRef] = await call<FileReport[]>('repair:analyze', [p], ref)
    expect(withRef!.repairable).toBe(true)
    const out = join(dir, 'refout')
    await mkdir(out)
    await pickFolder(out)
    const [r] = await call<RunResult[]>('repair:run', { files: [p], reference: ref, outDir: out })
    expect(r!.status).toBe('repaired')
    expect((await readFile(r!.output!)).equals(makeJpeg())).toBe(true)
    // A broken reference is refused with a clear message.
    await expect(call('repair:analyze', [p], p)).rejects.toThrow(/reference photo/)
  })

  it('writeUnique refuses to overwrite', async () => {
    const d = join(dir, 'uniq')
    await mkdir(d)
    await writeFile(join(d, 'x.txt'), 'original')
    expect(await writeUnique(d, 'x.txt', Buffer.from('new'))).toBe(join(d, 'x (1).txt'))
    expect(await writeUnique(d, 'x.txt', Buffer.from('new'))).toBe(join(d, 'x (2).txt'))
    expect(await readFile(join(d, 'x.txt'), 'utf8')).toBe('original')
  })
})
