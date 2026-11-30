// IPC shapes shared by the repair module's main side and its view (type-only on the view side).

export interface FileReport {
  path: string
  name: string
  size: number
  /** Display type (JPEG, PNG, DOCX, ...), or 'Unknown'. */
  label: string
  kind: 'jpeg' | 'png' | 'zip' | 'pdf' | 'mp4' | null
  fromExtension: boolean
  ok: boolean
  problems: string[]
  repairable: boolean
  needsReference: boolean
  /** Set when the file could not be read or checked at all. */
  error: string | null
}

export interface RunRequest {
  files: string[]
  reference?: string | null
  outDir: string
}

export interface RunResult {
  path: string
  name: string
  kind: FileReport['kind']
  status: 'repaired' | 'healthy' | 'failed'
  output: string | null
  actions: string[]
  error: string | null
}

export interface RunProgress {
  done: number
  total: number
  name: string
}
