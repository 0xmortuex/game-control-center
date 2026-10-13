/**
 * The network quality feature's own data file (netq.json, its own version).
 * It is separate from data.json on purpose: nothing here touches the shared
 * settings schema or its migrations.
 */
import path from 'node:path'
import { NETQ_FILE_VERSION, defaultNetqFile, netqFileSchema, type NetqFile } from '../../shared/netq'
import { InvalidDataFileError, parseWithSchema, writeJsonFile } from '../json-file'
import fs from 'node:fs'

export const NETQ_FILE = 'netq.json'

/**
 * Upgrade steps, keyed by the version they read. There is only version 1, so
 * the table is empty; a future version 2 adds `1: (raw) => ...` here and the
 * file is rewritten in the new shape on the next save.
 */
const MIGRATIONS: Record<number, (raw: Record<string, unknown>) => Record<string, unknown>> = {}

export function migrateNetqFile(raw: unknown, filePath: string): NetqFile {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new InvalidDataFileError(filePath, 'not an object')
  let obj = raw as Record<string, unknown>
  const declared = obj['version']
  if (typeof declared !== 'number' || !Number.isInteger(declared) || declared < 1) throw new InvalidDataFileError(filePath, 'version: missing or not a whole number')
  let version: number = declared
  if (version > NETQ_FILE_VERSION) {
    throw new InvalidDataFileError(filePath, `it was written by a newer version of the app (file version ${version}, this app reads ${NETQ_FILE_VERSION})`)
  }
  while (version < NETQ_FILE_VERSION) {
    const step = MIGRATIONS[version]
    if (!step) throw new InvalidDataFileError(filePath, `no upgrade step from version ${version}`)
    obj = step(obj)
    const next = obj['version']
    if (typeof next !== 'number' || next <= version) throw new InvalidDataFileError(filePath, `the upgrade from version ${version} did not move the version forward`)
    version = next
  }
  return parseWithSchema(filePath, obj, netqFileSchema)
}

export class NetqStore {
  private readonly file: string
  constructor(dataDir: string) {
    this.file = path.join(dataDir, NETQ_FILE)
  }

  /** A missing file is the defaults; a file that does not match raises (and is never overwritten). */
  read(): NetqFile {
    let text: string
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultNetqFile()
      throw err
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (err) {
      throw new InvalidDataFileError(this.file, `not JSON (${(err as Error).message})`)
    }
    return migrateNetqFile(raw, this.file)
  }

  write(file: NetqFile): void {
    writeJsonFile(this.file, netqFileSchema.parse(file))
  }
}
