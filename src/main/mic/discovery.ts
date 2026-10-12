/**
 * Finding things on this PC, read-only: where the engine exe is, and whether
 * another micboost process is already using the virtual cable.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { MicConflict, MicEngineLocation } from '../../shared/mic'

export const ENGINE_EXE = 'micboost-engine.exe'

/** The build of micboost-engine.exe this page was written and tested against (docs/ENGINE_PROTOCOL.md, 2026-10-12). */
export const KNOWN_ENGINE_SHA256 = 'A3439D59D02396539C2A96B4DAC8D2AEDCF4A210718F52C76D8DDF8B953FE2C4'

export function hashFileSha256(file: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const h = createHash('sha256')
    const s = fs.createReadStream(file)
    s.on('data', (c) => h.update(c))
    s.on('error', reject)
    s.on('end', () => resolve(h.digest('hex').toUpperCase()))
  })
}

/** Null when the file is the known build; otherwise a plain sentence. A different hash is a warning, never a block. */
export function engineHashWarning(file: string, sha256: string): string | null {
  if (sha256.toUpperCase() === KNOWN_ENGINE_SHA256) return null
  return `${file} is not the build this page was tested with (SHA-256 ${sha256.slice(0, 12)}... instead of ${KNOWN_ENGINE_SHA256.slice(0, 12)}...). It may still work; rebuild micboost-engine.exe from the current micboost sources if something misbehaves.`
}

/** setting -> <resources>\engine\micboost-engine.exe -> <home>\mic-boost\dist\micboost-engine.exe. First that exists wins. */
export function locateEngine(opts: { setting: string | null; resourcesDir: string; homeDir: string; exists: (p: string) => boolean }): MicEngineLocation {
  const candidates: { source: 'setting' | 'resources' | 'dist'; path: string }[] = []
  if (opts.setting && opts.setting.trim() !== '') candidates.push({ source: 'setting', path: opts.setting })
  candidates.push({ source: 'resources', path: path.join(opts.resourcesDir, 'engine', ENGINE_EXE) })
  candidates.push({ source: 'dist', path: path.join(opts.homeDir, 'mic-boost', 'dist', ENGINE_EXE) })
  const tried = candidates.map((c) => ({ ...c, exists: opts.exists(c.path) }))
  const hit = tried.find((c) => c.exists)
  return { path: hit?.path ?? null, source: hit?.source ?? null, tried }
}

export const DEFAULT_IMPORT_FILE = (homeDir: string): string => path.join(homeDir, 'mic-boost', 'settings.json')

const WATCHED = new Set(['micboost.exe', 'micboost-engine.exe'])

export interface ConflictDeps {
  list: () => Promise<{ pid: number; name: string }[]>
  paths: (pids: readonly number[]) => Promise<Map<number, string | null>>
  /** PIDs that are ours (this app, and the engine child this app spawned). */
  ownPids: ReadonlySet<number>
  /**
   * True while our own engine child is alive. A one-file build of the engine starts a
   * second process of the same name, so engine-named processes are not counted then.
   */
  engineAlive: boolean
  /** False: names only (fast). The exe path lookup starts PowerShell and takes a second or two. */
  withPaths?: boolean
}

/** Any micboost.exe (the owner's window app) or a micboost-engine.exe that is not ours would fight over the cable. */
export async function findMicConflicts(deps: ConflictDeps): Promise<MicConflict> {
  const all = await deps.list()
  const hits = all.filter((p) => {
    const n = p.name.toLowerCase()
    if (!WATCHED.has(n) || deps.ownPids.has(p.pid)) return false
    if (n === 'micboost-engine.exe' && deps.engineAlive) return false
    return true
  })
  if (hits.length === 0) return { processes: [] }
  if (deps.withPaths === false) return { processes: hits.map((h) => ({ pid: h.pid, name: h.name, path: null })) }
  const paths = await deps.paths(hits.map((h) => h.pid))
  return { processes: hits.map((h) => ({ pid: h.pid, name: h.name, path: paths.get(h.pid) ?? null })) }
}

export function describeConflict(c: MicConflict): string {
  const first = c.processes[0]
  if (!first) return ''
  const where = first.path ? ` (${first.path})` : ''
  return `${first.name} is already running${where}, PID ${first.pid}. Two programs on the same virtual cable would fight, so the microphone engine was not started. Close ${first.name} first.`
}
