// Shared result shapes for every file-repair format.

export interface Analysis {
  /** True when no problems were found. */
  ok: boolean
  problems: string[]
  /** True when `repair()` can produce a better copy with the options it was given. */
  repairable: boolean
  /** True when the file can only be repaired with a healthy reference file (JPEG header repair). */
  needsReference?: boolean
}

export interface RepairOptions {
  /** A healthy JPEG from the same camera, used to replace a broken JPEG header. */
  reference?: Buffer
}

export interface RepairResult {
  data: Buffer
  /** Plain-language list of what was changed. */
  actions: string[]
}
