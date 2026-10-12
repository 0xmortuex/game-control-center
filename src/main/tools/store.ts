/**
 * The Tools page's own data file (tools.json in the data folder, its own
 * version). It is separate from data.json on purpose: nothing here touches the
 * shared settings schema or its migrations.
 */
import path from 'node:path'
import { z } from 'zod'
import { CLEAN_CATEGORY_IDS, type CleanLogEntry } from '../../shared/tools'
import { readJsonFile, writeJsonFile } from '../json-file'

export const TOOLS_FILE = 'tools.json'
export const TOOLS_DATA_VERSION = 1
const MAX_LOG = 200

const logEntrySchema = z
  .object({
    at: z.number().int().nonnegative(),
    categories: z.array(z.enum(CLEAN_CATEGORY_IDS)).max(CLEAN_CATEGORY_IDS.length),
    removedCount: z.number().int().nonnegative(),
    removedBytes: z.number().nonnegative(),
    trashedCount: z.number().int().nonnegative(),
    permanentCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative()
  })
  .strict()

export const toolsDataSchema = z
  .object({
    version: z.literal(TOOLS_DATA_VERSION),
    cleanLog: z.array(logEntrySchema).max(MAX_LOG)
  })
  .strict()
export type ToolsData = z.infer<typeof toolsDataSchema>

export class ToolsStore {
  private readonly file: string
  constructor(dataDir: string) {
    this.file = path.join(dataDir, TOOLS_FILE)
  }

  /** A missing file is an empty log; a file that does not match the schema raises. */
  read(): ToolsData {
    return readJsonFile(this.file, toolsDataSchema) ?? { version: TOOLS_DATA_VERSION, cleanLog: [] }
  }

  appendLog(entry: CleanLogEntry): void {
    const data = this.read()
    data.cleanLog = [...data.cleanLog, entry].slice(-MAX_LOG)
    writeJsonFile(this.file, data)
  }
}
