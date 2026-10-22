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
  /**
   * What the reader could not place, for finding out why an index is short of a folder walk. Only things that matter: records in use
   * that could not be read, and folders in use that are cut off from the root (their whole subtree is then missing).
   */
  unplaced?: MftUnplaced
}

export interface MftUnplaced {
  /** Records in use whose update-sequence check failed (torn while the disk was being written, or damaged). */
  badFixup: number
  /** Records in use with a file-record signature but a header the reader does not accept. */
  badHeader: number
  /** Folders in use (beyond the system records) with no name anywhere. */
  unnamedDirs: number
  /** Files in use (beyond the system records) with no name anywhere. */
  unnamedFiles: number
  /** Folders in use whose chain of parents does not reach the volume root, and the files directly in them. */
  lostDirs: number
  filesInLostDirs: number
  /** The first few lost folders whose own parent is missing, i.e. the roots of the lost subtrees. */
  lostRoots: { ref: number; parent: number; name: string }[]
}
