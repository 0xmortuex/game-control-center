/**
 * What the disk-index scan (src/main/tools/mft) hands to the space viewer: one record per folder
 * with the totals of the files directly in it, plus the big files individually. Folders are named
 * by their NTFS record number; the app joins them into a tree (SpaceTree.fromMft).
 *
 * Shared because the elevated helper produces it, the app consumes it, and the wire schema in
 * main/helper/protocol.ts is written against it.
 */

export interface MftDir {
  /** NTFS record number of the folder (5 is the volume's root). */
  ref: number
  /** Record number of the folder it is in. */
  parent: number
  name: string
  /** Bytes and count of the files DIRECTLY in this folder (sub-folders are added up by the app). */
  size: number
  files: number
  /** Files not kept individually (smaller than 1 MiB, or beyond the per-folder limit) and their bytes. */
  smallFiles: number
  smallBytes: number
  /** Symbolic links and junctions directly in this folder: counted, not followed. */
  links: number
  /** Bytes per file type (FILE_TYPE_IDS order) of the files directly in this folder; null when it has none. */
  types: number[] | null
  /** This folder is itself a symbolic link or junction: it is not entered. */
  link: boolean
}

export interface MftBigFile {
  /** Record number of the folder the file is in. */
  dir: number
  name: string
  size: number
  /** Index into FILE_TYPE_IDS. */
  ty: number
}

export interface MftData {
  dirs: MftDir[]
  bigFiles: MftBigFile[]
}

export interface MftScanStats {
  /** File records read. */
  records: number
  /** Files counted (links and unreachable files excluded). */
  files: number
  dirs: number
  elapsedMs: number
}
