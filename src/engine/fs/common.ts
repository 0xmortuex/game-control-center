import type { FileEntry } from '../../shared/types'

export interface QuickScanOptions {
  /** Also report files that are not deleted (useful when Windows can't open the volume). */
  includeExisting?: boolean
  signal?: AbortSignal
  onFound(f: FileEntry): void
  onProgress?(done: number, total: number): void
  /**
   * FAT and exFAT: sees the raw entries of each folder below the root before they are read.
   * Returning false skips the folder: none of its entries are reported and its subfolders are not walked.
   */
  checkDir?(path: string, raw: Buffer): boolean
  /**
   * FAT and exFAT: a folder that cannot be walked at all (invalid start cluster, no readable directory
   * data, impossible size). Its entries are not reported. `deleted` is true for deleted folders.
   */
  unwalkableDir?(path: string, deleted: boolean, reason: string): void
}

export interface QuickScanSummary {
  fs: string
  cancelled: boolean
  count: number
}

export function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name
}

/** Windows FILETIME (100 ns since 1601) to ms since 1970. */
export function filetimeToMs(ft: bigint): number | undefined {
  if (ft === 0n) return undefined
  const ms = Number(ft / 10000n) - 11644473600000
  return ms > 0 && ms < 4102444800000 ? ms : undefined
}

export class Bitmap {
  private b: Buffer
  constructor(b: Buffer) {
    this.b = b
  }
  /** True if cluster `n` is marked allocated. Out-of-range counts as allocated. */
  isSet(n: number): boolean {
    const byte = this.b[n >> 3]
    return byte === undefined ? true : (byte & (1 << (n & 7))) !== 0
  }
  anySet(first: number, count: number): boolean {
    for (let i = 0; i < count; i++) if (this.isSet(first + i)) return true
    return false
  }
}
