import fs from 'node:fs'
import path from 'node:path'
import type { z } from 'zod'

export class InvalidDataFileError extends Error {
  override name = 'InvalidDataFileError'
  constructor(
    readonly filePath: string,
    detail: string
  ) {
    super(`${filePath} is not valid: ${detail}`)
  }
}

/** Read and validate a JSON file. Missing file -> null. Bad JSON or schema mismatch -> InvalidDataFileError. */
export function readJsonFile<S extends z.ZodType>(filePath: string, schema: S): z.infer<S> | null {
  let text: string
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new InvalidDataFileError(filePath, `not JSON (${(err as Error).message})`)
  }
  return parseWithSchema(filePath, raw, schema)
}

/** Validate already-parsed JSON. A mismatch is an InvalidDataFileError naming the first problem. */
export function parseWithSchema<S extends z.ZodType>(filePath: string, raw: unknown, schema: S): z.infer<S> {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new InvalidDataFileError(filePath, issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : 'schema mismatch')
  }
  return parsed.data
}

/** Write JSON atomically: write a temp file next to it, then rename over. */
export function writeJsonFile(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, filePath)
}

export function removeFile(filePath: string): void {
  try {
    fs.unlinkSync(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}
